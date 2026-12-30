'use client';

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  type Context,
  type ReactElement,
  type ReactNode,
} from 'react';
import { fits, type FlagJson, type ServedValue } from './json';

export type { ClientFlagValues } from './client-values';

/** Everything that `forClient()` can return. A field is `undefined` when the type of its fallback allows that. */
type ClientValues = Readonly<Record<string, ClientValue>>;
type ClientValue =
  | FlagJson
  | undefined
  | readonly ClientValue[]
  | {
      readonly [field: string]: ClientValue;
    };

/** `null` while the values are on their way, and `undefined` without a provider. */
type Values = ClientValues | null | undefined;

/**
 * The context of this copy of React. An app can load this file twice, as an ES module and as CommonJS, and the
 * provider of one has to reach the hooks of the other. Two copies of React must not share a context.
 */
const flagsContext = ((): Context<Values> => {
  const shared = globalThis as { [key: symbol]: WeakMap<typeof createContext, Context<Values>> | undefined };
  const contexts = (shared[Symbol.for('@gigadrive/sdk/flags/react')] ??= new WeakMap());
  const existing = contexts.get(createContext);
  if (existing) return existing;
  const created = createContext<Values>(undefined);
  contexts.set(createContext, created);
  return created;
})();

const isPromise = (values: FlagsProviderProps['values']): values is PromiseLike<ClientValues> =>
  typeof (values as { then?: unknown } | null)?.then === 'function';

/** Props of {@link FlagsProvider}. */
export interface FlagsProviderProps {
  /**
   * What `forClient()` returned on the server. Hooks return their fallbacks for `null`, and while a promise is
   * pending or after it failed. Another promise replaces the one before at once, and what that one still brings is
   * ignored. Keep the promise between renders, for example with `useMemo`. If it can fail, handle that where you create
   * it: a page that is rendered on a server never waits for it.
   */
  readonly values: ClientValues | PromiseLike<ClientValues> | null;
  readonly children?: ReactNode;
}

/**
 * Passes flag values from the server to the components below it. It makes no request and decides nothing, so the
 * browser shows the same as the server did.
 *
 * @example
 * // On the server
 * const { forClient } = await flags.forRequest({ units: { user: session.userId } });
 * return <FlagsProvider values={await forClient()}>{children}</FlagsProvider>;
 */
export function FlagsProvider({ values, children }: FlagsProviderProps): ReactElement {
  const [arrived, setArrived] = useState<{ readonly from: unknown; readonly values: ClientValues } | null>(null);
  useEffect(() => {
    if (!isPromise(values)) return;
    let isCurrent = true;
    values.then(
      (result) => {
        if (isCurrent) setArrived({ from: values, values: result });
      },
      () => undefined
    );
    return () => {
      isCurrent = false;
      // The values can be those of somebody who signed out.
      setArrived(null);
    };
  }, [values]);
  const current = isPromise(values) ? (arrived?.from === values ? arrived.values : null) : values;
  return createElement(flagsContext.Provider, { value: current ?? null }, children);
}

const reported = new Set<string>();
/** Tells once about a flag that can only ever have its fallback. Its key is in this bundle anyway. */
const report = (key: string, problem: string): void => {
  if (reported.has(key)) return;
  reported.add(key);
  console.warn(`[@gigadrive/sdk] useFlag('${key}') returns its fallback, because ${problem}.`);
};

/**
 * The value of a flag that the server decided. It is the fallback while the values are on their way, and when the
 * server did not pass this flag or its type is another one.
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
  const values = useContext(flagsContext);
  if (values === null) return fallback;
  if (values === undefined) {
    report(key, 'there is no FlagsProvider above it');
    return fallback;
  }
  // Browsers that React 18 supports lack `Object.hasOwn`, and bundlers do not add it.
  const value = Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
  if (value !== undefined && fits(value, fallback)) return value;
  report(key, value === undefined ? 'the server did not pass this flag' : 'the flag has another type');
  return fallback;
}
