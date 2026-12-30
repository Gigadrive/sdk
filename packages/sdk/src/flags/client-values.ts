import type { ServedValue } from './json';

/** Values of flags by key: the only part of a decision that a browser gets. An object is the value of a JSON flag. */
export type ClientFlagValues = Readonly<Record<string, boolean | string | number | object>>;

/** What the flags of `Client` can decide. When the types do not say which flags are listed, each one can be missing. */
export type ClientValues<Client extends ClientFlagValues = ClientFlagValues> = {
  readonly [Key in keyof Client]:
    ServedValue<Client[Key]> | (Record<never, never> extends Pick<Client, Key> ? undefined : never);
};
