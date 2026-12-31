'use client';

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type Context,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { FlagJson, ServedValue } from './json';
import {
  LiveFlags,
  NOT_VISIBLE,
  reportOnce,
  valueOf,
  visitorId,
  type BrowserFlagsState,
  type FlagsVisitor,
} from './live';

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

/** What the hooks know. There is none without a provider. */
interface Values {
  /** `null` while the values are on their way, and when there are none. */
  readonly values: ClientValues | null;
  readonly isReady: boolean;
  /** What to tell a developer about a flag that is not in `values`. */
  readonly whyMissing: string;
}

/**
 * The context of this copy of React. An app can load this file twice, as an ES module and as CommonJS, and the
 * provider of one has to reach the hooks of the other. Two copies of React must not share a context. The number changes
 * with the form of `Values`.
 */
const flagsContext = ((): Context<Values | undefined> => {
  const shared = globalThis as {
    [key: symbol]: WeakMap<typeof createContext, Context<Values | undefined>> | undefined;
  };
  const contexts = (shared[Symbol.for('@gigadrive/sdk/flags/react/2')] ??= new WeakMap());
  const existing = contexts.get(createContext);
  if (existing) return existing;
  const created = createContext<Values | undefined>(undefined);
  contexts.set(createContext, created);
  return created;
})();

const isPromise = (values: ServerFlagsProviderProps['values']): values is PromiseLike<ClientValues> =>
  typeof (values as { then?: unknown } | null)?.then === 'function';

/** For values that your own server decided. */
export interface ServerFlagsProviderProps {
  /**
   * What `forClient()` returned on the server. Hooks return their fallbacks for `null`, and while a promise is
   * pending or after it failed. Another promise replaces the one before at once, and what that one still brings is
   * ignored. Keep the promise between renders, for example with `useMemo`. If it can fail, handle that where you create
   * it: a page that is rendered on a server never waits for it.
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

function ServerValues({ values, children }: ServerFlagsProviderProps): ReactElement {
  const [arrived, setArrived] = useState<{ readonly from: unknown; readonly values: ClientValues | null } | null>(null);
  useEffect(() => {
    if (!isPromise(values)) return;
    let isCurrent = true;
    const arrive = (result: ClientValues | null) => {
      if (isCurrent) setArrived({ from: values, values: result });
    };
    values.then(arrive, () => arrive(null));
    return () => {
      isCurrent = false;
      // The values can be those of somebody who signed out.
      setArrived(null);
    };
  }, [values]);
  const isHere = !isPromise(values) || arrived?.from === values;
  const current = (isPromise(values) ? (isHere ? arrived?.values : null) : values) ?? null;
  const value = useMemo(
    () => ({ values: current, isReady: isHere, whyMissing: 'the server did not pass this flag' }),
    [current, isHere]
  );
  return createElement(flagsContext.Provider, { value }, children);
}

/** Set by the build on Gigadrive Network. Bundlers replace the whole expression, so it must stay as it is. */
const buildKey = (): string | undefined =>
  typeof process === 'undefined' ? undefined : process.env.NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY;

const LOADING: BrowserFlagsState = { values: null, isReady: false };
const getLoading = (): BrowserFlagsState => LOADING;

function BrowserValues({ clientKey, baseUrl, children, ...visitor }: BrowserFlagsProviderProps): ReactElement {
  const key = clientKey || buildKey() || '';
  const id = visitorId(visitor);
  // Only the first visitor. The effect below passes on the others, so that they share one connection to the page.
  const live = useMemo(() => new LiveFlags(key, baseUrl, id), [key, baseUrl]);
  const state = useSyncExternalStore(live.subscribe, () => live.state, getLoading);
  useEffect(() => {
    live.identify(id);
  }, [live, id]);
  useEffect(() => {
    if (key) return live.start();
    reportOnce('clientKey', 'FlagsProvider has no clientKey, so all feature flags have their fallbacks.');
    return undefined;
  }, [live, key]);
  // The effect runs after this render, which must not show the values of whoever was signed in before.
  const { values, isReady } = live.id === id ? state : LOADING;
  const value = useMemo(() => ({ values, isReady: isReady || !key, whyMissing: NOT_VISIBLE }), [values, isReady, key]);
  return createElement(flagsContext.Provider, { value }, children);
}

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
  // Also when they are `undefined`, because values that are still on their way must not turn into requests.
  return 'values' in props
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
  const context = useContext(flagsContext);
  if (context === undefined) {
    reportOnce(key, `useFlag('${key}') returns its fallback, because there is no FlagsProvider above it.`);
    return fallback;
  }
  const { values, whyMissing } = context;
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
  return useContext(flagsContext)?.isReady ?? true;
}
