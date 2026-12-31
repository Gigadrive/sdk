import type { FlagUnitKind } from './wire';

/** What a bucket decides. Each purpose draws its own bucket, so enrollment says nothing about the variant. */
export type FlagBucketPurpose = 'enrollment' | 'variant';

/** Everything a bucket depends on. Revision and time are left out on purpose. */
export interface FlagBucketInput {
  readonly scope: string;
  readonly flagId: string;
  readonly allocationId: string;
  readonly unitKind: FlagUnitKind;
  readonly unitId: string;
  readonly purpose: FlagBucketPurpose;
}

/**
 * The hashed message: scope, flag ID, allocation ID, unit kind, unit ID and purpose, in this order.
 * Each field is its UTF-8 byte length as an unsigned 32-bit big-endian integer, followed by those bytes.
 */
const encodeBucketInput = (input: FlagBucketInput): Uint8Array<ArrayBuffer> => {
  const encoder = new TextEncoder();
  const fields = [input.scope, input.flagId, input.allocationId, input.unitKind, input.unitId, input.purpose].map(
    (field) => encoder.encode(field)
  );
  const message = new Uint8Array(fields.reduce((length, field) => length + 4 + field.length, 0));
  const view = new DataView(message.buffer);
  let offset = 0;
  for (const field of fields) {
    view.setUint32(offset, field.length);
    message.set(field, offset + 4);
    offset += 4 + field.length;
  }
  return message;
};

/** @internal */
export const sha256 = async (message: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> => {
  // Read by property: Node.js 18 has no global `crypto`, and browsers hide `subtle` on insecure origins.
  const web = (globalThis as { crypto?: { subtle?: typeof crypto.subtle } }).crypto?.subtle;
  if (web) return web.digest('SHA-256', message);
  if (typeof process === 'undefined' || !process.versions?.node) throw new Error('Web Crypto is not available');
  try {
    // Inside `try`, so that a bundler for the web does not fail on a module it cannot find.
    const { webcrypto } = await import(/* webpackIgnore: true */ 'node:crypto');
    return await webcrypto.subtle.digest('SHA-256', message);
  } catch {
    throw new Error('node:crypto is not available');
  }
};

type NodeCrypto = Pick<typeof import('node:crypto'), 'createHash'>;
/**
 * The hash of a short message in Node.js, which is there at once. Web Crypto sends every message to another thread, and
 * that takes many times as long as the hash itself. Other runtimes do not have it, and bundlers see no import.
 */
const nodeSha256 = (message: Uint8Array): Uint8Array | undefined => {
  try {
    const { process } = globalThis as { process?: { getBuiltinModule?: (id: string) => NodeCrypto | undefined } };
    return process?.getBuiltinModule?.('node:crypto')?.createHash('sha256').update(message).digest();
  } catch {
    return undefined;
  }
};

/**
 * The stable bucket of a unit, from 0 to 9999. A unit is in a percentage when its bucket is below the
 * percentage in basis points, so raising the percentage only ever adds units.
 *
 * The input is not checked. IDs have to be valid by the rules of the wire format: a lone surrogate has no
 * UTF-8 form, and would hash like the replacement character.
 *
 * @param input - The identities the bucket is bound to.
 */
export const flagBucket = async (input: FlagBucketInput): Promise<number> => {
  const message = encodeBucketInput(input);
  const digest = nodeSha256(message) ?? new Uint8Array(await sha256(message));
  const first = new DataView(digest.buffer, digest.byteOffset).getUint32(0);
  // Below 2^46, so the product is exact in a double.
  return Math.floor((first * 10_000) / 2 ** 32);
};
