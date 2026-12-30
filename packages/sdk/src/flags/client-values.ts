import type { FlagValue, ServedValue } from './json';

/** Values of flags by key: the only part of a decision that a browser gets. An object is the value of a JSON flag. */
export type ClientFlagValues = Readonly<Record<string, FlagValue>>;

/** The flags that a browser may know, with their fallbacks. An object of any type can be the one of a JSON flag. */
export type ClientFlagFallbacks = Readonly<Record<string, boolean | string | number | object>>;

/**
 * What the flags of `Client` can decide. When the types do not say which flags are listed, each one can be missing. Of
 * several lists, nobody knows which one a value was checked for, so the fallbacks of a flag count together.
 */
export type ClientValues<Client extends ClientFlagFallbacks = ClientFlagValues> = {
  readonly [Key in KeyOf<Client>]: ServedValue<FallbackOf<Client, Key>> | MissingOf<Client, Key>;
};

// Each of these looks at one list after the other.
type KeyOf<Client> = Client extends unknown ? keyof Client : never;
type FallbackOf<Client, Key> = Client extends unknown
  ? Key extends keyof Client
    ? Exclude<Client[Key], undefined>
    : never
  : never;
type MissingOf<Client, Key> = Client extends unknown
  ? Key extends keyof Client
    ? Record<never, never> extends Pick<Client, Key>
      ? undefined
      : never
    : undefined
  : never;
