import { Schema } from 'effect';
import { decodeJson, HttpHeadersSchema, PortableRelativePathSchema, UrlPathnameSchema } from './manifest-schema';

export const StaticAssetHeadersSchema = HttpHeadersSchema;
export type StaticAssetHeaders = Schema.Schema.Type<typeof StaticAssetHeadersSchema>;

/** One logical static asset whose source is relative to the project root. */
export const StaticAssetManifestEntrySchema = Schema.Struct({
  source: Schema.mutableKey(PortableRelativePathSchema),
  path: Schema.mutableKey(UrlPathnameSchema),
  status: Schema.mutableKey(
    Schema.optional(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 100, maximum: 599 }))))
  ),
  headers: Schema.mutableKey(Schema.optional(StaticAssetHeadersSchema)),
  immutable: Schema.mutableKey(Schema.optional(Schema.Boolean)),
});
export type StaticAssetManifestEntry = Schema.Schema.Type<typeof StaticAssetManifestEntrySchema>;

/** Portable manifest for declaring many logical assets without expanding deployment configuration. */
export const StaticAssetManifestV1Schema = Schema.Struct({
  version: Schema.mutableKey(Schema.Literal(1)),
  assets: Schema.mutableKey(Schema.mutable(Schema.Array(StaticAssetManifestEntrySchema))),
}).pipe(
  Schema.check(Schema.makeFilter(({ assets }) => new Set(assets.map(({ path }) => path)).size === assets.length))
);
export type StaticAssetManifestV1 = Schema.Schema.Type<typeof StaticAssetManifestV1Schema>;
export type StaticAssetManifest = StaticAssetManifestV1;

/**
 * Parses and validates a portable static asset manifest.
 *
 * @param content JSON manifest content.
 * @returns The validated manifest, or `undefined` when malformed.
 */
export const parseStaticAssetManifest = (content: string): StaticAssetManifest | undefined =>
  decodeJson(StaticAssetManifestV1Schema, content);
