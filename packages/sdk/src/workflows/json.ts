import { utf8Encode } from '../queues/encoding';
import { WorkflowPayloadError } from './errors';

/**
 * What is left of `T` after `JSON.parse(JSON.stringify(value))`: a `Date` becomes
 * a string, a function or `undefined` property disappears, a `Map` becomes `{}`.
 *
 * Step results are typed this way because a replayed run reads them from storage.
 */
export type Jsonify<T> = 0 extends 1 & T
  ? T // any
  : unknown extends T
    ? T
    : T extends string | number | boolean | null | undefined | void
      ? T
      : T extends { toJSON(): infer R }
        ? Jsonify<R>
        : T extends bigint | symbol | ((...args: never[]) => unknown)
          ? never
          : T extends readonly unknown[]
            ? { -readonly [K in keyof T]: JsonifyElement<T[K]> }
            : T extends object
              ? {
                  [
                    K in keyof T as K extends string | number ? (IsDropped<T[K]> extends true ? never : K) : never
                  ]: Jsonify<T[K]>;
                }
              : never;

/** An array keeps its length: what an object would drop becomes `null` in it. */
type JsonifyElement<T> = T extends undefined | void | symbol | ((...args: never[]) => unknown) ? null : Jsonify<T>;

type IsDropped<T> = [T] extends [symbol | ((...args: never[]) => unknown)]
  ? [T] extends [never]
    ? false
    : true
  : false;

/** Largest input, step result, event payload or output the platform keeps, in bytes. */
export const PAYLOAD_BYTES_MAX = 1024 * 1024;

/**
 * Passes a value through JSON, so that a step returns the same on its first run as
 * on every replay.
 *
 * @internal
 */
export const serialize = (what: string, value: unknown): unknown => {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    // A BigInt or a cycle.
    throw new WorkflowPayloadError(`${what} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (text === undefined) return undefined;
  // Encoding is only needed near the limit: UTF-8 takes one to three bytes per character.
  const bytes = text.length * 3 <= PAYLOAD_BYTES_MAX ? text.length : utf8Encode(text).byteLength;
  if (bytes > PAYLOAD_BYTES_MAX) {
    throw new WorkflowPayloadError(
      `${what} is ${String(bytes)} bytes, and at most ${String(PAYLOAD_BYTES_MAX)} are kept. Store large data in File Storage and pass a reference.`
    );
  }
  return JSON.parse(text) as unknown;
};

/**
 * Copies a value that is JSON already. `structuredClone` would refuse a value that is nested deeper than its
 * own limit, which is lower than the one of JSON.
 *
 * @internal
 */
export const copyJson = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));
