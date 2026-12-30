/** Anything inside the value of a JSON flag. */
export type FlagJson = string | number | boolean | null | readonly FlagJson[] | FlagObject;

/** The value of a JSON flag. It is always an object, so that a later variation can have more fields. */
export interface FlagObject {
  readonly [field: string]: FlagJson;
}

/** The value of a flag: a boolean, a string, a number or a JSON object. */
export type FlagValue = boolean | string | number | FlagObject;

/**
 * What a flag can return for a fallback of this type. `false` stands for any boolean, `'light'` for any string and `5`
 * for any number. An object stands for one that has its fields with values of the same types. It can have more of them.
 * Where the fallback has `null` or nothing, the value can be anything. So can the entries of a list whose type does not
 * say that it has any, such as `string[]`, and the fields of a map such as `Record<string, number>`: a flag is not
 * checked for what the fallback does not show.
 */
export type ServedValue<Value> = Value extends object
  ? object extends Value
    ? FlagObject
    : Served<Value>
  : Served<Value>;

type Served<Value> = unknown extends Value
  ? FlagJson | undefined
  : Value extends boolean
    ? boolean
    : Value extends string
      ? string
      : Value extends number
        ? number
        : Value extends null
          ? FlagJson
          : Value extends undefined
            ? FlagJson | undefined
            : Value extends ReadonlyArray<infer Entry>
              ? ReadonlyArray<Value extends readonly [unknown, ...unknown[]] ? Served<Entry> : FlagJson>
              : object extends Value
                ? // An empty list is an object too.
                  FlagObject | readonly FlagJson[]
                : {
                    // True for the fields of a map and for optional ones, which the fallback need not have.
                    readonly [Field in keyof Value]: Record<never, never> extends Pick<Value, Field>
                      ? FlagJson
                      : Served<Value[Field]>;
                  };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPlain = (value: Record<string, unknown>): boolean => {
  const prototype: unknown = Object.getPrototypeOf(value);
  // The `Object` of another realm, such as a test runner, is as good.
  return prototype === null || Object.getPrototypeOf(prototype) === null;
};

/** Whether JSON can say it. `JSON.stringify` turns `NaN` into `null` and a date into a string without a word. */
export const isJson = (value: unknown): boolean => {
  if (Array.isArray(value)) return Array.from(value).every(isJson);
  if (isRecord(value)) {
    return isPlain(value) && Object.values(value).every((entry) => entry === undefined || isJson(entry));
  }
  return value === null || ['boolean', 'string'].includes(typeof value) || Number.isFinite(value);
};

/** A copy that nobody can change. */
export const frozenCopy = (value: unknown): unknown => {
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy));
  if (!isRecord(value)) return value;
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([field, entry]) => [field, frozenCopy(entry)])));
};

/** Whether code that can work with the fallback can work with the value: see {@link ServedValue}. */
export const fits = (value: unknown, fallback: unknown): boolean => {
  if (fallback === null || fallback === undefined) return true;
  if (Array.isArray(fallback)) {
    if (!Array.isArray(value)) return false;
    return fallback.length === 0 || value.every((entry) => fallback.some((example) => fits(entry, example)));
  }
  if (!isRecord(fallback)) return typeof value === typeof fallback;
  return (
    isRecord(value) &&
    Object.entries(fallback).every(
      ([field, example]) =>
        example === undefined || (Object.prototype.hasOwnProperty.call(value, field) && fits(value[field], example))
    )
  );
};
