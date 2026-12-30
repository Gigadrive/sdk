/** Values of flags by key: the only part of a decision that a browser gets. */
export type ClientFlagValues = Readonly<Record<string, boolean | string>>;

/** What the flags of `Client` can decide. A fallback of `false` stands for any boolean. */
export type ClientValues<Client extends ClientFlagValues> = {
  readonly [Key in keyof Client]: Client[Key] extends boolean ? boolean : string;
};
