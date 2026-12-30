/** Values of flags by key: the only part of a decision that a browser gets. */
export type ClientFlagValues = Readonly<Record<string, boolean | string>>;

/** Any boolean for `false`, and any string for `'light'`. A type that allows both stays that way. */
type Widened<Value> = Value extends boolean ? boolean : Value extends string ? string : never;

/** What the flags of `Client` can decide. When the types do not say which flags are listed, each one can be missing. */
export type ClientValues<Client extends ClientFlagValues = ClientFlagValues> = {
  readonly [Key in keyof Client]: Widened<Client[Key]> | (string extends Key ? undefined : never);
};
