import type { FileSystem, Path } from 'effect';
import { Effect, Schema } from 'effect';
import type { NormalizedConfig } from '../normalized-config';
import type { Runtime } from '../runtime';

// ---------------------------------------------------------------------------
// Tagged Errors
// ---------------------------------------------------------------------------

export class ManifestNotFoundError extends Schema.TaggedError<ManifestNotFoundError>()('ManifestNotFoundError', {
  message: Schema.String,
  filePath: Schema.String,
}) {}

export class ManifestReadError extends Schema.TaggedError<ManifestReadError>()('ManifestReadError', {
  message: Schema.String,
  filePath: Schema.String,
}) {}

export class ManifestParseError extends Schema.TaggedError<ManifestParseError>()('ManifestParseError', {
  message: Schema.String,
  filePath: Schema.String,
}) {}

export class FrameworkNotDetectedError extends Schema.TaggedError<FrameworkNotDetectedError>()(
  'FrameworkNotDetectedError',
  {
    message: Schema.String,
    directory: Schema.String,
  }
) {}

// ---------------------------------------------------------------------------
// Core Types
// ---------------------------------------------------------------------------

export interface FrameworkDetectionItem {
  /**
   * Check manifest dependencies for this package (routed by framework language):
   * `package.json` for Node, `composer.json` for PHP, and `Gemfile.lock` (or
   * `Gemfile` without a lockfile) for Ruby.
   */
  matchPackage?: string;
  /** Check if this file exists (relative to project root) */
  path?: string;
  /** If path is set, also check file content matches this regex */
  matchContent?: string;
}

export type FrameworkLanguage = 'node' | 'php' | 'ruby';

export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun' | 'composer' | 'bundler';

export interface FrameworkDefinition {
  slug: string;
  name: string;
  language: FrameworkLanguage;
  /** ALL items must match for the framework to be detected */
  detectors: FrameworkDetectionItem[];
  /** Higher = higher priority (specific frameworks beat generic ones) */
  priority: number;
  /** Generates deployment defaults for this framework */
  getDefaultConfig: (packageManager: PackageManager) => FrameworkDefaultConfig;
  /** Refines defaults with project files after a framework match, e.g. framework CLI config. */
  refineDefaultConfig?: (
    defaults: FrameworkDefaultConfig,
    projectFolder: string
  ) => Effect.Effect<FrameworkDefaultConfig, never, FileSystem.FileSystem | Path.Path>;
}

export interface FrameworkDefaultConfig {
  runtime: Runtime;
  memory: number;
  maxDuration: number;
  streaming: boolean;
  /** Overrides the auto-generated install command (e.g. for custom composer flags) */
  installCommand?: string;
  /** Build commands (install command is auto-prepended by generateConfig) */
  commands: string[];
  entrypoint?: string;
  assetsDir?: string;
  assetsPrefixToStrip?: string;
  /** Explicit project-relative files to publish as static assets. */
  assetPaths?: string[];
  /** Public path overrides, keyed by the asset path after `assetsPrefixToStrip` (or `assetsDir/`) is removed. */
  assetOverrides?: Record<string, { path?: string; contentType?: string }>;
  /** Directory subtrees to publish under a URL prefix without per-file enumeration. */
  assetPrefixes?: Array<{
    source: string;
    destination: string;
    immutable?: boolean;
    populateCache?: boolean;
    contentType?: string;
  }>;
  /** Project-relative manifests containing logical static asset entries. */
  assetManifests?: Array<{ source: string }>;
  populateAssetCache?: boolean;
  routes: Array<{ source: string; destination: string }>;
  environmentVariables: Record<string, string>;
  symlinks?: Record<string, string>;
  excludeFiles?: string[];
  package?: {
    trace?: boolean;
    includeProjectFiles?: boolean;
    preserveSymlinks?: boolean;
    rootOverwrite?: string;
    filePathMap?: Record<string, string>;
    includeFiles?: string[];
    excludeFiles?: string[];
    /** Project-relative directories the function may write to at runtime. */
    writablePaths?: string[];
  };
  /** Advanced framework output that replaces the one-entrypoint defaults. */
  normalizedConfig?: Partial<NormalizedConfig>;
}

export interface DetectionResult {
  framework: FrameworkDefinition;
  packageManager: PackageManager;
  config: NormalizedConfig;
}
