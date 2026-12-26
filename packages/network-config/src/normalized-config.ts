import type { NormalizedImagePolicy } from './image-policy';
import type { GigadriveNextBuildManifestV2Standalone } from './nextjs-manifest';
import { type Region } from './regions';
import { type Runtime } from './runtime';

export type {
  NormalizedImageFit,
  NormalizedImageFormat,
  NormalizedImageLocalPattern,
  NormalizedImagePolicy,
  NormalizedImageRemotePattern,
  NormalizedImageVariant,
} from './image-policy';

/**
 * A map of file paths to their corresponding paths in the deployment.
 *
 * Left side should be an absolute path on the file system.
 * Right side should be a relative path in the deployment package.
 */
export type FilePathMap = Record<string, string>;

/**
 * The object structure that all config versions will be parsed into.
 * This is done to provide a consistent interface for the rest of the codebase and easily provision the necessary resources, regardless of the config version.
 */
export interface NormalizedConfig {
  /**
   * The regions to deploy the project to.
   */
  regions: Region[];

  assets?: {
    /**
     * The relative file paths of the static assets to be deployed to the edge.
     */
    paths?: string[];

    /**
     * The prefix to strip from the asset path when serving.
     */
    prefixToStrip?: string;

    /**
     * Overrides for specific assets. Can be used to change the path or Content-Type of an asset.
     */
    overrides?: Record<
      string,
      {
        path?: string;
        contentType?: string;
      }
    >;

    /**
     * Directory subtrees published under a single URL prefix, registered as one
     * descriptor each instead of enumerating every file. Used to collapse
     * high-cardinality immutable trees such as `.next/static` into a single
     * edge-served prefix (one object-storage sync + one route, not one per file).
     */
    prefixes?: Array<{
      /** Project-relative source directory root (e.g. `.next/static`). */
      source: string;
      /** Public URL prefix to serve the subtree under (e.g. `_next/static`). */
      destination: string;
      /** Serve with immutable cache-control (content-hashed assets). */
      immutable?: boolean;
      /** Populate the edge cache for this subtree at deployment time. */
      populateCache?: boolean;
      /** Optional Content-Type override applied to the whole subtree. */
      contentType?: string;
    }>;

    /**
     * Project-relative manifests containing logical static asset entries. A
     * manifest keeps high-cardinality path mappings out of this configuration.
     */
    manifests?: Array<{
      /** Project-relative path to a {@link StaticAssetManifest}. */
      source: string;
    }>;

    /**
     * Whether routes for the assets should be generated during deployment.
     */
    dynamicRoutes?: boolean;

    /**
     * If true, the assets will be cached at the edge during deployment.
     */
    populateCache?: boolean;
  };

  /** Framework-specific runtime metadata understood by the Network gateway. */
  framework?: NormalizedFramework;

  /** Provider-neutral managed image optimization policy. */
  images?: NormalizedImagePolicy;

  /** Content-addressable files mounted into more than one function package. */
  sharedArtifacts?: NormalizedSharedArtifact[];

  /**
   * Additional environment variables to set during runtime and build.
   */
  environmentVariables: Record<string, string>;

  /**
   * The bash commands that will be run to build the project.
   */
  commands: string[];

  entrypoints: Array<NormalizedConfigEntrypoint>;

  routes: Array<NormalizedConfigRoute>;

  /** Managed infrastructure declarations supplied through `gigadrive.yaml`. */
  services?: NormalizedConfigService[];

  /**
   * Cron jobs that call a path of the deployment on a schedule, in the shape
   * Vercel uses in `vercel.json`. Each one sends a `GET` request to `path` on
   * the function that serves the deployment's catch-all route (`/*`), such as
   * a Next.js server. Read from the top-level `crons` list of the config file,
   * or from `vercel.json` in a Next.js project; the config file wins when it
   * declares the list, even an empty one.
   */
  crons?: NormalizedConfigCron[];

  /**
   * Container images that run inside the microVM of every function instance of
   * the deployment, next to the function. Each one is reachable from the
   * function, and from every other sidecar, at `<name>:<port>`.
   *
   * Sidecar state belongs to one instance: it is lost when the instance is
   * retired, and two replicas of a function never share a sidecar.
   */
  sidecars?: NormalizedSidecar[];

  /**
   * Settings related to the archive the user uploads to the build workers.
   */
  userArchive?: {
    /**
     * Overwrite the root of the user-uploaded package. This is mostly used for monorepos to make sure all relevant files are included.
     */
    rootOverwrite?: string;

    /**
     * Use a whitelist to only include relevant files in monorepos. May be a glob pattern.
     * @see getFilesForPattern
     */
    fileWhitelist?: string[];
  };

  /**
   * Glob or regex patterns for files to exclude from the deployment archive.
   * Sourced from framework auto-detection (e.g. `tests/`, `node_modules/`) or
   * user config. Patterns are matched via minimatch and RegExp against relative
   * paths in the project directory.
   */
  excludeFiles?: string[];

  /**
   * Warning codes to be printed to the output during deployment.
   */
  warnings: string[];

  /**
   * Error codes to be printed to the output during deployment.
   */
  errors: string[];
}

/** One cron job: a path of the deployment called on a schedule. */
export interface NormalizedConfigCron {
  /** Path requested on the deployment's host, starting with `/`. May carry a query string. */
  path: string;
  /** Five-field cron expression, evaluated in UTC. */
  schedule: string;
}

export interface NormalizedConfigService {
  type: NormalizedConfigServiceType;
}

/**
 * Service kinds supported by the normalized deployment configuration.
 *
 * `redis` and `postgres` are kept for type compatibility only: config files
 * that declare them fail validation, so the parser never emits them.
 */
export type NormalizedConfigServiceType = 'redis' | 'postgres' | 'storage' | 'queues' | 'workflows' | 'database';

/** Fully normalized managed-service declaration consumed by provisioning. */
export type NormalizedConfigServiceDefinition =
  | NormalizedConfigServiceRedis
  | NormalizedConfigServicePostgres
  | NormalizedConfigServiceStorage
  | NormalizedConfigServiceQueues
  | NormalizedConfigServiceWorkflows
  | NormalizedConfigServiceDatabase;

/** Name a database gets when its declaration leaves `name` out. */
export const DEFAULT_DATABASE_NAME = 'main';

/**
 * Pattern every database name must match: a lowercase letter, then up to 62
 * lowercase letters, digits or hyphens.
 */
export const DATABASE_NAME_PATTERN = '^[a-z][a-z0-9-]{0,62}$';

/**
 * One SQLite database of the deployment environment. Each environment has its
 * own database for every declared name.
 *
 * The deployment receives its connection details as
 * `GIGADRIVE_DATABASE_<NAME>_URL` and `GIGADRIVE_DATABASE_<NAME>_TOKEN`, where
 * `<NAME>` is the name upper-cased with `-` replaced by `_`.
 */
export interface NormalizedConfigServiceDatabase extends NormalizedConfigService {
  type: 'database';
  /** Name unique within the config, matching {@link DATABASE_NAME_PATTERN}. Defaults to `main`. */
  name: string;
  /** Database engine. `sqlite` is the only engine available. */
  engine: 'sqlite';
}

export type UpstashAWSRegion =
  | 'us-east-1'
  | 'us-east-2'
  | 'us-west-1'
  | 'us-west-2'
  | 'eu-central-1'
  | 'eu-west-1'
  | 'eu-west-2'
  | 'sa-east-1'
  | 'ap-south-1'
  | 'ap-northeast-1'
  | 'ap-southeast-1'
  | 'ap-southeast-2';

/** @deprecated Redis is not available yet; a config file that declares it fails validation. */
export interface NormalizedConfigServiceRedis extends NormalizedConfigService {
  type: 'redis';
  envBindings?: Record<'url' | 'host' | 'port' | 'password' | 'db' | 'ssl', string>;
  primaryRegion?: UpstashAWSRegion | 'us-central1';
  readRegions?: UpstashAWSRegion[];
  eviction?: boolean;
}

export type NeonAWSRegion =
  | 'us-east-1'
  | 'us-east-2'
  | 'us-west-2'
  | 'ap-southeast-1'
  | 'ap-southeast-2'
  | 'eu-central-1'
  | 'eu-west-2'
  | 'sa-east-1';

/** @deprecated Postgres is not available yet; a config file that declares it fails validation. */
export interface NormalizedConfigServicePostgres extends NormalizedConfigService {
  type: 'postgres';
  envBindings?: Record<'url' | 'host' | 'port' | 'user' | 'password' | 'database', string>;
  postgresVersion?: '17' | '16' | '15' | '14';
  region?: NeonAWSRegion;
}

/** Declarative File Storage service provisioned in the deployment environment. */
export interface NormalizedConfigServiceStorage extends NormalizedConfigService {
  type: 'storage';
  /**
   * Buckets sorted by name for deterministic deployment plans.
   *
   * Names are preserved exactly after schema validation. The deployment
   * environment is authoritative, and global CDN/S3 slugs are generated by
   * the File Storage API rather than stored in configuration.
   */
  buckets: NormalizedConfigStorageBucket[];
}

/** Desired state for one environment-scoped File Storage bucket. */
export interface NormalizedConfigStorageBucket {
  /** Immutable environment-scoped API and IaC identifier. */
  name: string;
  /** Access policy to apply when the bucket is first provisioned. */
  visibility: 'public' | 'private';
}

/**
 * Declarative queues provisioned in the deployment environment.
 *
 * Durations are resolved to seconds and schedule bodies to strings, so the
 * platform receives one canonical shape. Settings the config omits stay
 * absent and keep the platform's defaults.
 */
export interface NormalizedConfigServiceQueues extends NormalizedConfigService {
  type: 'queues';
  /** Queues sorted by name for deterministic deployment plans. */
  queues: NormalizedConfigQueue[];
}

/** Desired state for one environment-scoped queue. */
export interface NormalizedConfigQueue {
  name: string;
  /** Push consumer path; absent or `null` declares a pull queue. */
  consumer?: string | null;
  visibilityTimeoutSeconds?: number;
  retentionSeconds?: number;
  maxAttempts?: number;
  retryBackoffMinSeconds?: number;
  retryBackoffMaxSeconds?: number;
  deduplicationWindowSeconds?: number;
  concurrency?: number | null;
  rateLimit?: { count: number; periodSeconds: number } | null;
  deadLetter?: boolean;
  /** Schedules sorted by name. */
  schedules?: NormalizedConfigQueueSchedule[];
}

/** One cron schedule that sends into a declared queue. */
export interface NormalizedConfigQueueSchedule {
  name: string;
  cron: string;
  timezone?: string;
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

/** Path workflows are served at when the config names none. */
export const DEFAULT_WORKFLOWS_PATH = '/api/workflows';

/**
 * The route that serves the deployment's background workflows. The platform asks
 * it which workflows exist when the deployment goes live, and sends their runs there.
 */
export interface NormalizedConfigServiceWorkflows extends NormalizedConfigService {
  type: 'workflows';
  /** Deployment-relative path. Defaults to {@link DEFAULT_WORKFLOWS_PATH}. */
  path: string;
}

/** Default maximum lifetime of one function invocation, in seconds. */
export const DEFAULT_FUNCTION_DURATION_SECONDS = 30;

/** Maximum configurable lifetime of one function invocation, in seconds (eight hours). */
export const MAX_FUNCTION_DURATION_SECONDS = 28_800;

/** Highest configurable number of HTTP requests in flight on one copy of a function. The lowest is 1. */
export const MAX_FUNCTION_HTTP_CONCURRENCY = 32;

/** Longest configurable wait of an HTTP request for a free slot on a copy of a function, in seconds. The shortest is 1. */
export const MAX_FUNCTION_HTTP_WAIT_SECONDS = 30;

/**
 * Runtime tag of an entrypoint that runs a container image instead of a
 * managed language runtime. Such an entrypoint always carries a
 * {@link NormalizedConfigEntrypoint.container} spec.
 */
export const CONTAINER_RUNTIME = 'docker';

/** Runtime tag of a container entrypoint. */
export type ContainerRuntime = typeof CONTAINER_RUNTIME;

/**
 * Prefix of the synthetic `path` a container entrypoint carries. Routes target a
 * container function with `destination: container:<name>`.
 */
export const CONTAINER_ENTRYPOINT_PREFIX = 'container:';

/** Default memory of a container function, in MB. */
export const DEFAULT_CONTAINER_MEMORY_MB = 512;

/** Default memory of a sidecar, in MB. It is added to the memory of every function it runs next to. */
export const DEFAULT_SIDECAR_MEMORY_MB = 256;

/** Most sidecars one deployment may declare. */
export const MAX_SIDECARS = 4;

/** Where the root filesystem of a container comes from. */
export type NormalizedContainerImageSource =
  | {
      type: 'registry';
      /** Image reference as written, e.g. `redis:7-alpine` or `ghcr.io/acme/api@sha256:...`. */
      reference: string;
    }
  | {
      type: 'dockerfile';
      /** Project-relative build context directory, `.` for the project root. */
      context: string;
      /** Dockerfile path relative to {@link context}. */
      dockerfile: string;
      /** Build stage to stop at, for multi-stage Dockerfiles. */
      target?: string;
      /** `--build-arg` values. */
      buildArgs?: Record<string, string>;
    };

/**
 * A container image plus the settings that override its image config. The
 * overrides are baked into the signed launch metadata at build time.
 */
export interface NormalizedContainerSpec {
  /** Name from the `containers` map. Also the hostname a sidecar answers to. */
  name: string;
  source: NormalizedContainerImageSource;
  /** TCP port the process listens on. Defaults to the image's first exposed port, then 8080. */
  port?: number;
  /** Replaces the image `ENTRYPOINT`. */
  entrypoint?: string[];
  /** Replaces the image `CMD`. */
  command?: string[];
  /** Replaces the image `WORKDIR`. */
  workingDirectory?: string;
  /** Replaces the image `USER`: a name, a uid, `name:group` or `uid:gid`. */
  user?: string;
  /** Merged over the image `ENV`. */
  environmentVariables?: Record<string, string>;
}

/** A container that runs next to every function instance of the deployment. */
export interface NormalizedSidecar extends NormalizedContainerSpec {
  /** Memory reserved for the sidecar, in MB. Added to each function's memory. */
  memory: number;
}

export interface NormalizedConfigEntrypoint {
  displayName?: string;
  /**
   * Project-relative file of the function, or `container:<name>` for a
   * container function.
   */
  path: string;
  runtime: Runtime | ContainerRuntime;
  /** Image to run, present exactly when {@link runtime} is `docker`. */
  container?: NormalizedContainerSpec;
  memory: number;
  /**
   * Maximum lifetime of one HTTP request, response stream, or WebSocket connection, in seconds.
   *
   * The limit applies to an invocation, not to the reusable compute environment that happens to
   * serve it. The platform may suspend or reuse that environment after all invocations finish.
   */
  maxDuration: number;
  /**
   * Most HTTP requests in flight on one copy of the function, from 1 to
   * {@link MAX_FUNCTION_HTTP_CONCURRENCY}. WebSocket connections do not count.
   * Absent when the config sets no limit, so the platform default applies.
   */
  httpMaxConcurrency?: number;
  /**
   * How long an HTTP request may wait for a free slot before it is refused, in
   * whole seconds from 1 to {@link MAX_FUNCTION_HTTP_WAIT_SECONDS}. Absent when
   * the config sets no wait, so the platform default applies.
   */
  httpMaxWaitSeconds?: number;
  schedule?: string;
  symlinks?: Record<string, string>;
  environmentVariables?: Record<string, string>;
  streaming?: boolean;
  package?: {
    /** Disable dependency tracing when the framework output is already self-contained. */
    trace?: boolean;
    /** Include the package root in addition to explicitly mapped files. Defaults to true. */
    includeProjectFiles?: boolean;
    /** Preserve mapped symbolic links instead of recursively copying their targets. */
    preserveSymlinks?: boolean;
    rootOverwrite?: string;
    filePathMap?: FilePathMap;
    includeFiles?: string[];
    excludeFiles?: string[];
    /** Shared deployment artifacts that must be mounted before this overlay. */
    sharedArtifactIds?: string[];
    /**
     * Project-relative directories the function writes to at runtime, such as
     * a framework's cache, session and log directories. The package creates
     * each one and makes it writable by the runtime user; what a copy of the
     * function writes there is private to that copy and lost when it stops.
     */
    writablePaths?: string[];
  };
}

export type NormalizedFramework = NormalizedNextjsFramework;

/**
 * Framework runtime metadata the Network gateway consumes. Mirrors the single
 * standalone-server manifest (minus the wire `version`) plus the persisted
 * discriminators. The whole deployment runs as one standalone server, so this
 * carries prerender/routing/image metadata but no per-route entrypoints.
 */
export type NormalizedNextjsFramework = Omit<GigadriveNextBuildManifestV2Standalone, 'version' | 'outputs'> & {
  outputs: Omit<GigadriveNextBuildManifestV2Standalone['outputs'], 'entryPagePaths'>;
  type: 'nextjs';
  schemaVersion: 2;
  /**
   * Bounded sample of prerendered page paths, used to warm the CDN. Replaces
   * carrying the deployment's full prerender table, which grew to tens of
   * thousands of entries on large content sites.
   */
  entryPagePaths?: string[];
};

export interface NormalizedSharedArtifact {
  id: string;
  filePathMap: FilePathMap;
}

export interface NormalizedConfigRoute {
  path: string;
  destination: string;
  handler: NormalizedConfigRouteHandler | undefined;
  methods: NormalizedConfigRouteMethod[];
  headers: Record<string, string>;
  positiveRequirements?: NormalizedConfigRouteMatchRequirements;
  negativeRequirements?: NormalizedConfigRouteMatchRequirements;
  status?: number;
}

export type NormalizedConfigRouteHandler =
  'SERVERLESS_FUNCTION' | 'SERVERLESS_FUNCTION_STREAMING' | 'HTTP_REDIRECT' | 'HTTP_PROXY' | 'ASSET';

export type NormalizedConfigRouteMethod = 'ANY' | 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export type NormalizedConfigRouteMatchRequirements =
  | []
  | [
      | {
          /**
           * The type of request element to check
           */
          type: 'host';
          /**
           * A regular expression used to match the value. Named groups can be used in the destination
           */
          value: string;
        }
      | {
          /**
           * The type of request element to check
           */
          type: 'header' | 'cookie' | 'query';
          /**
           * The name of the element contained in the particular type
           */
          key: string;
          /**
           * A regular expression used to match the value. Named groups can be used in the destination
           */
          value?: string;
        },
    ];
