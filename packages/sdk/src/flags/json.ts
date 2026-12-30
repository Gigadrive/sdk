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
 * Where the fallback has `null` or nothing, the value can be anything.
 */
export type ServedValue<Value> = Value extends boolean
  ? boolean
  : Value extends string
    ? string
    : Value extends number
      ? number
      : Value extends null | undefined
        ? FlagJson
        : Value extends ReadonlyArray<infer Entry>
          ? ReadonlyArray<[Entry] extends [never] ? FlagJson : ServedValue<Entry>>
          : object extends Value
            ? FlagObject
            : { readonly [Field in keyof Value]: ServedValue<Value[Field]> };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
