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
export type ServedValue<Value> = OneObject<
  Value extends object ? (object extends Value ? FlagObject : Served<Value>) : Served<Value>
>;

type Served<Value> = OneObject<
  unknown extends Value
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
                : AcceptsPrimitive<Value> extends true
                  ? FlagJson
                  : object extends Value
                    ? // An empty list is an object too.
                      FlagObject | readonly FlagJson[]
                    : {
                        // True for the fields of a map and for optional ones, which the fallback need not have.
                        readonly [Field in keyof Value]: Record<never, never> extends Pick<Value, Field>
                          ? FlagJson
                          : Served<Value[Field]>;
                      }
>;

/** Types such as `{}` also take a text, a number or a boolean. */
type AcceptsPrimitive<Value> = string extends Value
  ? true
  : number extends Value
    ? true
    : boolean extends Value
      ? true
      : false;

/**
 * Of several types of objects, only one whose fields all others have too. The value was checked for one of them, and
 * can have a field of another one with any type. The same goes for lists, whose entries can be such objects.
 */
type OneObject<All, One = All> = One extends readonly unknown[]
  ? [Extract<All, readonly unknown[]>] extends [One]
    ? One
    : readonly FlagJson[]
  : One extends object
    ? [Exclude<Extract<All, object>, readonly unknown[]>] extends [One]
      ? One
      : FlagObject
    : One;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether an object has nothing but the fields that JSON would have. */
const isPlain = (value: Record<string, unknown>): boolean => {
  const prototype: unknown = Object.getPrototypeOf(value);
  // The `Object` of another realm, such as a test runner, is as good.
  const isObject = prototype === null || Object.getPrototypeOf(prototype) === null;
  return isObject && Object.getOwnPropertyNames(value).length === Object.keys(value).length;
};

/**
 * A frozen copy of a JSON value, which nobody can change after it was checked.
 *
 * @throws TypeError for anything else. `JSON.stringify` turns `NaN` into `null` and a date into a string without a word.
 */
export const jsonCopy = (value: unknown): unknown => {
  if (Array.isArray(value)) return Object.freeze(Array.from(value, jsonCopy));
  if (isRecord(value) && isPlain(value)) {
    const fields = Object.entries(value).filter(([, entry]) => entry !== undefined);
    return Object.freeze(Object.fromEntries(fields.map(([field, entry]) => [field, jsonCopy(entry)])));
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) return value;
  throw new TypeError('Expected JSON');
};

/** Whether code that can work with the fallback can work with the value: see {@link ServedValue}. */
export const fits = (value: unknown, fallback: unknown): boolean => {
  if (fallback === null || fallback === undefined) return true;
  if (Array.isArray(fallback)) {
    if (!Array.isArray(value)) return false;
    return fallback.length === 0 || value.every((entry) => fallback.some((example) => fits(entry, example)));
  }
  if (!isRecord(fallback)) return typeof value === typeof fallback;
  // What a class adds, such as a getter, is part of the type, but nothing here could ask the value for it.
  return (
    isPlain(fallback) &&
    isRecord(value) &&
    Object.entries(fallback).every(
      ([field, example]) =>
        example === undefined || (Object.prototype.hasOwnProperty.call(value, field) && fits(value[field], example))
    )
  );
};
