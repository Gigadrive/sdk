import { OAuth2ClientCredentialProvider, type TokenResult } from '../auth/credential-provider';
import { elapsedSince, moment, timeOfDay, type Moment } from './clock';
import {
  FlagsError,
  requestRules,
  sendReport,
  tokenFailure,
  type DeliveredRules,
  type DeliveryAnswer,
  type ReportAnswer,
  type ReportPath,
} from './delivery';
import { FlagReports, type FlagReporting } from './reports';
import type { FlagWireVersion } from './wire';

/** Rules that were confirmed this recently are used without a request. */
const FRESH_MS = 15_000;
/** Older rules than this are confirmed before they are used, as long as the API answers. */
export const STALE_MS = 60_000;
/** Rules that nobody could confirm for this long are not used any more. */
const USABLE_MS = 24 * 60 * 60 * 1000;
/**
 * A request is given up after this time. It is longer than most callers wait, because they share the request: one
 * who is in a hurry must not end it for the others.
 */
export const REQUEST_MS = 5_000;
const MAX_RETRY_MS = 60_000;
const MAX_RETRY_AFTER_SECONDS = 300;
/** The time in an answer has no fractions of a second. */
const DATE_PRECISION_MS = 1_000;
/** How far the time in use can be ahead of the latest that an answer allows, before it is wrong. */
const MAX_AHEAD_MS = 10_000;

/** What to read flags with. A Function has a client, everything else has a key. */
export type FlagCredential = { readonly key: string } | { readonly clientId: string; readonly clientSecret: string };

/** Hands work to the platform, so that it continues after the response. */
export type WaitUntil = (work: Promise<unknown>) => void;

/** Shared by all rules that a credential got while it had access, so that the end of it reaches every holder. */
interface Access {
  ended: boolean;
  expiresAt: number | null;
  /** Keeps the source in memory for as long as somebody holds its rules. See {@link flagSource}. */
  readonly source: FlagSource;
}

/** Rules in use. A request that pinned them keeps the object. */
export interface HeldRules extends DeliveredRules {
  readonly access: Access;
  /** Start of the last request that confirmed them. */
  confirmedAt: Moment;
}

/** How old rules are and what time it is, or `null` when they must not be used. */
export const usableNow = (rules: HeldRules): { readonly age: number; readonly now: number } | null => {
  const age = elapsedSince(rules.confirmedAt);
  if (rules.access.ended || age === null || age >= USABLE_MS) return null;
  const now = rules.access.source.now();
  return rules.access.expiresAt !== null && now >= rules.access.expiresAt ? null : { age, now };
};

/** The rules to decide with, and what went wrong in the last request. */
export interface FlagReading {
  readonly rules: HeldRules | null;
  readonly error: FlagsError | null;
}

export interface ReadOptions {
  /** The longest time to wait. The request goes on for the others, and for the next decision. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Returns `false` when the platform does not take work. */
  readonly background: (work: Promise<unknown>) => boolean;
  /** Also waits for newer rules when the last known ones are good enough for a decision. */
  readonly isFreshNeeded?: boolean;
}

interface Flight {
  readonly startedAt: Moment;
  readonly done: Promise<void>;
  /** Ends it as a failure. Whatever still arrives is ignored. */
  readonly giveUp: (error?: FlagsError) => void;
  /** What everybody gets who stopped waiting for it. One object, so that it is reported once. */
  readonly timeout: FlagsError;
  /** Somebody stopped waiting for it. */
  late: boolean;
}

/** Waits for a promise that never rejects, but no longer than the caller wants to. */
const waitFor = (work: Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve();
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop);
    void work.then(stop);
  });

/** The rules that one credential can read, and the requests for them. Everybody with the credential shares it. */
export class FlagSource {
  /** What waits to be reported with the credential. */
  readonly reports = new FlagReports(this);
  private rules: HeldRules | null = null;
  /** Which rules were the newest. It stays when the access ends, so that older ones are never accepted. */
  private newest:
    | (Pick<DeliveredRules, 'organizationId' | 'environmentId' | 'epoch' | 'revision'> & {
        /** Digest by version. One revision has the same text whenever it is asked for in the same version. */
        readonly digests: ReadonlyMap<FlagWireVersion, string>;
      })
    | null = null;
  private access: Access = { ended: false, expiresAt: null, source: this };
  private token: TokenResult | null = null;
  /**
   * Whether the API takes the ID and secret of a Function for the rules, as far as we know. A new process then gets them
   * with one request. An API from before that wants a token, and so does everything but the rules.
   */
  private isSecretEnough = true;
  private flight: Flight | null = null;
  private failure: FlagsError | null = null;
  private failures = 0;
  private skew = 0;
  private retry: { readonly from: Moment; readonly delayMs: number } | null = null;
  private readonly tokens: OAuth2ClientCredentialProvider | null;

  constructor(
    private readonly baseUrl: string,
    private readonly credential: FlagCredential,
    private readonly fetch: typeof globalThis.fetch
  ) {
    this.tokens =
      'key' in credential
        ? null
        : new OAuth2ClientCredentialProvider(
            credential.clientId,
            credential.clientSecret,
            `${baseUrl}/oauth2/token`,
            fetch
          );
  }

  /** What went wrong in the latest request, or `null` when nothing did. */
  get error(): FlagsError | null {
    return this.flight?.late ? this.flight.timeout : this.failure;
  }

  /** The time of day, by the API where the clock of this process is wrong. */
  now(): number {
    return timeOfDay() + this.skew;
  }

  /** What the API takes reports about, or `undefined` when nobody asked it lately. */
  get freshReporting(): FlagReporting | null | undefined {
    const usable = this.rules && usableNow(this.rules);
    return usable && usable.age < FRESH_MS ? this.rules?.reporting : undefined;
  }

  /**
   * Sends reports. It never rejects, and says nothing about the access to the rules. `bodyOf` is asked right before each
   * request, because what is reported can change while a token is renewed. It returns null when nothing is left.
   */
  async post(path: ReportPath, bodyOf: () => string | null): Promise<ReportAnswer> {
    const { baseUrl, fetch } = this;
    const controller = new AbortController();
    const { signal } = controller;
    const send = async (): Promise<ReportAnswer> => {
      const token = await this.bearer(signal);
      if (typeof token !== 'string') {
        return 'error' in token
          ? { ...token, kind: 'failed' }
          : { kind: 'failed', error: new FlagsError('invalid_response') };
      }
      const body = bodyOf();
      return body === null
        ? { kind: 'done', isRepeatable: false }
        : sendReport({ fetch, baseUrl, path, token, body, signal });
    };
    const work = async () => {
      const answer = await send();
      if (answer.kind !== 'renew') return answer;
      this.token = null;
      const second = this.tokens === null ? answer : await send();
      if (second.kind !== 'renew') return second;
      // A new token was refused too. That can be a fault of the API, so it is worth another try later.
      this.token = null;
      return { ...second, kind: 'failed' as const };
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<ReportAnswer>((resolve) => {
      timer = setTimeout(() => {
        resolve({ kind: 'failed', error: new FlagsError('timeout') });
        controller.abort();
      }, REQUEST_MS);
    });
    // Not every `fetch` that somebody passes in stops with the signal.
    return Promise.race([
      work().catch((): ReportAnswer => ({ kind: 'failed', error: new FlagsError('network_error') })),
      tooLate,
    ]).finally(() => clearTimeout(timer));
  }

  /** The current rules. It asks the API when they are due, and never rejects. */
  async read(options: ReadOptions): Promise<FlagReading> {
    const usable = this.rules && usableNow(this.rules);
    if ((usable && usable.age < FRESH_MS) || options.signal?.aborted) return this.reading();

    // Rules of this age are good enough while somebody else asks for newer ones.
    const recent = usable !== null && usable.age < STALE_MS && !options.isFreshNeeded;
    let flight = this.running();
    if (flight === null) {
      if (!this.isDue()) return this.reading();
      flight = this.start();
      if (options.background(flight.done) && recent) return this.reading();
    } else if (recent) {
      return this.reading();
    }
    // Counted from the start of the request, so an API that hangs does not hold up one decision after the other.
    const left = options.timeoutMs - (elapsedSince(flight.startedAt) ?? 0);
    if (left > 0) await waitFor(flight.done, left, options.signal);
    if (!options.signal?.aborted) flight.late = true;
    return this.reading();
  }

  private reading(): FlagReading {
    return { rules: this.rules && usableNow(this.rules) ? this.rules : null, error: this.error };
  }

  /** The request that is under way. One that took too long is given up, for example because the process was paused. */
  private running(): Flight | null {
    const { flight } = this;
    if (flight === null) return null;
    const elapsed = elapsedSince(flight.startedAt);
    if (elapsed !== null && elapsed < REQUEST_MS) return flight;
    flight.giveUp();
    return null;
  }

  private isDue(): boolean {
    if (this.retry === null) return true;
    const elapsed = elapsedSince(this.retry.from);
    return elapsed === null || elapsed >= this.retry.delayMs;
  }

  private start(): Flight {
    const startedAt = moment();
    const controller = new AbortController();
    const timeout = new FlagsError('timeout');
    const tooLate: DeliveryAnswer = { kind: 'failed', error: timeout };
    const confirmedBefore = this.rules?.confirmedAt;
    const { access } = this;
    let over = false;
    let settle: (answer: DeliveryAnswer) => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      settle = (answer) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        this.flight = null;
        // The access ended during this request. The next one can say whether there is a new one, and may ask at once.
        if (access.ended && (answer.kind === 'rules' || answer.kind === 'unchanged')) this.retry = null;
        else this.apply(answer, startedAt);
        controller.abort();
        resolve();
      };
      const timer = setTimeout(() => settle(tooLate), REQUEST_MS);
    });
    const flight: Flight = {
      startedAt,
      done,
      timeout,
      late: false,
      giveUp: (error = timeout) => settle({ kind: 'failed', error }),
    };
    this.flight = flight;
    void this.request(controller.signal)
      .catch((): DeliveryAnswer => ({ kind: 'failed', error: new FlagsError('network_error') }))
      .then((answer) => {
        if (answer.kind === 'denied') {
          // The end of the access counts however late it comes, unless a newer request confirmed the access.
          if (!over) return settle(answer);
          if (this.rules?.confirmedAt !== confirmedBefore) return;
          // The pause that a request after this one asked for stays.
          const { retry } = this;
          this.apply(answer, startedAt);
          if (retry) this.retry = retry;
          return;
        }
        // The timer stands still with the process, so an answer can be hours old without being late for it.
        const elapsed = elapsedSince(startedAt);
        settle(elapsed !== null && elapsed < REQUEST_MS ? answer : tooLate);
      });
    return flight;
  }

  private async request(signal: AbortSignal): Promise<DeliveryAnswer> {
    const { baseUrl, fetch } = this;
    const held = this.rules;
    const etag = held?.etag ?? null;
    const ask = async (): Promise<DeliveryAnswer> => {
      const authorization = await this.authorization(signal);
      if (typeof authorization !== 'string') return authorization;
      const answer = await requestRules({ fetch, baseUrl, authorization, etag, signal, version: 2 });
      // An API from before version 2 still has all flags that do not need it.
      return answer.kind === 'failed' && answer.error.code === 'unsupported_version'
        ? requestRules({ fetch, baseUrl, authorization, etag: held?.version === 1 ? etag : null, signal, version: 1 })
        : answer;
    };
    const answer = await ask();
    if (answer.kind !== 'renew' || this.tokens === null || signal.aborted) return answer;
    // Tokens live for minutes and are older than some changes of the access. One new token settles it.
    this.token = null;
    this.isSecretEnough = false;
    return ask();
  }

  /** What to ask for the rules with. */
  private async authorization(signal: AbortSignal): Promise<string | DeliveryAnswer> {
    if (this.isSecretEnough && 'clientId' in this.credential) {
      return `Basic ${btoa(`${this.credential.clientId}:${this.credential.clientSecret}`)}`;
    }
    const token = await this.bearer(signal);
    return typeof token === 'string' ? `Bearer ${token}` : token;
  }

  private async bearer(signal: AbortSignal): Promise<string | DeliveryAnswer> {
    if (this.tokens === null) return 'key' in this.credential ? this.credential.key : '';
    const held = this.token;
    if (held && (held.expiresAt === null || Date.now() < held.expiresAt)) return held.accessToken;
    try {
      const token = await this.tokens.getToken({ signal });
      if (!signal.aborted) this.token = token;
      return token.accessToken;
    } catch (error) {
      return tokenFailure(error);
    }
  }

  private apply(answer: DeliveryAnswer, startedAt: Moment): void {
    switch (answer.kind) {
      case 'rules':
        return this.accept(answer.rules, answer.date, startedAt);
      case 'unchanged':
        if (this.rules) this.rules.confirmedAt = startedAt;
        this.setTime(answer.date, startedAt);
        return this.succeed(startedAt);
      case 'denied':
        this.end();
        return this.fail(answer.error, startedAt);
      case 'renew':
        // The API refused a new token too. That can be a fault on its side, so the rules stay until they expire.
        this.token = null;
        return this.fail(answer.error, startedAt);
      case 'failed':
        if (answer.error.status === 401) this.token = null;
        // An answer about other rules must not come again.
        if (answer.error.status === 304 && this.rules) this.rules = { ...this.rules, etag: null };
        return this.fail(answer.error, startedAt, answer.retryAfterSeconds);
    }
  }

  /**
   * Only for answers that were accepted. Others can be old, and must not bring back what has ended.
   *
   * Nobody knows how long the answer was on its way, so the whole request counts. The time in use is therefore never
   * behind the API, and at most a few seconds ahead: a key or a test grant ends early rather than late.
   */
  private setTime(date: number | null, startedAt: Moment): void {
    if (date === null) return;
    const latest = date + DATE_PRECISION_MS + (elapsedSince(startedAt) ?? REQUEST_MS);
    const skew = latest - timeOfDay();
    if (skew > this.skew || skew < this.skew - MAX_AHEAD_MS) this.skew = skew;
  }

  private accept(rules: DeliveredRules, date: number | null, startedAt: Moment): void {
    const { newest } = this;
    const { organizationId, environmentId, epoch, revision, version, digest } = rules;
    let digests: ReadonlyMap<FlagWireVersion, string> = new Map();
    // Every flag key ends some day. An answer without the day would keep the rules beyond it.
    const endless = 'key' in this.credential && rules.expiresAt === null;
    if (endless || (newest && newest.environmentId !== environmentId)) {
      return this.fail(new FlagsError('invalid_response'), startedAt);
    }
    if (newest && newest.organizationId === organizationId) {
      const newer = epoch - newest.epoch || revision - newest.revision;
      if (newer === 0) digests = newest.digests;
      if (newer < 0 || (digests.get(version) ?? digest) !== digest) {
        return this.fail(new FlagsError('outdated_response'), startedAt);
      }
    } else if (newest) {
      // The application moved. The numbers start anew, and nobody keeps the rules of the former organization.
      this.end();
    }
    digests = new Map([...digests, [version, digest]]);
    this.newest = { organizationId, environmentId, epoch, revision, digests };
    this.access.expiresAt = rules.expiresAt;
    this.rules = { ...rules, access: this.access, confirmedAt: startedAt };
    this.setTime(date, startedAt);
    this.succeed(startedAt);
  }

  /** Ends it to make room for others. A request that is under way ends too, with an error that says so. */
  forget(): void {
    this.end();
    this.flight?.giveUp(new FlagsError('unavailable'));
  }

  /** Takes the rules away, also from requests that pinned them. */
  private end(): void {
    this.access.ended = true;
    this.access = { ended: false, expiresAt: null, source: this };
    this.rules = null;
    this.token = null;
  }

  private succeed(startedAt: Moment): void {
    // The clock of this process can be a little ahead of the API near the end of a key. Without a pause, every
    // decision would ask again.
    if (this.rules && !usableNow(this.rules)) return this.fail(new FlagsError('expired_key'), startedAt);
    this.failure = null;
    this.failures = 0;
    this.retry = null;
  }

  private fail(error: FlagsError, startedAt: Moment, retryAfter = 0): void {
    this.failure = error;
    const backoff = Math.min(1_000 * 2 ** this.failures, MAX_RETRY_MS);
    this.failures = Math.min(this.failures + 1, 10);
    // Random, so that processes that failed together do not come back together.
    const jitter = backoff / 2 + (Math.random() * backoff) / 2;
    // After a request that took too long, the wait began when it should have been over. A process that was paused
    // in between has waited already.
    const deadline = { ...startedAt, counted: startedAt.counted + REQUEST_MS };
    this.retry = {
      from: (elapsedSince(deadline) ?? 0) >= 0 ? deadline : moment(),
      delayMs: retryAfter > 0 ? Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS) * 1_000 + jitter : jitter,
    };
  }
}

/** Sources that are kept per `fetch`. A process rarely has more than one credential. */
const MAX_SOURCES = 50;

interface Sources {
  /** In the order of their last use. */
  readonly kept: Map<string, FlagSource>;
  /**
   * The ones that made room for others. A request can still hold their rules, and has to learn about the end of the
   * access when somebody else uses the credential again.
   */
  readonly released: Map<string, WeakRef<FlagSource>>;
}

/** Forgets a credential once nobody holds its rules, unless somebody uses it again. Not every edge runtime has it. */
const unused =
  typeof FinalizationRegistry === 'undefined'
    ? null
    : new FinalizationRegistry<{ readonly released: Sources['released']; readonly id: string }>(({ released, id }) => {
        if (!released.get(id)?.deref()) released.delete(id);
      });

/** Asks through the current global `fetch`, because frameworks replace it. */
const globalFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);
const sources = new WeakMap<typeof globalThis.fetch, Sources>();

/** Next.js can cache what `fetch` returns. Some edge runtimes do not know the option and refuse it. */
const uncached =
  (fetch: typeof globalThis.fetch): typeof globalThis.fetch =>
  (input, init) =>
    fetch(
      input,
      typeof Request !== 'undefined' && 'cache' in Request.prototype ? { ...init, cache: 'no-store' } : init
    );

/**
 * An overload says everything in its status and headers. Nobody waits for the text, which may never end, so that the
 * time to wait does not get lost with it.
 */
const withoutOverloadText =
  (fetch: typeof globalThis.fetch): typeof globalThis.fetch =>
  async (input, init) => {
    const response = await fetch(input, init);
    const { status, headers } = response;
    if (status !== 429 && status < 500) return response;
    // The body of a `fetch` that somebody passed in can be a stream of another kind.
    void Promise.resolve()
      .then(() => response.body?.cancel())
      .catch(() => undefined);
    return new Response(null, { status, headers });
  };

/** One spelling for each API, so that everybody who uses a credential with it shares the source. */
export const canonicalUrl = (url: string): string | null => {
  try {
    return new URL(url).href.replace(/\/+$/, '');
  } catch {
    return null;
  }
};

/** The source of a credential. A new secret is another credential and starts without rules. */
export const flagSource = (
  baseUrl: string,
  credential: FlagCredential,
  fetch: typeof globalThis.fetch = globalFetch
): FlagSource => {
  let known = sources.get(fetch);
  if (!known) sources.set(fetch, (known = { kept: new Map(), released: new Map() }));
  const { kept, released } = known;
  // The API reads client IDs in any case.
  const id = JSON.stringify(
    'key' in credential
      ? [baseUrl, credential.key]
      : [baseUrl, credential.clientId.toLowerCase(), credential.clientSecret]
  );
  const source =
    kept.get(id) ??
    released.get(id)?.deref() ??
    new FlagSource(baseUrl, credential, withoutOverloadText(uncached(fetch)));
  // Otherwise each round trip of a source that is never collected would leave another entry behind.
  if (released.delete(id)) unused?.unregister(source);
  kept.delete(id);
  kept.set(id, source);
  if (kept.size > MAX_SOURCES) {
    const [oldest, least] = [...kept][0];
    kept.delete(oldest);
    if (unused && typeof WeakRef !== 'undefined') {
      released.set(oldest, new WeakRef(least));
      unused.register(least, { released, id: oldest }, least);
    } else {
      // Nobody could tell a request that still holds the rules when the access ends.
      least.forget();
    }
  }
  return source;
};
