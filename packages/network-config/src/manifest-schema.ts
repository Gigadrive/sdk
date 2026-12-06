import { Schema } from 'effect';

const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;
const URL_PATHNAME_FORBIDDEN_CHARACTER = /[\x00-\x1f\x7f?#\\]/;

const isUrlDotSegment = (segment: string): boolean => {
  const decodedDots = segment.replace(/%2e/gi, '.');
  return decodedDots === '.' || decodedDots === '..';
};

const isPortableRelativePath = (value: string, allowCurrentDirectory = false): boolean => {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return (
    (allowCurrentDirectory || (normalized !== '' && normalized !== '.')) &&
    !normalized.startsWith('/') &&
    !/^[A-Za-z]:/.test(normalized) &&
    !normalized.includes(':') &&
    !normalized.split('/').includes('..')
  );
};

export const PortableRelativePathSchema = Schema.String.pipe(
  Schema.check(Schema.makeFilter((value) => isPortableRelativePath(value)))
);

export const RepositoryRelativePathSchema = Schema.String.pipe(
  Schema.check(Schema.makeFilter((value) => isPortableRelativePath(value, true)))
);

export const UrlPathnameSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (value) =>
        value.startsWith('/') &&
        !URL_PATHNAME_FORBIDDEN_CHARACTER.test(value) &&
        !value.split('/').some(isUrlDotSegment)
    )
  )
);

export const HttpHeaderValueSchema = Schema.String.pipe(Schema.check(Schema.isPattern(HTTP_HEADER_VALUE)));
export const HttpHeadersSchema = Schema.Record(
  Schema.String,
  Schema.mutableKey(Schema.Union([HttpHeaderValueSchema, Schema.mutable(Schema.Array(HttpHeaderValueSchema))]))
).pipe(Schema.check(Schema.makeFilter((headers) => Object.keys(headers).every((name) => HTTP_HEADER_NAME.test(name)))));
export const HttpSingleValueHeadersSchema = Schema.Record(Schema.String, Schema.mutableKey(HttpHeaderValueSchema)).pipe(
  Schema.check(Schema.makeFilter((headers) => Object.keys(headers).every((name) => HTTP_HEADER_NAME.test(name))))
);

/**
 * Validate an unknown value with an Effect schema.
 *
 * The schemas passed here are pure validators (no transformations), so the
 * input is returned as-is when it matches. Keys the schema does not declare are
 * kept, which lets manifests written by newer tooling pass through unchanged.
 *
 * @param schema - Schema used to validate the value.
 * @param value - Unknown input to validate.
 * @returns The value, or `undefined` when validation fails.
 * @example
 * decodeUnknown(Schema.String, 'value');
 */
export const decodeUnknown = <A>(schema: Schema.Schema<A>, value: unknown): A | undefined =>
  Schema.is(schema)(value) ? value : undefined;

/**
 * Parse a JSON string and validate it with an Effect schema.
 *
 * @param schema - Schema used to validate the parsed JSON value.
 * @param content - JSON string to parse and validate.
 * @returns The value, or `undefined` when parsing or validation fails.
 * @example
 * decodeJson(Schema.Struct({ version: Schema.Number }), '{"version":1}');
 */
export const decodeJson = <A>(schema: Schema.Schema<A>, content: string): A | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return undefined;
  }
  return decodeUnknown(schema, value);
};
