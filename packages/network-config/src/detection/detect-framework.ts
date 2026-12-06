import { Cache, Effect, FileSystem, Path } from 'effect';
import { detectPackageManager } from './detect-package-manager';
import { FRAMEWORK_DEFINITIONS } from './frameworks';
import { generateConfig } from './generate-config';
import { readDependencies } from './read-dependencies';
import type {
  FrameworkDefinition,
  FrameworkDetectionItem,
  FrameworkLanguage,
  ManifestParseError,
  ManifestReadError,
  PackageManager,
} from './types';
import { FrameworkNotDetectedError } from './types';

/**
 * Evaluates whether a single detection item matches the project.
 *
 * @param cachedReadDeps - Memoized version of readDependencies keyed by `projectFolder\0language`
 */
const matchesDetectionItem = Effect.fn('matchesDetectionItem')(function* (
  item: FrameworkDetectionItem,
  projectFolder: string,
  framework: FrameworkDefinition,
  cachedReadDeps: (
    key: string
  ) => Effect.Effect<Set<string>, ManifestReadError | ManifestParseError, FileSystem.FileSystem | Path.Path>
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;

  // Check matchPackage (uses memoized reader to avoid re-reading the same manifest)
  if (item.matchPackage != null) {
    const deps = yield* cachedReadDeps(`${projectFolder}\0${framework.language}`);

    if (!deps.has(item.matchPackage)) {
      return false;
    }
  }

  // Check path existence
  if (item.path != null) {
    const filePath = pathService.join(projectFolder, item.path);
    const exists = yield* fs.exists(filePath).pipe(Effect.catch(() => Effect.succeed(false)));

    if (!exists) {
      return false;
    }

    // Check matchContent (only when path is set)
    if (item.matchContent != null) {
      const content = yield* fs.readFileString(filePath).pipe(Effect.catch(() => Effect.succeed('')));

      let regexMatch = false;
      try {
        regexMatch = new RegExp(item.matchContent).test(content);
      } catch {
        // Invalid regex pattern in framework definition — treat as no match
      }

      if (!regexMatch) {
        return false;
      }
    }
  }

  return true;
});

/**
 * Evaluates whether all detectors for a framework match the project.
 */
const matchesFramework = Effect.fn('matchesFramework')(function* (
  framework: FrameworkDefinition,
  projectFolder: string,
  cachedReadDeps: (
    key: string
  ) => Effect.Effect<Set<string>, ManifestReadError | ManifestParseError, FileSystem.FileSystem | Path.Path>
) {
  for (const detector of framework.detectors) {
    const matches = yield* matchesDetectionItem(detector, projectFolder, framework, cachedReadDeps);
    if (!matches) {
      return false;
    }
  }

  return true;
});

/**
 * The package manager a detected framework installs with. PHP always uses
 * Composer and Ruby always uses Bundler, whatever other lockfiles the project
 * carries. A Node framework uses the detected one, except that a Gemfile (a
 * Node project that keeps one for Fastlane, say) never makes it run Bundler.
 */
const packageManagerForLanguage = (language: FrameworkLanguage, detected: PackageManager): PackageManager => {
  switch (language) {
    case 'php':
      return 'composer';
    case 'ruby':
      return 'bundler';
    case 'node':
      return detected === 'bundler' ? 'npm' : detected;
  }
};

/**
 * Detects the framework used in a project by checking framework definitions
 * against the project's dependencies and file structure.
 *
 * Framework definitions are checked in priority order (highest first).
 * All detectors for a framework must match for it to be selected.
 *
 * @param projectFolder - Absolute path to the project root
 * @returns DetectionResult with framework, package manager, and generated config
 */
export const detectFramework = Effect.fn('detectFramework')(function* (projectFolder: string) {
  yield* Effect.logDebug(`Detecting framework in ${projectFolder}`);

  // Memoize dependency reads so each manifest (package.json, composer.json, Gemfile.lock) is read at most once.
  // Uses \0 (null byte) as delimiter to avoid conflicts with ':' in Windows paths (e.g. C:\...)
  const dependencyCache = yield* Cache.make({
    capacity: Number.MAX_SAFE_INTEGER,
    lookup: (key: string) => {
      const sepIndex = key.lastIndexOf('\0');
      const folder = key.slice(0, sepIndex);
      const language = key.slice(sepIndex + 1) as FrameworkLanguage;
      return readDependencies(folder, language);
    },
  });
  const cachedReadDeps = (key: string) => Cache.get(dependencyCache, key);

  for (const framework of FRAMEWORK_DEFINITIONS) {
    const matches = yield* matchesFramework(framework, projectFolder, cachedReadDeps);

    if (matches) {
      yield* Effect.log(`Detected framework: ${framework.name}`, { slug: framework.slug });

      const detectedPackageManager = yield* detectPackageManager(projectFolder);
      const packageManager = packageManagerForLanguage(framework.language, detectedPackageManager);
      const defaults = framework.getDefaultConfig(packageManager);
      const refinedDefaults = framework.refineDefaultConfig
        ? yield* framework.refineDefaultConfig(defaults, projectFolder)
        : defaults;
      const config = yield* generateConfig(framework, packageManager, projectFolder, refinedDefaults);

      return { framework, packageManager, config };
    }
  }

  return yield* Effect.fail(
    new FrameworkNotDetectedError({
      message: `No framework detected in project directory`,
      directory: projectFolder,
    })
  );
});
