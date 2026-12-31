'use client';

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type Context,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { FlagJson, ServedValue } from './json';
import { LiveFlags, LOADING, NOT_VISIBLE, reportOnce, valueOf, visitorId, type FlagsVisitor } from './live';

export type { ClientFlagValues } from './client-values';
export type { FlagsVisitor } from './live';

/** Everything that `forClient()` can return. A field is `undefined` when the type of its fallback allows that. */
type ClientValues = Readonly<Record<string, ClientValue>>;
type ClientValue =
  | FlagJson
  | undefined
  | readonly ClientValue[]
  | {
      readonly [field: string]: ClientValue;
    };

/** What the hooks know at one moment. */
interface State {
  /** `null` while the values are on their way, and when there are none. */
  readonly values: ClientValues | null;
  readonly isReady: boolean;
}

/**
 * Where the hooks read. It stays the same object when values arrive: React throws away what a server rendered in a
 * `Suspense` boundary when a context changes before the browser has taken that part over.
 */
interface Store {
  readonly subscribe: (listener: () => void) => () => void;
  readonly read: () => State;
  /** What the server knew when it rendered the page. */
  readonly readFirst: () => State;
  /** What to tell a developer about a flag that is not in `values`. */
  readonly whyMissing: string;
}

const NOTHING: State = { values: null, isReady: true };
const getLoading = (): State => LOADING;
const getNothing = (): State => NOTHING;
const never = (): (() => void) => () => undefined;
const NO_PROVIDER: Store = { subscribe: never, read: getNothing, readFirst: getNothing, whyMissing: '' };
/** The build key can be missing on only one side, so a page looks the same at first with and without one. */
const NO_KEY: Store = { ...NO_PROVIDER, readFirst: getLoading };

/**
 * The context of this copy of React. An app can load this file twice, as an ES module and as CommonJS, and the
 * provider of one has to reach the hooks of the other. Two copies of React must not share a context. The number changes
 * with the form of `Store`.
 */
const flagsContext = ((): Context<Store | undefined> => {
  const shared = globalThis as {
    [key: symbol]: WeakMap<typeof createContext, Context<Store | undefined>> | undefined;
  };
  const contexts = (shared[Symbol.for('@gigadrive/sdk/flags/react/3')] ??= new WeakMap());
  const existing = contexts.get(createContext);
  if (existing) return existing;
  const created = createContext<Store | undefined>(undefined);
  contexts.set(createContext, created);
  return created;
})();

const isPromise = (values: ServerFlagsProviderProps['values']): values is PromiseLike<ClientValues> =>
  typeof (values as { then?: unknown } | null)?.then === 'function';

/** For values that your own server decided. */
export interface ServerFlagsProviderProps {
  /**
   * What `forClient()` returned on the server. Hooks return their fallbacks for `null`, and while a promise is
   * pending or after it failed. Only a promise counts as loading for `useFlagsReady()`. Another promise replaces the
   * one before at once, and what that one still brings is ignored. Keep the promise between renders, for example with
   * `useMemo`. If it can fail, handle that where you create it: a page that is rendered on a server never waits for it.
   */
  readonly values: ClientValues | PromiseLike<ClientValues> | null;
  readonly children?: ReactNode;
}

/** For values that the browser asks for itself. */
export interface BrowserFlagsProviderProps extends FlagsVisitor {
  /**
   * The client key of the environment, from the **Access** page of the feature flags. It is not a secret. Next.js apps
   * that Gigadrive Network builds can leave it out, because the build sets `NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY`.
   */
  readonly clientKey?: string;
  /** Default: `https://api.gigadrive.network` */
  readonly baseUrl?: string;
  readonly values?: undefined;
  readonly children?: ReactNode;
}

/** Props of {@link FlagsProvider}. */
export type FlagsProviderProps = ServerFlagsProviderProps | BrowserFlagsProviderProps;

/** What a server passed, at once or later. */
const serverStore = (passed: ServerFlagsProviderProps['values']): Store & { start(): void } => {
  const listeners = new Set<() => void>();
  const first: State = isPromise(passed) ? LOADING : { values: passed, isReady: true };
  let state = first;
  // A `catch` that only logs makes a promise bring `undefined`.
  const arrive = (values: ClientValues | null | undefined) => {
    if (state !== LOADING) return;
    state = { values: values ?? null, isReady: true };
    for (const listener of [...listeners]) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    read: () => state,
    readFirst: () => first,
    whyMissing: 'the server did not pass this flag',
    start: () => {
      if (isPromise(passed)) void passed.then(arrive, () => arrive(null));
    },
  };
};

function ServerValues({ values, children }: ServerFlagsProviderProps): ReactElement {
  // Other values are another store, because those from before can be of somebody who signed out.
  const store = useMemo(() => serverStore(values ?? null), [values]);
  useEffect(() => store.start(), [store]);
  return createElement(flagsContext.Provider, { value: store }, children);
}

/**
 * Set by the build on Gigadrive Network. Bundlers replace the whole expression, so it must stay as it is. Where none did,
 * a browser has no `process`.
 */
const buildKey = (): string | undefined => {
  try {
    return process.env.NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY;
  } catch {
    return undefined;
  }
};

function BrowserValues({ clientKey, baseUrl, children, ...visitor }: BrowserFlagsProviderProps): ReactElement {
  const key = clientKey || buildKey() || '';
  const id = visitorId(visitor);
  // Only the first visitor. The effect below passes on the others, so that they share one connection to the page.
  const live = useMemo(() => new LiveFlags(key, baseUrl, id), [key, baseUrl]);
  useEffect(() => {
    live.identify(id);
  }, [live, id]);
  useEffect(() => {
    if (key) return live.start();
    reportOnce('clientKey', 'FlagsProvider has no clientKey, so all feature flags have their fallbacks.');
    return undefined;
  }, [live, key]);
  const store = useMemo((): Store => {
    if (!key) return NO_KEY;
    return {
      subscribe: live.subscribe,
      // `identify` runs after the first render for somebody else, which must not show the values of whoever was there.
      read: () => (live.id === id ? live.state : LOADING),
      readFirst: getLoading,
      whyMissing: NOT_VISIBLE,
    };
  }, [live, id, key]);
  return createElement(flagsContext.Provider, { value: store }, children);
}

/** Those that make no sense with the values of a server. */
const BROWSER_PROPS = ['clientKey', 'user', 'organization', 'attributes', 'baseUrl'];

/**
 * Passes flag values to the components below it.
 *
 * With `user` and the like, the browser asks Gigadrive for the values, and again when somebody comes back to the page.
 * It never gets the rules, and only flags that somebody made visible to browsers. Until the values arrive, hooks return
 * their fallbacks. With `values`, it passes on what your own server decided and makes no request.
 *
 * @example
 * <FlagsProvider clientKey="gdnet_pub_..." user={session.userId}>{children}</FlagsProvider>
 *
 * @example
 * // On the server
 * const { forClient } = await flags.forRequest({ units: { user: session.userId } });
 * return <FlagsProvider values={await forClient()}>{children}</FlagsProvider>;
 */
export function FlagsProvider(props: FlagsProviderProps): ReactElement {
  // Also when they are `undefined`, because values that are still on their way must not turn into requests. Only the other
  // props say that no server passes any.
  const isServed = props.values !== undefined || ('values' in props && !BROWSER_PROPS.some((name) => name in props));
  return isServed
    ? createElement(ServerValues, props as ServerFlagsProviderProps)
    : createElement(BrowserValues, props);
}

/**
 * The value of a flag. It is the fallback while the values are on their way, and when the browser may not see the flag or
 * its type is another one.
 *
 * Everybody can change values in their own browser. Check on the server what somebody may do.
 *
 * @example
 * const isNew = useFlag('new-checkout', false);
 */
export function useFlag(key: string, fallback: boolean): boolean;
export function useFlag(key: string, fallback: string): string;
export function useFlag(key: string, fallback: number): number;
export function useFlag<const Value extends object>(key: string, fallback: Value): ServedValue<Value>;
export function useFlag(key: string, fallback: boolean | string | number | object): unknown {
  const store = useContext(flagsContext);
  const { subscribe, read, readFirst, whyMissing } = store ?? NO_PROVIDER;
  const { values } = useSyncExternalStore(subscribe, read, readFirst);
  if (store === undefined) {
    reportOnce(key, `useFlag('${key}') returns its fallback, because there is no FlagsProvider above it.`);
  }
  return values === null ? fallback : valueOf(values, key, fallback, whyMissing);
}

/**
 * Whether `useFlag` returns more than fallbacks by now, or never will because the first attempt failed. Use it to show a
 * placeholder instead of content that changes a moment later.
 *
 * @example
 * if (!useFlagsReady()) return <Skeleton />;
 */
export function useFlagsReady(): boolean {
  const { subscribe, read, readFirst } = useContext(flagsContext) ?? NO_PROVIDER;
  return useSyncExternalStore(subscribe, read, readFirst).isReady;
}
