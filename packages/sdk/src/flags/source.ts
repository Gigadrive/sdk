import { OAuth2ClientCredentialProvider, type TokenResult } from '../auth/credential-provider';
import { FlagsError, requestRules, tokenFailure, type DeliveredRules, type DeliveryAnswer } from './delivery';

/** Rules that were confirmed this recently are used without a request. */
const FRESH_MS = 15_000;
/** Older rules than this are confirmed before they are used, as long as the API answers. */
export const STALE_MS = 60_000;
/** Rules that nobody could confirm for this long are not used any more. */
const USABLE_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_MS = 60_000;
const MAX_RETRY_AFTER_SECONDS = 300;
/** Above any correction that a running clock gets. */
const CLOCK_TOLERANCE_MS = 60_000;

/** What to read flags with. A Function has a client, everything else has a key. */
export type FlagCredential = { readonly key: string } | { readonly clientId: string; readonly clientSecret: string };

/** Hands work to the platform, so that it continues after the response. */
export type WaitUntil = (work: Promise<unknown>) => void;

/** A time on both clocks. One can be corrected, and the other can stand still while the process is paused. */
interface Moment {
  readonly wall: number;
  readonly steady: number;
}
const moment = (): Moment => ({ wall: Date.now(), steady: performance.now() });

/** Milliseconds since then, or `null` when the clock was set back and nobody can tell. */
const elapsedSince = (start: Moment): number | null => {
  const now = moment();
  const steady = now.steady - start.steady;
  const wall = now.wall - start.wall;
  return wall < steady - CLOCK_TOLERANCE_MS ? null : Math.max(wall, steady);
};

/** Shared by all rules that a credential got while it had access, so that the end of it reaches every holder. */
interface Access {
  ended: boolean;
  expiresAt: number | null;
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
  // Counted from the confirmation, so setting the clock back does not extend anything.
  const now = rules.confirmedAt.wall + age;
  return rules.access.expiresAt !== null && now >= rules.access.expiresAt ? null : { age, now };
};

/** The rules to decide with, and what went wrong in the last request. */
export interface FlagReading {
  readonly rules: HeldRules | null;
  readonly error: FlagsError | null;
}

export interface ReadOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Returns `false` when the platform does not take work. */
  readonly background: (work: Promise<unknown>) => boolean;
}

interface Flight {
  readonly startedAt: Moment;
  readonly timeoutMs: number;
  readonly done: Promise<void>;
  /** Ends it without a result. Whatever still arrives is ignored. */
  readonly abandon: () => void;
}

/** Waits for a promise that never rejects, but no longer than the caller wants to. */
const waitFor = (work: Promise<void>, { timeoutMs, signal }: ReadOptions): Promise<void> =>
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
  private rules: HeldRules | null = null;
  /** The newest rules ever received. They stay when the access ends, so that older ones are never accepted. */
  private newest: DeliveredRules | null = null;
  private access: Access = { ended: false, expiresAt: null };
  private token: TokenResult | null = null;
  private flight: Flight | null = null;
  private error: FlagsError | null = null;
  private failures = 0;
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

  /** The current rules. It asks the API when they are due, and never rejects. */
  async read(options: ReadOptions): Promise<FlagReading> {
    const usable = this.rules && usableNow(this.rules);
    if ((usable && usable.age < FRESH_MS) || options.signal?.aborted) return this.reading();

    // Rules of this age are good enough while somebody else asks for newer ones.
    const recent = usable !== null && usable.age < STALE_MS;
    let flight = this.running();
    if (flight === null) {
      if (!this.isDue()) return this.reading();
      flight = this.start(options.timeoutMs);
      if (!recent || !options.background(flight.done)) await waitFor(flight.done, options);
    } else if (!recent) {
      await waitFor(flight.done, options);
    }
    return this.reading();
  }

  private reading(): FlagReading {
    return { rules: this.rules && usableNow(this.rules) ? this.rules : null, error: this.error };
  }

  /** The request that is under way. One from before the process was paused is given up. */
  private running(): Flight | null {
    const { flight } = this;
    if (flight === null) return null;
    const elapsed = elapsedSince(flight.startedAt);
    if (elapsed !== null && elapsed <= flight.timeoutMs) return flight;
    flight.abandon();
    return null;
  }

  private isDue(): boolean {
    if (this.retry === null) return true;
    const elapsed = elapsedSince(this.retry.from);
    return elapsed === null || elapsed >= this.retry.delayMs;
  }

  private start(timeoutMs: number): Flight {
    const startedAt = moment();
    const controller = new AbortController();
    let settle: (answer: DeliveryAnswer | null) => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      let over = false;
      settle = (answer) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        this.flight = null;
        if (answer) this.apply(answer, startedAt);
        controller.abort();
        resolve();
      };
      const timer = setTimeout(() => settle({ kind: 'failed', error: new FlagsError('timeout') }), timeoutMs);
    });
    const flight: Flight = { startedAt, timeoutMs, done, abandon: () => settle(null) };
    this.flight = flight;
    void this.request(controller.signal)
      .catch((): DeliveryAnswer => ({ kind: 'failed', error: new FlagsError('network_error') }))
      .then((answer) => {
        // The timer stands still with the process, so an answer can be hours old without being late for it.
        const elapsed = elapsedSince(startedAt);
        settle(elapsed !== null && elapsed <= timeoutMs ? answer : null);
      });
    return flight;
  }

  private async request(signal: AbortSignal): Promise<DeliveryAnswer> {
    const { baseUrl, fetch } = this;
    const etag = this.rules?.etag ?? null;
    const ask = async (): Promise<DeliveryAnswer> => {
      const token = await this.bearer(signal);
      return typeof token === 'string' ? requestRules({ fetch, baseUrl, token, etag, signal }) : token;
    };
    const answer = await ask();
    if (answer.kind !== 'renew' || this.tokens === null || signal.aborted) return answer;
    // Tokens live for minutes and are older than some changes of the access. One new token settles it.
    this.token = null;
    return ask();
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
        return this.accept(answer.rules, startedAt);
      case 'unchanged':
        if (this.rules) this.rules.confirmedAt = startedAt;
        return this.succeed();
      case 'denied':
        this.end();
        return this.fail(answer.error);
      case 'renew':
        // The API refused a new token too. That can be a fault on its side, so the rules stay until they expire.
        this.token = null;
        return this.fail(answer.error);
      case 'failed':
        if (answer.error.status === 401) this.token = null;
        // An answer about other rules must not come again.
        if (answer.error.status === 304 && this.rules) this.rules = { ...this.rules, etag: null };
        return this.fail(answer.error, answer.retryAfterSeconds);
    }
  }

  private accept(rules: DeliveredRules, startedAt: Moment): void {
    const { newest } = this;
    if (newest && newest.environmentId !== rules.environmentId) return this.fail(new FlagsError('invalid_response'));
    if (newest && newest.organizationId === rules.organizationId) {
      const newer = rules.epoch - newest.epoch || rules.revision - newest.revision;
      if (newer < 0 || (newer === 0 && rules.digest !== newest.digest)) {
        return this.fail(new FlagsError('outdated_response'));
      }
    } else if (newest) {
      // The application moved. The numbers start anew, and nobody keeps the rules of the former organization.
      this.end();
    }
    this.newest = rules;
    this.access.expiresAt = rules.expiresAt;
    this.rules = { ...rules, access: this.access, confirmedAt: startedAt };
    this.succeed();
  }

  /** Takes the rules away, also from requests that pinned them. */
  private end(): void {
    this.access.ended = true;
    this.access = { ended: false, expiresAt: null };
    this.rules = null;
    this.token = null;
  }

  private succeed(): void {
    this.error = null;
    this.failures = 0;
    this.retry = null;
  }

  private fail(error: FlagsError, retryAfter = 0): void {
    this.error = error;
    const backoff = Math.min(1_000 * 2 ** this.failures, MAX_RETRY_MS);
    this.failures = Math.min(this.failures + 1, 10);
    // Random, so that processes that failed together do not come back together.
    const jitter = backoff / 2 + (Math.random() * backoff) / 2;
    this.retry = {
      from: moment(),
      delayMs: retryAfter > 0 ? Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS) * 1_000 + jitter : jitter,
    };
  }
}

/** Sources per `fetch`. A process rarely has more than one credential. */
const MAX_SOURCES = 50;

/** Asks through the current global `fetch`, because frameworks replace it. */
const globalFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);
const sources = new WeakMap<typeof globalThis.fetch, Map<string, FlagSource>>();

/** Next.js can cache what `fetch` returns. Some edge runtimes do not know the option and refuse it. */
const uncached =
  (fetch: typeof globalThis.fetch): typeof globalThis.fetch =>
  (input, init) =>
    fetch(
      input,
      typeof Request !== 'undefined' && 'cache' in Request.prototype ? { ...init, cache: 'no-store' } : init
    );

/** The source of a credential. A new secret is another credential and starts without rules. */
export const flagSource = (
  baseUrl: string,
  credential: FlagCredential,
  fetch: typeof globalThis.fetch = globalFetch
): FlagSource => {
  let known = sources.get(fetch);
  if (!known) sources.set(fetch, (known = new Map<string, FlagSource>()));
  const id = JSON.stringify(
    'key' in credential ? [baseUrl, credential.key] : [baseUrl, credential.clientId, credential.clientSecret]
  );
  const source = known.get(id) ?? new FlagSource(baseUrl, credential, uncached(fetch));
  // The first entry is the one that was not used for the longest time.
  known.delete(id);
  known.set(id, source);
  if (known.size > MAX_SOURCES) known.delete([...known.keys()][0]);
  return source;
};
