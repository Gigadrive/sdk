import { readEnv } from '../auth/credential-provider';
import { ConfigurationError } from '../errors';
import type { ClientFlagValues, ClientValues } from './client-values';
import { FlagsError, type FlagsErrorCode } from './delivery';
import {
  evaluateFlag,
  type FlagContext,
  type FlagDecision,
  type FlagDecisionReason,
  type FlagFallbackReason,
} from './evaluate';
import {
  canonicalUrl,
  flagSource,
  REQUEST_MS,
  STALE_MS,
  usableNow,
  type FlagCredential,
  type FlagReading,
  type WaitUntil,
} from './source';

const DEFAULT_BASE_URL = 'https://api.gigadrive.network';
const DEFAULT_TIMEOUT_MS = 2_000;

/** Options of {@link createFlags}. A Gigadrive Function needs none of them. */
export interface FlagsOptions<Client extends ClientFlagValues = ClientFlagValues> {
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
   * rules from before, or with your fallbacks. By default each problem is logged once until it is over.
   */
  readonly onError?: (error: FlagsError) => void;
  /**
   * The flags whose values a browser may get, with their fallbacks. `forClient()` of a request decides these and
   * refuses all others, so nothing about a flag that is not in this list leaves the server.
   */
  readonly clientFlags?: Client;
}

/** Options of one decision. */
export interface FlagCallOptions {
  /** Stops waiting for the API. The decision then uses what is there, and other callers are not disturbed. */
  readonly signal?: AbortSignal;
}

/**
 * How well the rules of a decision are known: `live` when the API confirmed them within the last minute, `stale`
 * when they are older or the latest attempt to confirm them failed, and `none` when there were no rules and the
 * value is the fallback.
 */
export type FlagFreshness = 'live' | 'stale' | 'none';

/** A decision together with the state of the rules that led to it. */
export interface FlagResult<T extends boolean | string> extends Omit<FlagDecision<T>, 'reason' | 'revision'> {
  /** `unavailable` means that there were no rules, so the value is the fallback. */
  readonly reason: FlagDecisionReason | FlagFallbackReason | 'unavailable';
  /** Revision of the rules, or `null` without any. It is 0 before the first publication of the environment. */
  readonly revision: number | null;
  readonly freshness: FlagFreshness;
  /** Why the latest attempt to read the rules failed, or `null` when it did not. */
  readonly error: FlagsErrorCode | null;
}

/** Decides flags. No method rejects: whatever goes wrong, you get a value. */
export interface FlagReader {
  /** Decides a boolean flag. */
  boolean(key: string, fallback: boolean, context?: FlagContext, options?: FlagCallOptions): Promise<boolean>;
  /** Decides a string flag. */
  string(key: string, fallback: string, context?: FlagContext, options?: FlagCallOptions): Promise<string>;
  /** Decides a flag and says why. The type of the fallback is the type that the flag has to have. */
  decide(
    key: string,
    fallback: boolean,
    context?: FlagContext,
    options?: FlagCallOptions
  ): Promise<FlagResult<boolean>>;
  decide(key: string, fallback: string, context?: FlagContext, options?: FlagCallOptions): Promise<FlagResult<string>>;
}

/** Decides flags with the rules and the context of one request. */
export interface RequestFlags<Client extends ClientFlagValues = ClientFlagValues> extends FlagReader {
  /**
   * Decides the flags of `clientFlags`, or some of them, for the browser of this request. The result has only values:
   * no rules, reasons or IDs. Pass it to `FlagsProvider` of `@gigadrive/sdk/flags/react`, and never to a cache that
   * others share.
   *
   * @throws {@link ConfigurationError} for a key that is not in `clientFlags`.
   */
  forClient<Key extends keyof Client & string = keyof Client & string>(
    keys?: readonly Key[]
  ): Promise<Pick<ClientValues<Client>, Key>>;
}

/** The feature flags of one environment. */
export interface Flags<Client extends ClientFlagValues = ClientFlagValues> extends FlagReader {
  /**
   * Pins the current rules, so that all decisions of a request agree even when somebody publishes meanwhile.
   * Pinned rules still end with the credential and after 24 hours without a confirmation.
   *
   * @param context - Used by every decision that does not pass its own.
   */
  forRequest(context?: FlagContext, options?: FlagCallOptions): Promise<RequestFlags<Client>>;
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
    throw new ConfigurationError('`baseUrl` has to be a URL that starts with https://.');
  }
  for (const [key, fallback] of Object.entries(options.clientFlags ?? {})) {
    if (typeof fallback === 'boolean' || typeof fallback === 'string') continue;
    throw new ConfigurationError(`The fallback of "${key}" in \`clientFlags\` has to be a boolean or a string.`);
  }
};

/** Logs a problem once, and again after it was over. */
const createLogger = () => {
  let logged: FlagsErrorCode | null = null;
  return {
    report: (error: FlagsError) => {
      if (error.code === logged) return;
      logged = error.code;
      console.warn(`[@gigadrive/sdk] ${error.message}. Decisions use the last known rules, or your fallbacks.`);
    },
    reset: () => {
      logged = null;
    },
  };
};

/**
 * Reads the feature flags of an environment and decides them in this process. Use it on a server only: the rules
 * can name your users.
 *
 * Inside a Gigadrive Function it needs no options. Create it once, for example at the top of a module. It makes no
 * request before the first decision. The rules are kept in memory and shared by all callers in the process that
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
export const createFlags = <Client extends ClientFlagValues = Record<never, never>>(
  options: FlagsOptions<Client> = {}
): Flags<Client> => {
  if ('document' in globalThis && (typeof process === 'undefined' || !process.versions?.node)) {
    throw new ConfigurationError(
      '@gigadrive/sdk/flags works only on a server, because the rules can name your users. Decide flags there and pass the values to the browser.'
    );
  }
  checkOptions(options);
  const { timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  // A copy, so that nothing can add a flag to the list later.
  const clientFlags = new Map<string, boolean | string>(Object.entries(options.clientFlags ?? {}));
  // Naming the global one is the same as naming none, so that everybody with the credential shares its rules.
  const fetch = options.fetch === globalThis.fetch ? undefined : options.fetch;
  const missing = new FlagsError('not_configured');
  const logger = createLogger();
  let reported: FlagsError | null = null;

  /** Tells about each failure once, however many decisions it touched. */
  const report = (error: FlagsError | null): void => {
    if (error === reported) return;
    reported = error;
    if (error === null) return logger.reset();
    if (!options.onError) return logger.report(error);
    const { onError } = options;
    // Neither a handler that throws nor one that rejects may disturb a decision.
    void Promise.resolve(error)
      .then(onError)
      .catch(() => undefined);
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

  const read = async ({ signal }: FlagCallOptions = {}): Promise<FlagReading> => {
    const credential = findCredential(options);
    const baseUrl = options.baseUrl ?? (readEnv('GIGADRIVE_API_BASE_URL') || DEFAULT_BASE_URL);
    if (!credential) {
      report(missing);
      return { rules: null, error: missing };
    }
    const source = flagSource(canonicalUrl(baseUrl) ?? baseUrl, credential, fetch);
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
    defaultContext: FlagContext = {}
  ): FlagReader => {
    const decide = async (
      key: string,
      fallback: boolean | string,
      context: FlagContext = defaultContext,
      callOptions?: FlagCallOptions
    ): Promise<FlagResult<boolean | string>> => {
      const { rules, error } = await current(callOptions);
      const usable = rules && usableNow(rules);
      const decision =
        usable && (await evaluateFlag({ snapshot: rules.snapshot, key, fallback, context, now: usable.now }));
      // Calculating a percentage takes a moment. The access can end or a refresh can fail in it.
      const after = rules && usableNow(rules);
      const problem = rules ? rules.access.source.error : error;
      if (!decision || !after) {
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
        };
      }
      return {
        ...decision,
        revision: rules.revision,
        freshness: after.age < STALE_MS && problem === null ? 'live' : 'stale',
        error: problem?.code ?? null,
      };
    };
    return {
      // The evaluator returns a value of the type that the fallback has.
      decide: decide as FlagReader['decide'],
      boolean: async (...input) => (await decide(...input)).value as boolean,
      string: async (...input) => (await decide(...input)).value as string,
    };
  };

  return {
    ...readerOf(read),
    forRequest: async (context, callOptions) => {
      const reading = await read(callOptions);
      const reader = readerOf(() => reading, context);
      const forClient = async (keys: Iterable<string> = clientFlags.keys()) => {
        const values = Array.from(keys, async (key) => {
          const fallback = clientFlags.get(key);
          if (fallback === undefined) {
            throw new ConfigurationError(
              `"${key}" is not in \`clientFlags\` of \`createFlags\`, so its value stays on the server.`
            );
          }
          const { value } = await (typeof fallback === 'boolean'
            ? reader.decide(key, fallback)
            : reader.decide(key, fallback));
          return [key, value] as const;
        });
        return Object.fromEntries(await Promise.all(values));
      };
      return { ...reader, forClient: forClient as RequestFlags<Client>['forClient'] };
    },
  };
};
