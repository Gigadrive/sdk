import { Schema } from 'effect';
import type { NormalizedImagePolicy } from './image-policy';
import {
  decodeJson,
  HttpHeadersSchema,
  HttpSingleValueHeadersSchema,
  PortableRelativePathSchema,
  RepositoryRelativePathSchema,
  UrlPathnameSchema,
} from './manifest-schema';

/** JSON values accepted in the portable Next.js adapter manifest. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const StringArraySchema = Schema.mutable(Schema.Array(Schema.String));
const StringRecordSchema = Schema.Record(Schema.String, Schema.mutableKey(Schema.String));

const JsonValueSchema: Schema.Schema<JsonValue> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Number,
    Schema.String,
    Schema.mutable(Schema.Array(JsonValueSchema)),
    Schema.Record(Schema.String, Schema.mutableKey(JsonValueSchema)),
  ])
);

const ImageLocalPatternSchema = Schema.Struct({
  pathname: Schema.mutableKey(Schema.optional(Schema.String)),
  search: Schema.mutableKey(Schema.optional(Schema.String)),
});
const ImageRemotePatternSchema = Schema.Struct({
  protocol: Schema.mutableKey(Schema.optional(Schema.Literals(['http', 'https']))),
  hostname: Schema.mutableKey(Schema.String),
  port: Schema.mutableKey(Schema.optional(Schema.String)),
  pathname: Schema.mutableKey(Schema.optional(Schema.String)),
  search: Schema.mutableKey(Schema.optional(Schema.String)),
});
const ImageVariantSchema = Schema.Struct({
  width: Schema.mutableKey(Schema.optional(Schema.Number)),
  height: Schema.mutableKey(Schema.optional(Schema.Number)),
  quality: Schema.mutableKey(Schema.optional(Schema.Number)),
  format: Schema.mutableKey(Schema.optional(Schema.Literals(['image/avif', 'image/webp', 'image/jpeg', 'image/png']))),
  fit: Schema.mutableKey(Schema.optional(Schema.Literals(['contain', 'cover', 'fill', 'inside', 'outside']))),
});
const PositiveIntSchema = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));
const ImagePolicySchema: Schema.Schema<NormalizedImagePolicy> = Schema.Struct({
  localPatterns: Schema.mutableKey(Schema.mutable(Schema.Array(ImageLocalPatternSchema))),
  remotePatterns: Schema.mutableKey(Schema.mutable(Schema.Array(ImageRemotePatternSchema))),
  widths: Schema.mutableKey(Schema.mutable(Schema.Array(PositiveIntSchema))),
  heights: Schema.mutableKey(Schema.mutable(Schema.Array(PositiveIntSchema))),
  qualities: Schema.mutableKey(
    Schema.mutable(Schema.Array(Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 100 })))))
  ),
  formats: Schema.mutableKey(
    Schema.mutable(Schema.Array(Schema.Literals(['image/avif', 'image/webp', 'image/jpeg', 'image/png'])))
  ),
  minimumCacheTTL: Schema.mutableKey(Schema.Number),
  dangerouslyAllowSVG: Schema.mutableKey(Schema.Boolean),
  contentSecurityPolicy: Schema.mutableKey(Schema.String),
  contentDispositionType: Schema.mutableKey(Schema.Literals(['inline', 'attachment'])),
  maximumRedirects: Schema.mutableKey(Schema.Number),
  maximumResponseBody: Schema.mutableKey(Schema.Number),
  variants: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(ImageVariantSchema))),
});

const GigadriveNextPrerenderOutputFields = {
  id: Schema.mutableKey(Schema.String),
  type: Schema.mutableKey(Schema.Literal('PRERENDER')),
  pathname: Schema.mutableKey(UrlPathnameSchema),
  route: Schema.mutableKey(Schema.optional(UrlPathnameSchema)),
  parentOutputId: Schema.mutableKey(Schema.String),
  groupId: Schema.mutableKey(Schema.Number),
  /** Next's key for the page's runtime cache entry, when its build metadata records one. */
  cacheKey: Schema.mutableKey(Schema.optional(Schema.String)),
  pprChain: Schema.mutableKey(
    Schema.optional(
      Schema.Struct({
        headers: Schema.mutableKey(HttpSingleValueHeadersSchema),
      })
    )
  ),
  parentFallbackMode: Schema.mutableKey(Schema.optional(JsonValueSchema)),
  fallback: Schema.mutableKey(
    Schema.optional(
      Schema.Struct({
        filePath: Schema.mutableKey(Schema.optional(PortableRelativePathSchema)),
        initialStatus: Schema.mutableKey(
          Schema.optional(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 100, maximum: 599 }))))
        ),
        initialHeaders: Schema.mutableKey(Schema.optional(HttpHeadersSchema)),
        initialExpiration: Schema.mutableKey(Schema.optional(Schema.Number)),
        initialRevalidate: Schema.mutableKey(Schema.optional(Schema.Union([Schema.Number, Schema.Literal(false)]))),
        postponedState: Schema.mutableKey(Schema.optional(Schema.String)),
      })
    )
  ),
  config: Schema.mutableKey(
    Schema.Struct({
      allowQuery: Schema.mutableKey(Schema.optional(StringArraySchema)),
      allowHeader: Schema.mutableKey(Schema.optional(StringArraySchema)),
      bypassFor: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(JsonValueSchema)))),
      renderingMode: Schema.mutableKey(Schema.optional(Schema.String)),
      partialFallback: Schema.mutableKey(Schema.optional(Schema.Boolean)),
      bypassToken: Schema.mutableKey(Schema.optional(Schema.String)),
    })
  ),
} as const;

const GigadriveNextPrerenderClassificationSchema = Schema.Struct({
  routeType: Schema.mutableKey(Schema.Literals(['route', 'fallback', 'shell', 'page'])),
  response: Schema.mutableKey(Schema.Literals(['empty', 'initial', 'complete'])),
  compute: Schema.mutableKey(Schema.Literals(['blocking', 'dynamic', 'resuming', 'static'])),
  htmlSize: Schema.mutableKey(Schema.optional(Schema.Number)),
});

const GigadriveNextPrerenderWithoutClassificationSchema = Schema.Struct({
  routeType: Schema.mutableKey(Schema.optional(Schema.Never)),
  response: Schema.mutableKey(Schema.optional(Schema.Never)),
  compute: Schema.mutableKey(Schema.optional(Schema.Never)),
  htmlSize: Schema.mutableKey(Schema.optional(Schema.Never)),
});

/**
 * Portable Next.js prerender metadata.
 *
 * A fallback file is a mutable incremental-cache build seed, not a permanently
 * authoritative static asset. Consumers must evaluate bypass, preview,
 * revalidation, and PPR metadata before using it, and may only short-circuit
 * ordinary GET and HEAD requests.
 */
export const GigadriveNextPrerenderOutputSchema = Schema.Union([
  Schema.Struct({
    ...GigadriveNextPrerenderOutputFields,
    ...GigadriveNextPrerenderClassificationSchema.fields,
  }),
  Schema.Struct({
    ...GigadriveNextPrerenderOutputFields,
    ...GigadriveNextPrerenderWithoutClassificationSchema.fields,
  }),
]);
export type GigadriveNextPrerenderOutput = Schema.Schema.Type<typeof GigadriveNextPrerenderOutputSchema>;

/** A directory subtree published under one URL prefix. */
export const GigadriveNextStaticAssetPrefixSchema = Schema.Struct({
  sourceDir: Schema.mutableKey(PortableRelativePathSchema),
  urlPrefix: Schema.mutableKey(PortableRelativePathSchema),
  immutable: Schema.mutableKey(Schema.Boolean),
});
export type GigadriveNextStaticAssetPrefix = Schema.Schema.Type<typeof GigadriveNextStaticAssetPrefixSchema>;

/** Portable request condition used by a Next.js middleware/Proxy matcher. */
export const GigadriveNextRouteConditionSchema = Schema.Union([
  Schema.Struct({
    type: Schema.mutableKey(Schema.Literals(['header', 'cookie', 'query'])),
    key: Schema.mutableKey(Schema.String),
    value: Schema.mutableKey(Schema.optional(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.mutableKey(Schema.Literal('host')),
    value: Schema.mutableKey(Schema.String),
  }),
]);
export type GigadriveNextRouteCondition = Schema.Schema.Type<typeof GigadriveNextRouteConditionSchema>;

/** Validated public matcher metadata for a Next.js middleware or Proxy entrypoint. */
export const GigadriveNextMiddlewareMatcherSchema = Schema.Struct({
  source: Schema.mutableKey(Schema.String),
  sourceRegex: Schema.mutableKey(Schema.String),
  has: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(GigadriveNextRouteConditionSchema)))),
  missing: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(GigadriveNextRouteConditionSchema)))),
});
export type GigadriveNextMiddlewareMatcher = Schema.Schema.Type<typeof GigadriveNextMiddlewareMatcherSchema>;

/**
 * Portable middleware/Proxy discovery result.
 *
 * The object is emitted for every new standalone build. Its optional position
 * in the containing manifest preserves parsing of manifests written by older
 * SDK releases, where absence means that middleware presence is unknown.
 */
export const GigadriveNextMiddlewareDescriptorSchema = Schema.Union([
  Schema.Struct({
    present: Schema.mutableKey(Schema.Literal(true)),
    matchers: Schema.mutableKey(Schema.mutable(Schema.Array(GigadriveNextMiddlewareMatcherSchema))),
  }),
  Schema.Struct({
    present: Schema.mutableKey(Schema.Literal(false)),
    matchers: Schema.mutableKey(Schema.mutable(Schema.Tuple([]))),
  }),
]);
export type GigadriveNextMiddlewareDescriptor = Schema.Schema.Type<typeof GigadriveNextMiddlewareDescriptorSchema>;

/** Segment config one route declares (`export const maxDuration`, `export const preferredRegion`). */
export const GigadriveNextRouteConfigSchema = Schema.Struct({
  maxDuration: Schema.mutableKey(Schema.optional(Schema.Number)),
  preferredRegion: Schema.mutableKey(Schema.optional(Schema.Union([Schema.String, StringArraySchema]))),
});
export type GigadriveNextRouteConfig = Schema.Schema.Type<typeof GigadriveNextRouteConfigSchema>;

/** Aggregated runtime configuration for the standalone server. */
export const GigadriveNextServerDescriptorSchema = Schema.Struct({
  /** The longest `maxDuration` of any route, which the one server must honor. */
  maxDuration: Schema.mutableKey(Schema.optional(Schema.Number)),
  preferredRegion: Schema.mutableKey(Schema.optional(Schema.Union([Schema.String, StringArraySchema]))),
  env: Schema.mutableKey(Schema.optional(StringRecordSchema)),
  /**
   * Every route's own segment config, keyed by the pathname of its build
   * output (pages, API routes, app pages and route handlers, including their
   * `.rsc` and `/_next/data` variants). A route that declares nothing maps to
   * an empty object, so a consumer can tell it apart from an unknown path and
   * give it the platform default instead of another route's limit. Middleware
   * runs before every route and is left out. Absent on manifests written by
   * older SDK releases.
   */
  routes: Schema.mutableKey(
    Schema.optional(Schema.Record(Schema.String, Schema.mutableKey(GigadriveNextRouteConfigSchema)))
  ),
});
export type GigadriveNextServerDescriptor = Schema.Schema.Type<typeof GigadriveNextServerDescriptorSchema>;

const PrerenderArraySchema = Schema.mutable(Schema.Array(GigadriveNextPrerenderOutputSchema));
const StaticAssetArraySchema = Schema.mutable(Schema.Array(GigadriveNextStaticAssetPrefixSchema));
const JsonValueArraySchema = Schema.mutable(Schema.Array(JsonValueSchema));

/** Methods for which a validated prerender seed may participate in response lookup. */
export const GigadriveNextPrerenderSeedMethodsSchema = Schema.mutable(
  Schema.Tuple([Schema.Literal('GET'), Schema.Literal('HEAD')])
);
export type GigadriveNextPrerenderSeedMethods = Schema.Schema.Type<typeof GigadriveNextPrerenderSeedMethodsSchema>;

export const GigadriveNextBuildManifestV1Schema = Schema.Struct({
  version: Schema.mutableKey(Schema.Literal(1)),
  output: Schema.mutableKey(Schema.Literals(['standalone', 'export'])),
  distDir: Schema.mutableKey(PortableRelativePathSchema),
  /**
   * Where a static export was written, relative to the project: `out`, or a
   * custom `distDir`, which Next writes the export to before it builds into
   * `.next` (`hasCustomExportOutput`). Absent on older manifests, which mean `out`.
   */
  outDir: Schema.mutableKey(Schema.optional(PortableRelativePathSchema)),
  repoRootToProject: Schema.mutableKey(RepositoryRelativePathSchema),
  nextVersion: Schema.mutableKey(Schema.String),
  buildId: Schema.mutableKey(Schema.String),
});
export type GigadriveNextBuildManifestV1 = Schema.Schema.Type<typeof GigadriveNextBuildManifestV1Schema>;

/** Minimal plan for static-export builds. */
export const GigadriveNextBuildManifestV2ExportSchema = Schema.Struct({
  version: Schema.mutableKey(Schema.Literal(2)),
  mode: Schema.mutableKey(Schema.Literal('export')),
  distDir: Schema.mutableKey(PortableRelativePathSchema),
  /**
   * Where a static export was written, relative to the project: `out`, or a
   * custom `distDir`, which Next writes the export to before it builds into
   * `.next` (`hasCustomExportOutput`). Absent on older manifests, which mean `out`.
   */
  outDir: Schema.mutableKey(Schema.optional(PortableRelativePathSchema)),
  repoRootToProject: Schema.mutableKey(RepositoryRelativePathSchema),
  nextVersion: Schema.mutableKey(Schema.String),
  buildId: Schema.mutableKey(Schema.String),
});
export type GigadriveNextBuildManifestV2Export = Schema.Schema.Type<typeof GigadriveNextBuildManifestV2ExportSchema>;

/** Portable runtime plan for a standalone Next.js server. */
export const GigadriveNextBuildManifestV2StandaloneSchema = Schema.Struct({
  version: Schema.mutableKey(Schema.Literal(2)),
  mode: Schema.mutableKey(Schema.Literal('standalone-v2')),
  distDir: Schema.mutableKey(PortableRelativePathSchema),
  repoRootToProject: Schema.mutableKey(RepositoryRelativePathSchema),
  nextVersion: Schema.mutableKey(Schema.String),
  buildId: Schema.mutableKey(Schema.String),
  server: Schema.mutableKey(GigadriveNextServerDescriptorSchema),
  config: Schema.mutableKey(
    Schema.Struct({
      basePath: Schema.mutableKey(Schema.String),
      trailingSlash: Schema.mutableKey(Schema.Boolean),
      cacheComponents: Schema.mutableKey(Schema.Boolean),
      i18n: Schema.mutableKey(Schema.optional(JsonValueSchema)),
      images: Schema.mutableKey(Schema.optional(ImagePolicySchema)),
    })
  ),
  routing: Schema.mutableKey(
    Schema.Struct({
      beforeMiddleware: Schema.mutableKey(JsonValueArraySchema),
      beforeFiles: Schema.mutableKey(JsonValueArraySchema),
      afterFiles: Schema.mutableKey(JsonValueArraySchema),
      dynamicRoutes: Schema.mutableKey(JsonValueArraySchema),
      onMatch: Schema.mutableKey(JsonValueArraySchema),
      fallback: Schema.mutableKey(JsonValueArraySchema),
      shouldNormalizeNextData: Schema.mutableKey(Schema.Boolean),
      rsc: Schema.mutableKey(JsonValueSchema),
    })
  ),
  outputs: Schema.mutableKey(
    Schema.Struct({
      prerenders: Schema.mutableKey(PrerenderArraySchema),
      prerenderManifest: Schema.mutableKey(Schema.optional(PortableRelativePathSchema)),
      assetManifest: Schema.mutableKey(Schema.optional(PortableRelativePathSchema)),
      entryPagePaths: Schema.mutableKey(Schema.optional(Schema.mutable(Schema.Array(UrlPathnameSchema)))),
      staticAssets: Schema.mutableKey(StaticAssetArraySchema),
      middleware: Schema.mutableKey(Schema.optional(GigadriveNextMiddlewareDescriptorSchema)),
    })
  ),
});
export type GigadriveNextBuildManifestV2Standalone = Schema.Schema.Type<
  typeof GigadriveNextBuildManifestV2StandaloneSchema
>;

export const GigadriveNextBuildManifestSchema = Schema.Union([
  GigadriveNextBuildManifestV1Schema,
  GigadriveNextBuildManifestV2ExportSchema,
  GigadriveNextBuildManifestV2StandaloneSchema,
]);
export type GigadriveNextBuildManifestV2 = GigadriveNextBuildManifestV2Standalone | GigadriveNextBuildManifestV2Export;
export type GigadriveNextBuildManifest = Schema.Schema.Type<typeof GigadriveNextBuildManifestSchema>;

/**
 * Portable sidecar containing high-cardinality Next.js prerender build seeds.
 *
 * `seedMethods` is optional only for parsing sidecars emitted by older SDK
 * releases. New adapters always emit the explicit GET/HEAD method scope.
 */
export const GigadriveNextPrerenderManifestV1Schema = Schema.Struct({
  version: Schema.mutableKey(Schema.Literal(1)),
  seedMethods: Schema.mutableKey(Schema.optional(GigadriveNextPrerenderSeedMethodsSchema)),
  prerenders: Schema.mutableKey(PrerenderArraySchema),
});
export type GigadriveNextPrerenderManifestV1 = Schema.Schema.Type<typeof GigadriveNextPrerenderManifestV1Schema>;

/** Parses and structurally validates adapter metadata before deployment code consumes it. */
export const parseGigadriveNextBuildManifest = (content: string): GigadriveNextBuildManifest | undefined =>
  decodeJson(GigadriveNextBuildManifestSchema, content);

/** Parses and validates a portable Next.js prerender sidecar. */
export const parseGigadriveNextPrerenderManifest = (content: string): GigadriveNextPrerenderManifestV1 | undefined =>
  decodeJson(GigadriveNextPrerenderManifestV1Schema, content);
