import { getFilesForPattern } from '@gigadrive/build-utils';
import archiver from 'archiver';
import { Context, Effect, FileSystem, Layer, Path } from 'effect';
import ignore, { type Ignore } from 'ignore';
import * as nodeFs from 'node:fs';
import * as nodeFsPromises from 'node:fs/promises';
import { ArchiveCreateError } from '../errors';

// ---------------------------------------------------------------------------
// Ignore file handling
// ---------------------------------------------------------------------------

const IGNORE_FILE_NAMES = ['.gitignore', '.dockerignore', '.nowignore', '.vercelignore', '.gigadriveignore'];

const MANAGED_IGNORE_PATTERNS = [
  '.git/',
  '**/.git/',
  'node_modules/',
  '**/node_modules/',
  '**/.DS_Store',
  '**/Thumbs.db',
];

/**
 * Container build inputs that stay in the archive whatever the ignore files
 * say. Docker sends a Dockerfile even when `.dockerignore` lists it, and that
 * file, like a Compose file, is commonly listed there.
 */
const CONTAINER_BUILD_FILE_PATTERNS = [
  '!Dockerfile',
  '!**/Dockerfile',
  '!**/*.Dockerfile',
  '!**/Dockerfile.*',
  '!compose.yaml',
  '!compose.yml',
  '!docker-compose.yaml',
  '!docker-compose.yml',
];

/**
 * `.dockerignore` filters a Docker build context, which BuildKit reads on the
 * server. Applied here with gitignore semantics it would also drop files a
 * Dockerfile copies: Docker anchors its patterns at the context root and
 * allow-lists such as `*` then `!src` exclude more here than there.
 */
const DOCKER_BUILD_IGNORE_FILE = '.dockerignore';

const readIgnoreFile = (fs: FileSystem.FileSystem, ignorePath: string): Effect.Effect<string[]> =>
  fs.readFileString(ignorePath, 'utf8').pipe(
    Effect.map((content) => content.split('\n').filter((line: string) => line.trim() !== '')),
    Effect.catch(() => Effect.succeed([] as string[]))
  );

const collectIgnorePatterns = (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  dir: string,
  baseDir: string,
  ignoreRules: Ignore,
  ignoreFileNames: readonly string[]
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const items = yield* fs
      .readDirectory(dir)
      .pipe(Effect.mapError(() => new ArchiveCreateError({ message: `Failed to read directory: ${dir}` })));

    for (const item of items) {
      const fullPath = pathService.join(dir, item);
      const relativePath = pathService.relative(baseDir, fullPath);
      // Use lstat to avoid following symlinks (matches original behavior)
      const stat = yield* Effect.tryPromise({
        try: () => nodeFsPromises.lstat(fullPath),
        catch: () => new ArchiveCreateError({ message: `Failed to stat: ${fullPath}` }),
      });

      if (stat.isDirectory()) {
        if (ignoreRules.ignores(`${relativePath}/`)) continue;

        for (const ignoreFileName of ignoreFileNames) {
          const ignoreFilePath = pathService.join(fullPath, ignoreFileName);
          const patterns = yield* readIgnoreFile(fs, ignoreFilePath);
          if (patterns.length > 0) {
            ignoreRules.add(
              patterns.map((pattern: string) =>
                pattern.startsWith('!')
                  ? `!${pathService.join(relativePath, pattern.slice(1))}`
                  : pathService.join(relativePath, pattern)
              )
            );
          }
        }

        yield* collectIgnorePatterns(fs, pathService, fullPath, baseDir, ignoreRules, ignoreFileNames);
      }
    }
  }).pipe(Effect.catch(() => Effect.void));

const initializeIgnoreRules = (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  baseDir: string,
  useIgnoreFiles: boolean,
  useManagedIgnore: boolean,
  buildsContainerImages: boolean
): Effect.Effect<Ignore> =>
  Effect.gen(function* () {
    const ignoreRules = ignore();
    const ignoreFileNames = buildsContainerImages
      ? IGNORE_FILE_NAMES.filter((name) => name !== DOCKER_BUILD_IGNORE_FILE)
      : IGNORE_FILE_NAMES;
    if (useManagedIgnore) {
      ignoreRules.add(MANAGED_IGNORE_PATTERNS);
    }

    if (useIgnoreFiles) {
      for (const ignoreFileName of ignoreFileNames) {
        const ignoreFilePath = pathService.join(baseDir, ignoreFileName);
        const patterns = yield* readIgnoreFile(fs, ignoreFilePath);
        if (patterns.length > 0) {
          ignoreRules.add(
            patterns.map((pattern: string) => (pattern.startsWith('!') ? `!${pattern.slice(1)}` : pattern))
          );
        }
      }

      yield* collectIgnorePatterns(fs, pathService, baseDir, baseDir, ignoreRules, ignoreFileNames);
      ignoreRules.add(CONTAINER_BUILD_FILE_PATTERNS);
    }
    return ignoreRules;
  });

const getFilesToInclude = (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  dir: string,
  ignoreRules: Ignore
): Effect.Effect<string[]> =>
  Effect.gen(function* () {
    const filesToInclude: string[] = [];

    const walkDir = (currentDir: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const items = yield* fs
          .readDirectory(currentDir)
          .pipe(Effect.mapError(() => new ArchiveCreateError({ message: `Failed to read directory: ${currentDir}` })));

        for (const item of items) {
          const fullPath = pathService.join(currentDir, item);
          const relativePath = pathService.relative(dir, fullPath);
          // Use lstat to avoid following symlinks (matches original behavior)
          const stat = yield* Effect.tryPromise({
            try: () => nodeFsPromises.lstat(fullPath),
            catch: () => new ArchiveCreateError({ message: `Failed to stat: ${fullPath}` }),
          });

          if (stat.isDirectory()) {
            if (!ignoreRules.ignores(`${relativePath}/`)) {
              yield* walkDir(fullPath);
            }
          } else {
            if (!ignoreRules.ignores(relativePath)) {
              filesToInclude.push(fullPath);
            }
          }
        }
      }).pipe(Effect.catch(() => Effect.void));

    yield* walkDir(dir);
    return filesToInclude;
  });

// ---------------------------------------------------------------------------
// ArchiveService
// ---------------------------------------------------------------------------

export class ArchiveService extends Context.Service<ArchiveService>()('ArchiveService', {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;

    const createZipArchive = Effect.fn('ArchiveService.createZipArchive')(function* (
      inputDir: string,
      outputFile: string,
      options: {
        whitelist?: string[];
        excludeFiles?: string[];
        useIgnoreFiles?: boolean;
        useManagedIgnore?: boolean;
        /** The deployment builds Dockerfiles, so `.dockerignore` is left to BuildKit. */
        buildsContainerImages?: boolean;
      } = {}
    ) {
      yield* Effect.annotateCurrentSpan('inputDir', inputDir);
      yield* Effect.annotateCurrentSpan('outputFile', outputFile);
      yield* Effect.log('Creating zip archive', { inputDir, outputFile });

      const ignoreRules = yield* initializeIgnoreRules(
        fs,
        pathService,
        inputDir,
        options.useIgnoreFiles !== false,
        options.useManagedIgnore !== false,
        options.buildsContainerImages === true
      );

      const filesToInclude = options.whitelist
        ? yield* Effect.tryPromise({
            try: () =>
              Promise.all(
                options.whitelist!.map((file) => getFilesForPattern(file, inputDir, options.excludeFiles ?? []))
              ),
            catch: (error) =>
              new ArchiveCreateError({
                message: 'Failed to resolve whitelist patterns',
                cause: error instanceof Error ? error.message : String(error),
              }),
          })
        : yield* Effect.gen(function* () {
            // Add excludeFiles patterns (from framework detection or user config) to ignore rules
            if (options.excludeFiles && options.excludeFiles.length > 0) {
              ignoreRules.add(options.excludeFiles);
            }
            return yield* getFilesToInclude(fs, pathService, inputDir, ignoreRules).pipe(
              Effect.map((files) => [files])
            );
          });

      // Remove existing archive if present
      const archiveExists = yield* fs.exists(outputFile).pipe(Effect.catch(() => Effect.succeed(false)));
      if (archiveExists) {
        yield* fs.remove(outputFile).pipe(
          Effect.mapError(
            (error) =>
              new ArchiveCreateError({
                message: `Failed to remove existing archive: ${String(error)}`,
              })
          )
        );
      }

      yield* Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            // archiver requires a Node.js writable stream
            const output = nodeFs.createWriteStream(outputFile);
            const archive = archiver('zip', { zlib: { level: 9 } });

            output.on('close', () => resolve());
            output.on('error', reject);
            archive.on('error', reject);
            archive.pipe(output);

            for (const file of filesToInclude.flat()) {
              archive.file(file, { name: pathService.relative(inputDir, file) });
            }

            void archive.finalize();
          }),
        catch: (error) =>
          new ArchiveCreateError({
            message: 'Failed to create zip archive',
            cause: error instanceof Error ? error.message : String(error),
          }),
      });

      const fileInfo = yield* fs.stat(outputFile).pipe(
        Effect.mapError(
          (error) =>
            new ArchiveCreateError({
              message: `Failed to stat archive: ${String(error)}`,
            })
        )
      );
      const size = Number(fileInfo.size);
      yield* Effect.log('Archive created', { size });

      return { path: outputFile, size };
    });

    return { createZipArchive };
  }),
}) {
  static readonly Default = Layer.effect(this, this.make);
}
