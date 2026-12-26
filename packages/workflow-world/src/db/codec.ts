/**
 * How entities and events are stored: a JSON document, plus the payload bytes
 * next to it in a BLOB column.
 *
 * Payloads (`Uint8Array`) make up most of a workflow's data. Kept out of the
 * JSON they cost no base64 in the database, a read that does not need them
 * leaves the column out, and they are deleted by clearing it. The document
 * holds a marker in place of every payload: which part of the entity's data it
 * is in, and where.
 *
 * `Date` is the other type JSON has no form for, and gets a marker too.
 */

import { types } from 'node:util';

const BYTES = '$bytes';
const DATE = '$date';
/** Wraps an object of the user's own that looks like a marker. */
const ESCAPED = '$escaped';
const MARKERS = new Set([BYTES, DATE, ESCAPED]);

/** The value of a TEXT column that is never null. */
export function textOf(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError(`Expected text from the workflow database, not ${typeof value}`);
  return value;
}

type Json = string | number | boolean | null | undefined | Json[] | { [key: string]: Json };

/** Stands for payload bytes that were not read. Encodes back to the marker it came from. */
export class PayloadRef {
  constructor(
    readonly part: number,
    readonly offset: number,
    readonly length: number
  ) {}
}

/** A stored value: its document, and its payload bytes by part. */
export interface Encoded {
  doc: string;
  data: Map<number, Uint8Array>;
}

/** The payload bytes of a stored value, by part. A part that is missing was not read, or was deleted. */
export type StoredData = ReadonlyMap<number, ArrayBuffer | Uint8Array>;

/** A copy of a slice, so a payload does not keep the bytes around it alive. */
const copy = (bytes: ArrayBuffer | Uint8Array, offset: number, length: number): Uint8Array =>
  ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.subarray(offset, offset + length))
    : new Uint8Array(bytes.slice(offset, offset + length));

const isMarker = (value: object): boolean => {
  const keys = Object.keys(value);
  return keys.length === 1 && MARKERS.has(keys[0]);
};

class Encoder {
  readonly #chunks = new Map<number, Uint8Array[]>();
  readonly #lengths = new Map<number, number>();

  /** The JSON form of `value`, its payload bytes collected in `part`. */
  json(value: unknown, part: number): Json {
    if (value === null || typeof value !== 'object') return value as Json;
    if (types.isUint8Array(value)) {
      const offset = this.#lengths.get(part) ?? 0;
      const chunks = this.#chunks.get(part);
      if (chunks) chunks.push(value);
      else this.#chunks.set(part, [value]);
      this.#lengths.set(part, offset + value.byteLength);
      return { [BYTES]: [part, offset, value.byteLength] };
    }
    if (value instanceof PayloadRef) return { [BYTES]: [value.part, value.offset, value.length] };
    if (types.isDate(value)) return { [DATE]: Number.isNaN(value.getTime()) ? null : value.toISOString() };
    if (Array.isArray(value)) return value.map((item) => this.json(item, part) ?? null);
    if ('toJSON' in value && typeof value.toJSON === 'function') return this.json(value.toJSON(), part);
    // `fromEntries` defines properties, so a `__proto__` key stays plain data.
    const object = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.json(item, part)]));
    return isMarker(value) ? { [ESCAPED]: object } : object;
  }

  data(): Map<number, Uint8Array> {
    return new Map([...this.#chunks].map(([part, chunks]) => [part, concat(chunks)]));
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/**
 * Encodes an entity or event.
 *
 * @param value - The object to store
 * @param partOf - The part a top-level property's payloads go to. All in part 0 by default.
 */
export function encode(value: object, partOf: (property: string) => number = () => 0): Encoded {
  const encoder = new Encoder();
  const doc = Object.fromEntries(
    Object.entries(value).map(([property, item]) => [property, encoder.json(item, partOf(property))])
  );
  return { doc: JSON.stringify(doc), data: encoder.data() };
}

/**
 * Decodes what {@link encode} stored.
 *
 * @param doc - The document
 * @param data - The payload bytes that were read
 * @param missing - What a payload whose bytes are not in `data` decodes to: nothing
 *   (`omit`, the property is left out), or a {@link PayloadRef} that encodes back to the
 *   same marker (`ref`)
 */
export function decode<T>(doc: string, data: StoredData, missing: 'omit' | 'ref' = 'omit'): T {
  const revive = (value: Json): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(revive);
    if (isMarker(value)) {
      if (ESCAPED in value) return reviveProperties(value[ESCAPED] as { [key: string]: Json });
      if (DATE in value) return new Date((value[DATE] as string | null) ?? Number.NaN);
      const [part, offset, length] = value[BYTES] as [number, number, number];
      const bytes = data.get(part);
      if (bytes) return copy(bytes, offset, length);
      return missing === 'ref' ? new PayloadRef(part, offset, length) : undefined;
    }
    return reviveProperties(value);
  };
  const reviveProperties = (object: { [key: string]: Json }): object => {
    for (const key of Object.keys(object)) {
      const value = object[key];
      if (value === null || typeof value !== 'object') continue;
      const revived = revive(value);
      if (revived === undefined) delete object[key];
      else object[key] = revived as Json;
    }
    return object;
  };
  return reviveProperties(JSON.parse(doc) as { [key: string]: Json }) as T;
}

/** Puts the payloads in `data` in place of the {@link PayloadRef}s of a decoded entity. */
export function resolvePayloads<T extends object>(value: T, data: StoredData): T {
  const resolve = (item: unknown): unknown => {
    if (item instanceof PayloadRef) {
      const bytes = data.get(item.part);
      return bytes && copy(bytes, item.offset, item.length);
    }
    if (item === null || typeof item !== 'object' || types.isUint8Array(item) || types.isDate(item)) return item;
    if (Array.isArray(item)) return item.map(resolve);
    return Object.fromEntries(Object.entries(item).map(([key, property]) => [key, resolve(property)]));
  };
  return resolve(value) as T;
}
