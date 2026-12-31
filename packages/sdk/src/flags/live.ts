import { retryAfterSeconds } from '../retry-after';
import type { ClientFlagValues } from './client-values';
import { fits, isRecord, type FlagJson, type ServedValue } from './json';
import type { FlagAttribute } from './wire';

export type { ClientFlagValues } from './client-values';

const DEFAULT_BASE_URL = 'https://api.gigadrive.network';
/** A request that takes longer counts as failed. */
const REQUEST_MS = 5_000;
/** Somebody who comes back to the page gets new values when theirs are older. */
const REFRESH_MS = 60_000;
/** Between attempts after a failure. The last one stays. */
const RETRY_MS = [5_000, 30_000, 120_000];
const MAX_RETRY_AFTER_MS = 10 * 60_000;

/** Whom the flags are for. The browser says this itself, so anybody can ask for the values of anybody. */
export interface FlagsVisitor {
  /** An opaque, stable ID. Percentages need one, also for people who are not signed in. */
  readonly user?: string | null;
  readonly organization?: string | null;
  /** Flat values that rules can compare. Leave out names, email addresses and secrets. */
  readonly attributes?: Readonly<Record<string, FlagAttribute>> | null;
}

export interface BrowserFlagsOptions extends FlagsVisitor {
  /**
   * The client key of the environment, from the **Access** page of the feature flags. It is not a secret. It only gives
   * the values of flags that somebody made visible to browsers.
   */
  readonly clientKey: string;
  /** Default: `https://api.gigadrive.network` */
  readonly baseUrl?: string;
}

/** What is known at one moment. Every change is another object. */
export interface BrowserFlagsState {
  /** `null` until the first values arrive, and when the client key has no access. */
  readonly values: ClientFlagValues | null;
  /** The first attempt is over, whether it brought values or not. */
  readonly isReady: boolean;
}

/** Reads flags without a server of your own. */
export interface BrowserFlags {
  /** The value of a flag, or the fallback while there is none, or when it has another type. */
  get(key: string, fallback: boolean): boolean;
  get(key: string, fallback: string): string;
  get(key: string, fallback: number): number;
  get<const Value extends object>(key: string, fallback: Value): ServedValue<Value>;
  readonly state: BrowserFlagsState;
  /** Resolves once the first attempt for the current visitor is over, or after `close()`. It never rejects. */
  ready(): Promise<void>;
  /**
   * Call it when somebody signs in, signs out or switches the organization. The values from before are gone at once. It
   * does nothing after `close()`.
   */
  identify(visitor: FlagsVisitor): void;
  /** Calls `listener` after each change, and returns how to end that. */
  subscribe(listener: () => void): () => void;
  /** Ends all requests. The values stay as they are, whoever signs in after that. */
  close(): void;
}

const reported = new Set<string>();
/** Tells once about something that only the developer can fix. */
export const reportOnce = (id: string, problem: string): void => {
  if (reported.has(id)) return;
  reported.add(id);
  console.warn(`[@gigadrive/sdk] ${problem}`);
};

/** The value of a flag that fits its fallback, and otherwise the fallback. */
export const valueOf = (
  values: Readonly<Record<string, unknown>>,
  key: string,
  fallback: unknown,
  whyMissing: string
): unknown => {
  // Browsers that React 18 supports lack `Object.hasOwn`, and bundlers do not add it.
  const value = Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
  if (value !== undefined && fits(value, fallback)) return value;
  const problem = value === undefined ? whyMissing : 'the flag has another type';
  // The key is in this bundle anyway.
  reportOnce(key, `useFlag('${key}') returns its fallback, because ${problem}.`);
  return fallback;
};

export const NOT_VISIBLE = 'there is no such flag that browsers may see';

/** The same text for the same visitor, however the object was made. */
export const visitorId = ({ user, organization, attributes }: FlagsVisitor): string =>
  JSON.stringify([
    user || null,
    organization || null,
    Object.entries(attributes ?? {})
      .filter(([, value]) => (value as unknown) !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  ]);

const bodyOf = (clientKey: string, id: string): string => {
  const [user, organization, attributes] = JSON.parse(id) as [string | null, string | null, [string, FlagAttribute][]];
  return JSON.stringify({
    clientKey,
    units: { ...(user === null ? null : { user }), ...(organization === null ? null : { organization }) },
    attributes: Object.fromEntries(attributes),
  });
};

type Answer =
  | { readonly kind: 'values'; readonly values: ClientFlagValues }
  /** Only a change of the settings or of the code helps. */
  | { readonly kind: 'refused'; readonly code: string }
  | { readonly kind: 'failed'; readonly retryAfterMs: number };

const REFUSALS: Readonly<Record<string, string>> = {
  invalid_client_key: 'The client key belongs to no environment. Copy it from the Access page of the feature flags',
  access_not_granted: 'The organization of this environment cannot use feature flags at the moment',
  invalid_request: 'The API did not accept the user, the organization or the attributes',
};

const readAnswer = async (response: Response): Promise<Answer> => {
  const body: unknown = await response.json().catch(() => null);
  if (response.ok && isRecord(body) && isRecord(body.values)) {
    return { kind: 'values', values: body.values as Record<string, FlagJson> as ClientFlagValues };
  }
  // A body that is too large is refused before anybody reads it.
  const code =
    response.status === 413 ? 'invalid_request' : isRecord(body) && typeof body.code === 'string' ? body.code : '';
  if (Object.prototype.hasOwnProperty.call(REFUSALS, code)) return { kind: 'refused', code };
  const seconds = retryAfterSeconds(response.headers) ?? 0;
  return { kind: 'failed', retryAfterMs: Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS) };
};

/** React Native has a `window` without them. */
interface PageEvents {
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}
/** Of a browser. Described here, because servers load this file too and their types have no page. */
const page = globalThis as {
  readonly document?: PageEvents & { readonly visibilityState?: string };
  readonly window?: PageEvents;
};
const isHidden = (): boolean => page.document?.visibilityState === 'hidden';

export const LOADING: BrowserFlagsState = Object.freeze({ values: null, isReady: false });

/** The part that React uses too. It asks nothing before `start()`, so rendering on a server makes no request. */
export class LiveFlags {
  /** Whom `state` is about. */
  id: string;
  state: BrowserFlagsState = LOADING;
  private readonly url: string;
  private readonly listeners = new Set<() => void>();
  private request: AbortController | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private askedAt = 0;
  /** The API said that this page may not ask before this time. That counts for every visitor. */
  private notBefore = 0;
  private users = 0;

  constructor(
    private readonly clientKey: string,
    baseUrl: string | undefined,
    visitor: string
  ) {
    this.url = `${(baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')}/flags/client`;
    this.id = visitor;
  }

  /** Loads the values and keeps them fresh until the returned function is called. */
  start(): () => void {
    if (this.users++ === 0) {
      page.document?.addEventListener?.('visibilitychange', this.comeBack);
      page.window?.addEventListener?.('online', this.comeOnline);
      this.load();
    }
    let isOver = false;
    return () => {
      if (isOver) return;
      isOver = true;
      if (--this.users > 0) return;
      page.document?.removeEventListener?.('visibilitychange', this.comeBack);
      page.window?.removeEventListener?.('online', this.comeOnline);
      this.stop();
    };
  }

  identify(id: string): void {
    if (id === this.id) return;
    this.id = id;
    this.failures = 0;
    this.stop();
    this.change(LOADING);
    // A listener can have named somebody else already.
    if (this.users > 0 && this.id === id) this.load();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private readonly comeBack = (): void => {
    if (!isHidden() && Date.now() - this.askedAt >= REFRESH_MS) this.load();
  };

  private readonly comeOnline = (): void => {
    if (this.failures > 0 && !isHidden()) this.load();
  };

  private stop(): void {
    clearTimeout(this.retry);
    this.request?.abort();
    this.request = null;
  }

  private change(state: BrowserFlagsState): void {
    if (state === this.state) return;
    this.state = state;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        // The others and the next request do not depend on it.
        console.error(error);
      }
    }
  }

  /** Without values so far, hooks go on with their fallbacks. Values from before stay as they are. */
  private giveUp(): void {
    if (!this.state.isReady) this.change(Object.freeze({ values: null, isReady: true }));
  }

  private retryIn(ms: number): void {
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      // Nobody needs new values in the background. Coming back asks again.
      if (!isHidden()) this.load();
      else this.askedAt = 0;
    }, ms);
    // On a server, waiting must not keep the process alive.
    (this.retry as { unref?: () => void }).unref?.();
  }

  private load(): void {
    this.stop();
    const pause = Math.min(this.notBefore - Date.now(), 2 * MAX_RETRY_AFTER_MS);
    if (pause > 0) {
      this.retryIn(pause);
      return this.giveUp();
    }
    const request = new AbortController();
    this.request = request;
    this.askedAt = Date.now();
    void this.ask(request).then((answer) => {
      // Somebody else is signed in now, or nobody looks any more.
      if (this.request !== request) return;
      this.request = null;
      this.settle(answer);
    });
  }

  private settle(answer: Answer): void {
    if (answer.kind === 'values') {
      this.failures = 0;
      // The same objects as before, so that a page which asks again only renders again when something is different.
      if (JSON.stringify(answer.values) === JSON.stringify(this.state.values)) return;
      return this.change(Object.freeze({ values: answer.values, isReady: true }));
    }
    if (answer.kind === 'refused') {
      this.failures = 0;
      reportOnce(answer.code, `Feature flags have their fallbacks. ${REFUSALS[answer.code]}.`);
      return this.change(Object.freeze({ values: null, isReady: true }));
    }
    const pause = RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)];
    // Not everybody at once after an outage, or after a minute with too many requests.
    const asked = answer.retryAfterMs * (1 + Math.random());
    this.notBefore = Date.now() + asked;
    this.retryIn(Math.max(pause * (0.5 + Math.random()), asked));
    this.giveUp();
  }

  private async ask(request: AbortController): Promise<Answer> {
    const timer = setTimeout(() => request.abort(), REQUEST_MS);
    try {
      const response = await fetch(this.url, {
        method: 'POST',
        // A browser sends plain text to another site without asking first, which saves a request each time.
        headers: { 'Content-Type': 'text/plain' },
        body: bodyOf(this.clientKey, this.id),
        credentials: 'omit',
        cache: 'no-store',
        signal: request.signal,
      });
      return await readAnswer(response);
    } catch {
      return { kind: 'failed', retryAfterMs: 0 };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Reads flags in a browser, without React and without a server of your own. It gets values and never the rules, and only
 * those of flags that somebody made visible to browsers.
 *
 * Everybody can change values in their own browser. Check on the server what somebody may do. Do not call it on a server:
 * all requests there would share the values of one visitor.
 *
 * @example
 * const flags = createBrowserFlags({ clientKey: 'gdnet_pub_...', user: session.userId });
 * await flags.ready();
 * if (flags.get('new-checkout', false)) showNewCheckout();
 */
export const createBrowserFlags = ({ clientKey, baseUrl, ...visitor }: BrowserFlagsOptions): BrowserFlags => {
  const live = new LiveFlags(clientKey, baseUrl, visitorId(visitor));
  const waiting = new Set<() => void>();
  let isClosed = false;
  const letGo = (): void => {
    if (!live.state.isReady && !isClosed) return;
    for (const resolve of waiting) resolve();
    waiting.clear();
  };
  live.subscribe(letGo);
  const stop = live.start();
  return {
    get: ((key: string, fallback: unknown) =>
      live.state.values ? valueOf(live.state.values, key, fallback, NOT_VISIBLE) : fallback) as BrowserFlags['get'],
    get state() {
      return live.state;
    },
    ready: () =>
      new Promise((resolve) => {
        waiting.add(resolve);
        letGo();
      }),
    identify: (next) => {
      if (!isClosed) live.identify(visitorId(next));
    },
    subscribe: live.subscribe,
    close: () => {
      isClosed = true;
      stop();
      letGo();
    },
  };
};
