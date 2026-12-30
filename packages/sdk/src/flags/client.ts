import { readEnv } from '../auth/credential-provider';
import { ConfigurationError } from '../errors';
import type { ClientFlagFallbacks, ClientFlagValues, ClientValues } from './client-values';
import { timeOfDay } from './clock';
import { FlagsError, type FlagsErrorCode } from './delivery';
import {
  copyContext,
  evaluateWithUnit,
  type FlagContext,
  type FlagDecision,
  type FlagDecisionReason,
  type FlagFallbackReason,
} from './evaluate';
import { isRecord, jsonCopy, type FlagValue, type ServedValue } from './json';
import {
  isReportId,
  isRequestId,
  ownUnits,
  readReceipt,
  reportOrigin,
  type ConversionEvent,
  type ExposureOptions,
  type FlagReceipt,
  type FlagReport,
  type FlagReports,
  type ReportHandlers,
  type RequestReport,
} from './reports';
import {
  canonicalUrl,
  flagSource,
  REQUEST_MS,
  STALE_MS,
  usableNow,
  type FlagCredential,
  type FlagReading,
  type HeldRules,
  type WaitUntil,
} from './source';
import type { DecodedFlagSnapshot } from './wire';

const DEFAULT_BASE_URL = 'https://api.gigadrive.network';
const DEFAULT_TIMEOUT_MS = 2_000;

/** Options of {@link createFlags}. A Gigadrive Function needs none of them. */
export interface FlagsOptions<Client extends ClientFlagFallbacks = ClientFlagFallbacks> {
  /**
   * A flag key, for a server that does not run on Gigadrive. It belongs to one environment. Defaults to
   * `GIGADRIVE_FLAG_KEY`. When this option is given but empty, no other credential is used instead.
   */
  readonly key?: string;
  /**
   * Client ID and secret of a Function. By default they are the ones that the platform gives to a running
   * Function. API keys and bearer tokens cannot read flags, and are never picked up from the environment.
   */
  readonly clientId?: string;
  readonly clientSecret?: string;
  /** Defaults to `GIGADRIVE_API_BASE_URL`, then `https://api.gigadrive.network`. */
  readonly baseUrl?: string;
  /** Another `fetch`. Create the function once: the rules are shared by everybody who passes the same one. */
  readonly fetch?: typeof globalThis.fetch;
  /**
   * The longest time that a decision waits for the API, in milliseconds. 2000 by default, and at most 5000. An answer
   * that comes later still counts for the next decision.
   */
  readonly timeoutMs?: number;
  /**
   * Continues work after the response was sent, for example `after` of Next.js. It lets a decision use rules that
   * are due for a refresh at once. On Gigadrive and Vercel it is found by itself.
   */
  readonly waitUntil?: WaitUntil;
  /**
   * Called when the rules could not be read or confirmed, once for each problem of an attempt. Decisions go on with the
   * rules from before, or with your fallbacks. Also called for each attempt to report that failed, and with
   * `invalid_report` for an event that cannot be reported. By default each problem is logged once until it is over.
   */
  readonly onError?: (error: FlagsError) => void;
  /**
   * The flags whose values a browser may get, with their fallbacks. `forClient()` of a request decides these and no
   * others, so nothing about a flag that is not in this list leaves the server.
   */
  readonly clientFlags?: Client;
}

/** Options of one decision. */
export interface FlagCallOptions {
  /** Stops waiting for the API. The decision then uses what is there, and other callers are not disturbed. */
  readonly signal?: AbortSignal;
}

/** Options of {@link Flags.forRequest}. */
export interface FlagRequestOptions extends FlagCallOptions {
  /**
   * The header `x-request-id` of the request that a Gigadrive Function answers. With it, the health checks of a flag can
   * tell whether requests fail more often or take longer with another variation. Only this ID, the flag, its percentage
   * and the variation are reported, never the user or the organization. Without the header, or with an ID in another
   * format, nothing is.
   */
  readonly requestId?: string | null;
}

/**
 * How well the rules of a decision are known: `live` when the API confirmed them within the last minute, `stale`
 * when they are older or the latest attempt to confirm them failed, and `none` when there were no rules and the
 * value is the fallback.
 */
export type FlagFreshness = 'live' | 'stale' | 'none';

/** A decision together with the state of the rules that led to it. */
export interface FlagResult<T> extends Omit<FlagDecision<FlagValue>, 'value' | 'reason' | 'revision'> {
  readonly value: T;
  /** `unavailable` means that there were no rules, so the value is the fallback. */
  readonly reason: FlagDecisionReason | FlagFallbackReason | 'unavailable';
  /** Revision of the rules, or `null` without any. It is 0 before the first publication of the environment. */
  readonly revision: number | null;
  readonly freshness: FlagFreshness;
  /** Why the latest attempt to read the rules failed, or `null` when it did not. */
  readonly error: FlagsErrorCode | null;
  /**
   * What `exposed()` reports. It is there when a percentage picked the variation and the rules are live, which is when
   * an experiment can count it. Everything else is `null`, for example a value from a rule or a test grant.
   */
  readonly receipt: FlagReceipt | null;
}

/** Decides flags. No method rejects: whatever goes wrong, you get a value. */
export interface FlagReader {
  /** Decides a boolean flag. */
  boolean(key: string, fallback: boolean, context?: FlagContext, options?: FlagCallOptions): Promise<boolean>;
  /** Decides a string flag. */
  string(key: string, fallback: string, context?: FlagContext, options?: FlagCallOptions): Promise<string>;
  /** Decides a number flag. */
  number(key: string, fallback: number, context?: FlagContext, options?: FlagCallOptions): Promise<number>;
  /**
   * Decides a JSON flag, whose value is an object. It has every field of the fallback, with a value of the same type.
   * You get the fallback when something of that is missing in the rules. An entry in a list of the fallback is an
   * example for all entries. Where the fallback has `null` or an empty list, anything can be there. Write the fallback
   * in place or `as const`, because the type `string[]` does not say whether there is an example. A value from the rules
   * is frozen, because all decisions share it. The fallback comes back as the object that you passed.
   */
  json<const Value extends object>(
    key: string,
    fallback: Value,
    context?: FlagContext,
    options?: FlagCallOptions
  ): Promise<ServedValue<Value>>;
  /** Decides a flag and says why. The type of the fallback is the type that the flag has to have. */
  decide(
    key: string,
    fallback: boolean,
    context?: FlagContext,
    options?: FlagCallOptions
  ): Promise<FlagResult<boolean>>;
  decide(key: string, fallback: string, context?: FlagContext, options?: FlagCallOptions): Promise<FlagResult<string>>;
  decide(key: string, fallback: number, context?: FlagContext, options?: FlagCallOptions): Promise<FlagResult<number>>;
  decide<const Value extends object>(
    key: string,
    fallback: Value,
    context?: FlagContext,
    options?: FlagCallOptions
  ): Promise<FlagResult<ServedValue<Value>>>;
}

/**
 * Tells experiments what happened. It is for a server only, returns at once and never throws. Events wait in memory
 * for up to two seconds and are sent together. Without a running experiment about them, or when the credential cannot
 * report, they are dropped. Report only about people who agreed to it.
 */
export interface FlagReporter {
  /**
   * Reports that somebody saw or used the variation of a decision, also when it is the control. Call it where that
   * happens, not where you decide: an experiment compares only those who were exposed.
   *
   * @param decision - From `decide()`. Nothing is reported when its `receipt` is `null`.
   */
  exposed(decision: Pick<FlagResult<unknown>, 'receipt'>, options?: ExposureOptions): void;
  /** Reports that something happened that experiments measure under the name `metric`. */
  converted(metric: string, event: ConversionEvent): void;
}

/** Decides flags with the rules and the context of one request. */
export interface RequestFlags<Client extends ClientFlagFallbacks = ClientFlagValues> extends FlagReader, FlagReporter {
  /**
   * Decides the flags of `clientFlags` for the browser of this request. The result has only values: no rules, reasons
   * or IDs. Pass it to `FlagsProvider` of `@gigadrive/sdk/flags/react`, and never to a cache that others share.
   */
  forClient(): Promise<ClientValues<Client>>;
}

/** The feature flags of one environment. */
export interface Flags<Client extends ClientFlagFallbacks = ClientFlagValues> extends FlagReader, FlagReporter {
  /**
   * Pins the current rules, so that all decisions of a request agree even when somebody publishes meanwhile.
   * Pinned rules still end with the credential and after 24 hours without a confirmation.
   *
   * @param context - Used by every decision that does not pass its own.
   */
  forRequest(context?: FlagContext, options?: FlagRequestOptions): Promise<RequestFlags<Client>>;
  /**
   * Deletes what was reported about a user or an organization in this environment, and keeps experiments from counting
   * anything that happened before. Wait for it when somebody withdraws their consent, and stop reporting about them.
   * If they agree again, what they do counts once two days have passed since the withdrawal.
   *
   * @throws {@link FlagsError} when the API did not confirm it. Try again then.
   */
  withdraw(units: NonNullable<FlagContext['units']>): Promise<void>;
  /**
   * Sends what was reported and waits for the answers. It never rejects, and stops when a request fails. It sends
   * nothing while the API asked for a pause. One request has up to 100 events and can take some seconds when the API is
   * slow. Call it before a process ends that has no `waitUntil`, for example in a script.
   */
  flush(): Promise<void>;
}

/** `fetch` drops spaces and line breaks at the end of a header, so with and without them it is the same key. */
const keyCredential = (text: string | undefined): FlagCredential | null => {
  const key = text?.trim();
  return key ? { key } : null;
};

/** The credential to read flags with. Read for each decision, because a build has no credentials. */
const findCredential = (options: FlagsOptions): FlagCredential | null => {
  if ('key' in options) return keyCredential(options.key);
  if ('clientId' in options || 'clientSecret' in options) {
    const { clientId, clientSecret } = options;
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }
  const key = keyCredential(readEnv('GIGADRIVE_FLAG_KEY'));
  if (key) return key;
  // Outside a Function these variables hold an API key of a person or a pipeline, which is not meant for this.
  if (!readEnv('GIGADRIVE_DEPLOYMENT_ID')) return null;
  const clientId = readEnv('GIGADRIVE_CLIENT_ID');
  const clientSecret = readEnv('GIGADRIVE_CLIENT_SECRET');
  return clientId && clientSecret ? { clientId, clientSecret } : null;
};

/** `waitUntil` of the platform for the current request, where frameworks look for it too. */
const platformWaitUntil = (): WaitUntil | undefined => {
  for (const name of ['@next/request-context', '@vercel/request-context']) {
    const provider = (globalThis as Record<symbol, unknown>)[Symbol.for(name)] as
      { get?: () => { waitUntil?: WaitUntil } | undefined } | undefined;
    const context = provider?.get?.();
    if (typeof context?.waitUntil === 'function') return (work) => context.waitUntil?.(work);
  }
  return undefined;
};

const checkOptions = (options: FlagsOptions): void => {
  const { timeoutMs, baseUrl } = options;
  if (options.key && (options.clientId || options.clientSecret)) {
    throw new ConfigurationError('Pass either `key` or `clientId` and `clientSecret` to `createFlags`, not both.');
  }
  if (timeoutMs !== undefined && !(timeoutMs > 0 && timeoutMs <= REQUEST_MS)) {
    throw new ConfigurationError(`\`timeoutMs\` has to be a number above 0 and up to ${REQUEST_MS}.`);
  }
  if (baseUrl !== undefined && !(/^https?:\/\/[^/]/i.test(baseUrl) && canonicalUrl(baseUrl))) {
    throw new ConfigurationError('`baseUrl` has to be a whole URL, such as https://api.gigadrive.network.');
  }
};

/** A copy, so that nothing can change the list after it was checked, or a fallback that all requests share. */
const readClientFlags = (clientFlags: FlagsOptions['clientFlags'] = {}): ReadonlyArray<readonly [string, unknown]> =>
  Object.entries(clientFlags).map(([key, fallback]) => {
    try {
      const copy = jsonCopy(fallback);
      if (typeof copy !== 'object' || isRecord(copy)) return [key, copy];
    } catch {
      // The same problem as a list or `null`.
    }
    throw new ConfigurationError(
      `The fallback of "${key}" in \`clientFlags\` has to be a boolean, a string, a finite number or a JSON object.`
    );
  });

/** Which credential decided what a receipt is about. Its environment may not be the one of the next credential. */
const origins = new WeakMap<FlagReceipt, NonNullable<ReturnType<typeof flagSource>>>();

/** Who has to be exposed for an experiment to count a decision, and to what. */
const receiptOf = (
  { flags, scope, epoch }: DecodedFlagSnapshot,
  key: string,
  { reason, variation }: FlagDecision<FlagValue>,
  unitId: string | null
): FlagReceipt | null => {
  if (reason !== 'rollout' || variation === null || unitId === null) return null;
  const flag = flags.find((entry) => entry.key === key);
  if (flag?.state !== 'on' || !flag.rollout) return null;
  const { allocationId: allocation } = flag.rollout;
  return { environment: scope, flag: key, unit: { kind: flag.unit, id: unitId }, epoch, allocation, variation };
};

/** What a percentage gave, also when it left somebody out. Null when something else decided. */
const requestReportOf = (
  { flags, epoch }: DecodedFlagSnapshot,
  key: string,
  { variation, bucket }: FlagDecision<FlagValue>,
  id: string
): RequestReport | null => {
  if (variation === null || bucket === null) return null;
  const flag = flags.find((entry) => entry.key === key);
  if (flag?.state !== 'on' || !flag.rollout) return null;
  const { allocationId: allocation, basisPoints } = flag.rollout;
  const at = Math.floor(timeOfDay());
  return { kind: 'request', at, id, flag: key, epoch, allocation, basisPoints, variation };
};

/** Logs a problem once, and again after it was over. */
const createLogger = (consequence: string) => {
  // During one outage, the API can alternate between two problems.
  const logged = new Set<FlagsErrorCode>();
  return {
    report: (error: FlagsError) => {
      if (logged.has(error.code)) return;
      logged.add(error.code);
      console.warn(`[@gigadrive/sdk] ${error.message}. ${consequence}`);
    },
    reset: () => {
      logged.clear();
    },
  };
};

/**
 * Reads the feature flags of an environment and decides them in this process. Use it on a server only: the rules
 * can name your users.
 *
 * Inside a Gigadrive Function it needs no options. Create it once, for example at the top of a module. It makes no
 * request before the first decision or report. The rules are kept in memory and shared by all callers in the process that
 * loaded the same copy of this package. They are refreshed when they are 15 seconds old. If the API cannot be reached,
 * decisions go on with the last known rules for up to 24 hours, and with your fallbacks after that.
 *
 * @throws {@link ConfigurationError} for options that cannot work. A missing credential does not throw, because
 * modules are also loaded by builds. Decisions return your fallbacks then.
 *
 * @example
 * import { createFlags } from '@gigadrive/sdk/flags';
 *
 * const flags = createFlags();
 *
 * if (await flags.boolean('new-checkout', false, { units: { user: user.id } })) {
 *   // ...
 * }
 */
export function createFlags<const Client extends ClientFlagFallbacks>(
  options: FlagsOptions<Client> & { readonly clientFlags: Client }
): Flags<Client>;
export function createFlags(options?: FlagsOptions & { readonly clientFlags?: undefined }): Flags<Record<never, never>>;
export function createFlags(options?: FlagsOptions): Flags;
export function createFlags(options: FlagsOptions = {}): Flags {
  if ('document' in globalThis && (typeof process === 'undefined' || !process.versions?.node)) {
    throw new ConfigurationError(
      '@gigadrive/sdk/flags works only on a server, because the rules can name your users. Decide flags there and pass the values to the browser.'
    );
  }
  checkOptions(options);
  const clientFlags = readClientFlags(options.clientFlags);
  const { timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  // Naming the global one is the same as naming none, so that everybody with the credential shares its rules.
  const fetch = options.fetch === globalThis.fetch ? undefined : options.fetch;
  const missing = new FlagsError('not_configured');
  const logger = createLogger('Decisions use the last known rules, or your fallbacks.');
  const reportLogger = createLogger('Decisions are not affected.');
  let reported: FlagsError | null = null;

  const tell = (error: FlagsError, { report: log }: typeof logger): void => {
    // Neither a handler that throws nor one that rejects may disturb a decision or a report.
    try {
      const { onError } = options;
      if (!onError) return log(error);
      void Promise.resolve(error)
        .then(onError)
        .catch(() => undefined);
    } catch {
      // It can be a getter that works only during a request.
    }
  };

  /** Tells about each failure once, however many decisions it touched. */
  const report = (error: FlagsError | null): void => {
    if (error === reported) return;
    reported = error;
    if (error === null) return logger.reset();
    tell(error, logger);
  };

  const background = (work: Promise<unknown>): boolean => {
    try {
      const waitUntil = options.waitUntil ?? platformWaitUntil();
      if (!waitUntil) return false;
      // An async function is accepted here too, and can reject.
      const taken: unknown = waitUntil(work);
      void Promise.resolve(taken).catch(() => undefined);
      return true;
    } catch {
      // For example outside a request.
      return false;
    }
  };

  const findSource = () => {
    try {
      const credential = findCredential(options);
      const baseUrl = options.baseUrl ?? (readEnv('GIGADRIVE_API_BASE_URL') || DEFAULT_BASE_URL);
      return credential && flagSource(canonicalUrl(baseUrl) ?? baseUrl, credential, fetch);
    } catch {
      // An option can be a getter that does not find the key any more. Then there is none.
      return null;
    }
  };

  const readFrom = async (
    source: ReturnType<typeof findSource>,
    { signal }: FlagCallOptions = {}
  ): Promise<FlagReading> => {
    if (!source) {
      report(missing);
      return { rules: null, error: missing };
    }
    const reading = await source.read({
      timeoutMs,
      signal,
      // Nobody waits for this one, so its result is reported when it is there.
      background: (work) => background(work.then(() => report(source.error))),
    });
    report(reading.error);
    return reading;
  };

  const readerOf = (
    current: (options?: FlagCallOptions) => FlagReading | Promise<FlagReading>,
    defaultContext: FlagContext = {},
    /** Hears that a percentage is about to decide, and then what it was, or null when there was none with live rules. */
    observe: (key: string, rules: HeldRules) => ((decision: FlagDecision<FlagValue> | null) => void) | undefined = () =>
      undefined
  ): FlagReader => {
    const decide = async (
      key: string,
      fallback: FlagValue,
      context: FlagContext = defaultContext,
      callOptions?: FlagCallOptions
    ): Promise<FlagResult<FlagValue>> => {
      const { rules, error } = await current(callOptions);
      const usable = rules && usableNow(rules);
      let settle: ReturnType<typeof observe>;
      const decided =
        usable &&
        (await evaluateWithUnit({ snapshot: rules.snapshot, key, fallback, context, now: usable.now }, () => {
          settle = observe(key, rules);
        }).catch((problem: unknown) => {
          settle?.(null);
          throw problem;
        }));
      // Calculating a percentage takes a moment. The access can end or a refresh can fail in it.
      const after = rules && usableNow(rules);
      const problem = rules ? rules.access.source.error : error;
      if (!decided || !after) {
        settle?.(null);
        return {
          value: fallback,
          reason: 'unavailable',
          variation: null,
          rule: null,
          bucket: null,
          variantBucket: null,
          revision: null,
          freshness: 'none',
          error: problem?.code ?? null,
          receipt: null,
        };
      }
      const freshness = after.age < STALE_MS && problem === null ? 'live' : 'stale';
      const { decision, unitId } = decided;
      const receipt = freshness === 'live' ? receiptOf(rules.snapshot, key, decision, unitId) : null;
      if (receipt) origins.set(receipt, rules.access.source);
      settle?.(freshness === 'live' ? decision : null);
      return { ...decision, revision: rules.revision, freshness, error: problem?.code ?? null, receipt };
    };
    return {
      // The evaluator returns a value of the type that the fallback has.
      decide: decide as FlagReader['decide'],
      boolean: async (...input) => (await decide(...input)).value as boolean,
      string: async (...input) => (await decide(...input)).value as string,
      number: async (...input) => (await decide(...input)).value as number,
      json: (async (...input: Parameters<typeof decide>) => (await decide(...input)).value) as FlagReader['json'],
    };
  };

  const handlers: ReportHandlers = {
    background,
    onResult: (error) => (error ? tell(error, reportLogger) : reportLogger.reset()),
  };

  /** Where reports of this reader wait. More than one when the credential changed or a request still has its own. */
  const waiting = new Set<FlagReports>();
  const reportsOf = (source: ReturnType<typeof findSource>) => {
    for (const reports of waiting) if (reports.isEmpty) waiting.delete(reports);
    return new Set([...waiting, ...(source ? [source.reports] : [])]);
  };

  const reporterOf = (
    find: () => ReturnType<typeof findSource>,
    defaultUnits: FlagContext['units'] = {}
  ): FlagReporter => {
    /** Adds what `make` returns, or tells that it is not valid when that is null. `undefined` is nothing to report. */
    const add = (make: () => FlagReport | null | undefined, sourceOf: () => ReturnType<typeof find> = find) => {
      let event: ReturnType<typeof make> = null;
      try {
        event = make();
      } catch {
        // Code without types can pass anything, and a report must never end what it reports about.
      }
      if (event === undefined) return;
      const from = sourceOf();
      if (!from) return report(missing);
      if (!event) return tell(new FlagsError('invalid_report'), reportLogger);
      from.reports.add(event, handlers);
      for (const reports of reportsOf(from)) waiting.add(reports);
    };
    return {
      exposed: (result, options = {}) => {
        let decidedBy: ReturnType<typeof find> | undefined;
        add(
          () => {
            const { receipt } = result;
            // Whoever lost the receipt has to know, so `undefined` is not the same.
            if (receipt === null) return undefined;
            decidedBy = origins.get(receipt);
            const [origin, exposure] = [reportOrigin(options), readReceipt(receipt)];
            return origin && exposure && { kind: 'exposure', ...origin, ...exposure };
          },
          () => decidedBy ?? find()
        );
      },
      converted: (metric, event) =>
        add(() => {
          const { id, units: about = defaultUnits } = event;
          const origin = reportOrigin(event);
          const units = ownUnits(about);
          const ids = Object.values(units);
          const isValid = ids.length > 0 && [metric, id, ...ids].every(isReportId);
          return origin && isValid ? { kind: 'conversion', ...origin, id, metric, units } : null;
        }),
    };
  };

  return {
    ...readerOf((callOptions) => readFrom(findSource(), callOptions)),
    ...reporterOf(findSource),
    withdraw: async (about) => {
      const units = ownUnits(about);
      const ids = Object.values(units);
      if (ids.length === 0 || !ids.every(isReportId)) throw new FlagsError('invalid_report');
      const from = findSource();
      // What waits can still be sent with the credential from before, also when there is none now.
      for (const reports of reportsOf(from)) reports.forget(units);
      if (!from) throw missing;
      const answer = await from.post('/flags/withdrawals', () => JSON.stringify({ units }));
      if (answer.kind !== 'done') throw answer.error;
    },
    flush: async () => {
      await Promise.all([...reportsOf(findSource())].map((reports) => reports.flush(handlers)));
    },
    forRequest: async (context, callOptions) => {
      // Reports belong to the environment that decided, also when the credential changes during the request.
      const source = findSource();
      // Decisions and reports are about the same person, whatever becomes of the object meanwhile.
      const asked = copyContext(context);
      const requestId = callOptions?.requestId;
      const reading = await readFrom(source, callOptions);
      /** What each flag gave this request. "settle" is null once it is reported, or when there was no place for it. */
      const turns = new Map<
        string,
        { settle: ReturnType<FlagReports['reserve']>; readonly events: (RequestReport | null | undefined)[] }
      >();
      const reader = readerOf(
        () => reading,
        asked,
        (key, { snapshot, reporting, access: { source } }) => {
          if (!isRequestId(requestId) || !reporting?.requests.has(key)) return;
          // The place is taken before the decision, because one for the default takes less time than the others and would
          // come first. A request gets one chance, because one that takes longer would have more of them.
          const turn = turns.get(key) ?? { settle: source.reports.reserve(key, requestId), events: [] };
          turns.set(key, turn);
          if (!turn.settle) return;
          const { events } = turn;
          const index = events.push(undefined) - 1;
          return (decision) => {
            events[index] = decision && requestReportOf(snapshot, key, decision, requestId);
            // A request can be in one group only, so the first decision counts, unless it turns out to be none.
            const first = events.find((event) => event !== null);
            if (!turn.settle || (!first && events.includes(undefined))) return;
            turn.settle(first ?? null, handlers);
            turn.settle = null;
            if (!first) return void turns.delete(key);
            for (const reports of reportsOf(source)) waiting.add(reports);
          };
        }
      );
      const forClient = async () => {
        const values = clientFlags.map(async ([key, fallback]) => {
          const { value } = await reader.decide(key, fallback as string);
          return [key, value] as const;
        });
        return Object.fromEntries(await Promise.all(values));
      };
      return { ...reader, ...reporterOf(() => source, asked.units), forClient };
    },
  };
}
