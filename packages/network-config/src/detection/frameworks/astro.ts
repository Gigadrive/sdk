import { Effect, FileSystem, Path } from 'effect';
import { collectAssetFiles } from '../../collect-asset-files';
import { readDependencies } from '../read-dependencies';
import type { FrameworkDefaultConfig, FrameworkDefinition } from '../types';

/** The server entry `@astrojs/node` writes in standalone mode. */
const ASTRO_SERVER_ENTRY = 'dist/server/entry.mjs';

/** Where a server build puts its client files, prerendered pages included. */
const ASTRO_CLIENT_DIR = 'dist/client';

/**
 * Prerendered pages of a server build, packaged with the function so the
 * `@astrojs/node` standalone server can serve them itself. It answers every
 * spelling of a page the edge does not publish (`/about` for `/about/`), and
 * applies the site's own `trailingSlash` redirects. `includeFiles` patterns
 * are regular expressions over app-relative paths.
 */
const PRERENDERED_PAGE_PATTERN = 'dist/client/.*\\.html';

/**
 * The headers `@astrojs/node` writes for prerendered pages with its
 * `staticHeaders` option, and the `includeFiles` pattern that packages it.
 */
const ASTRO_STATIC_HEADERS_FILE = 'dist/_headers.json';
const ASTRO_STATIC_HEADERS_PATTERN = 'dist/_headers\\.json';

/** The error pages Astro prerenders at the root of its output. */
const ASTRO_ERROR_PAGES = new Set(['404.html', '500.html']);

/**
 * Server output that has no place on the edge and holds no `.mjs` module for
 * {@link hasServerModule} to find: `@astrojs/cloudflare` writes
 * `dist/_worker.js`. A build that has it is never deployed as a static site,
 * which would publish its server code.
 */
const ASTRO_SERVER_OUTPUTS = ['dist/_worker.js'];

/**
 * A file of a build output directory, by its path below that directory.
 * `fromPublic` marks an `.html` or `.mjs` file that Astro copied from
 * `public/` (the default `publicDir`), which is requested by its file name.
 * `endpoint` marks an `.html` or `.mjs` file built by an endpoint such as
 * `src/pages/legacy.html.ts`, which is requested by its file name as well.
 */
interface OutputFile {
  file: string;
  fromPublic: boolean;
  endpoint: boolean;
}

/** The source file extensions of an Astro endpoint. */
const ENDPOINT_EXTENSIONS = ['.ts', '.js', '.mjs', '.mts', '.cjs', '.cts'];

/** Whether `file` is a directory index (`index.html`, `about/index.html`). */
const isDirectoryIndex = (file: string) => file === 'index.html' || file.endsWith('/index.html');

/** The files of the build output directory `dir`. */
const readOutputFiles = Effect.fn('astro.readOutputFiles')(function* (projectFolder: string, dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const exists = (path: string) => fs.exists(path).pipe(Effect.catch(() => Effect.succeed(false)));

  // A module copied from `public/` has the same content as its source, so a
  // server module that merely shares a path with a public file is not taken
  // for one. A page only needs the source to exist: integrations that
  // compress the output rewrite copied pages too, and the worst a mistaken
  // page can get is its literal path.
  const isCopyFromPublic = Effect.fn('astro.isCopyFromPublic')(function* (file: string) {
    const source = pathService.join(projectFolder, 'public', file);
    if (!(yield* exists(source))) return false;
    if (!file.endsWith('.mjs')) return true;
    const [sourceContent, outputContent] = yield* Effect.all([
      fs.readFileString(source),
      fs.readFileString(pathService.join(projectFolder, dir, file)),
    ]).pipe(Effect.catch(() => Effect.succeed([undefined, null] as const)));
    return sourceContent === outputContent;
  });

  const isEndpointOutput = Effect.fn('astro.isEndpointOutput')(function* (file: string) {
    for (const extension of ENDPOINT_EXTENSIONS) {
      if (yield* exists(pathService.join(projectFolder, 'src/pages', file + extension))) return true;
    }
    return false;
  });

  const files = yield* collectAssetFiles(projectFolder, dir);
  return yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        if (!file.endsWith('.html') && !file.endsWith('.mjs')) {
          return { file, fromPublic: false, endpoint: false } satisfies OutputFile;
        }
        const fromPublic = yield* isCopyFromPublic(file);
        const endpoint = !fromPublic && (yield* isEndpointOutput(file));
        return { file, fromPublic, endpoint } satisfies OutputFile;
      }),
    { concurrency: 16 }
  );
});

/**
 * A browser asset Vite emitted as `.mjs`, such as the pdf.js worker: Astro
 * names assets `_astro/[name].[hash][extname]` with Vite's 8-character hash.
 * Astro's server files are named otherwise (`entry.mjs`, `renderers.mjs`,
 * `manifest_[hash].mjs`, `chunks/…`, `pages/…`), so a server directory
 * pointed at `_astro/` by `build.server` is still found.
 */
const VITE_MODULE_ASSET = /^_astro\/[^/]+\.[\w-]{8}\.mjs$/;

/**
 * Whether the output holds a server module. Astro bundles browser code as
 * `.js` (or a hashed Vite asset, {@link VITE_MODULE_ASSET}) and server code as
 * `.mjs`, so any other `.mjs` file that is neither a copy from `public/` nor
 * built by an endpoint is server output in a directory this preset does not
 * know: `dist/server` with an entry renamed by `build.serverEntry`, or a
 * directory renamed by `build.server`. A page at `/server`
 * (`dist/server/index.html`) is no server output.
 */
const hasServerModule = (files: OutputFile[]) =>
  files.some(
    ({ file, fromPublic, endpoint }) =>
      file.endsWith('.mjs') && !VITE_MODULE_ASSET.test(file) && !fromPublic && !endpoint
  );

/**
 * The URL the edge publishes each prerendered page at, keyed by its path in
 * the output, for the pages `include` accepts. Published at that URL, the page
 * outranks the catch-all function route, which would otherwise take the
 * request.
 *
 * Astro's default `build.format: 'directory'` writes `about/index.html` and
 * links to `/about/`. With `'file'` it writes `about.html` and links to
 * `/about`, and it writes no nested `index.html`, which is how the format is
 * told apart. A file under `_astro/`, an `.html` file copied from `public/` or
 * built by an endpoint, and Astro's `404.html` and `500.html` error pages keep
 * their literal path, and so does a page whose clean path another file of the
 * output already has.
 *
 * `build.format: 'preserve'` (`about.astro` to `about.html`, `blog/index.astro`
 * to `blog/index.html`) looks like a directory-format build once it has a
 * nested index, so its non-index pages keep their literal path. Telling it
 * apart needs the format from `astro.config.*`, which this preset does not
 * read yet.
 */
const prerenderedPageOverrides = (files: OutputFile[], include: (file: string) => boolean = () => true) => {
  const pages = files.filter(
    ({ file, fromPublic, endpoint }) =>
      file.endsWith('.html') && !file.startsWith('_astro/') && !ASTRO_ERROR_PAGES.has(file) && !fromPublic && !endpoint
  );
  const fileFormat = !pages.some(({ file }) => file !== 'index.html' && isDirectoryIndex(file));
  const literalPaths = new Set(files.map(({ file }) => file));

  const overrides: NonNullable<FrameworkDefaultConfig['assetOverrides']> = {};
  for (const { file } of pages) {
    if (!include(file)) continue;
    if (isDirectoryIndex(file)) {
      overrides[file] = { path: file.slice(0, -'index.html'.length) };
    } else if (fileFormat && !literalPaths.has(file.slice(0, -'.html'.length))) {
      overrides[file] = { path: file.slice(0, -'.html'.length) };
    }
  }
  return overrides;
};

/**
 * A static build: `dist` holds the whole site and there is no function.
 * `generateConfig` publishes each `about/index.html` at `/about`, because no
 * route can claim the path; a page built with `build.format: 'file'`
 * (`about.html`) is published at `/about` here, the URL Astro links to. A
 * directory index copied from `public/` or built by an endpoint keeps its
 * literal path, which an override of its own stops `generateConfig` from
 * changing.
 */
const toStaticConfig = (defaults: FrameworkDefaultConfig, files: OutputFile[]): FrameworkDefaultConfig => {
  const literalIndexes = Object.fromEntries(
    files
      .filter(({ file, fromPublic, endpoint }) => isDirectoryIndex(file) && (fromPublic || endpoint))
      .map(({ file }) => [file, { path: file }])
  );
  const assetOverrides = {
    ...literalIndexes,
    ...prerenderedPageOverrides(files, (file) => !isDirectoryIndex(file)),
    ...defaults.assetOverrides,
  };
  return {
    ...defaults,
    entrypoint: undefined,
    assetsDir: 'dist',
    routes: [],
    ...(Object.keys(assetOverrides).length > 0 && { assetOverrides }),
  };
};

/**
 * A server build (`@astrojs/node`, `output: 'server'`, or `output: 'static'`
 * with pages that opt out of prerendering): the function serves `/*`, and
 * every prerendered page is also published on the edge at the URL Astro links
 * to, so it does not wake the function, unless the adapter's `staticHeaders`
 * give the pages headers only the server sends.
 */
const toServerConfig = Effect.fn('astro.toServerConfig')(function* (
  defaults: FrameworkDefaultConfig,
  projectFolder: string
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const pageOverrides = prerenderedPageOverrides(yield* readOutputFiles(projectFolder, ASTRO_CLIENT_DIR));
  if (Object.keys(pageOverrides).length === 0) {
    return defaults;
  }

  // With `staticHeaders`, the server sends each prerendered page with the
  // headers in this file (its Content-Security-Policy), which the edge does
  // not know, so the pages stay with the server instead of the edge.
  const staticHeaders = yield* fs
    .exists(pathService.join(projectFolder, ASTRO_STATIC_HEADERS_FILE))
    .pipe(Effect.catch(() => Effect.succeed(false)));
  const assetOverrides = { ...(staticHeaders ? {} : pageOverrides), ...defaults.assetOverrides };

  return {
    ...defaults,
    ...(Object.keys(assetOverrides).length > 0 && { assetOverrides }),
    package: {
      ...defaults.package,
      includeFiles: [
        ...(defaults.package?.includeFiles ?? []),
        PRERENDERED_PAGE_PATTERN,
        ...(staticHeaders ? [ASTRO_STATIC_HEADERS_PATTERN] : []),
      ],
    },
  };
});

/**
 * Astro. The build output decides the shape of the deployment:
 *
 * - `dist/server/entry.mjs` exists: a server build, see {@link toServerConfig}.
 * - `dist` exists without it: a static build (Astro's default `output:
 *   'static'`), deployed as assets only, unless `dist` holds other server
 *   output ({@link ASTRO_SERVER_OUTPUTS}, {@link hasServerModule}).
 * - Not built yet: a server build when the project depends on `@astrojs/node`,
 *   the only adapter that writes that entry, and a static build otherwise.
 */
export const astro: FrameworkDefinition = {
  slug: 'astro',
  name: 'Astro',
  language: 'node',
  detectors: [{ matchPackage: 'astro' }],
  priority: 85,
  getDefaultConfig: () => ({
    runtime: 'node-22',
    memory: 256,
    maxDuration: 30,
    streaming: true,
    commands: ['astro build'],
    entrypoint: ASTRO_SERVER_ENTRY,
    assetsDir: ASTRO_CLIENT_DIR,
    populateAssetCache: true,
    routes: [{ source: '/*', destination: ASTRO_SERVER_ENTRY }],
    environmentVariables: { NODE_ENV: 'production' },
  }),
  refineDefaultConfig: (defaults, projectFolder) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const exists = (relativePath: string) =>
        fs.exists(pathService.join(projectFolder, relativePath)).pipe(Effect.catch(() => Effect.succeed(false)));

      if (yield* exists(ASTRO_SERVER_ENTRY)) {
        return yield* toServerConfig(defaults, projectFolder);
      }
      if (yield* exists('dist')) {
        // Server output without the entry this preset runs (a renamed
        // `build.server` or `build.serverEntry`, another adapter): keep the
        // server defaults, so the deployment fails on the missing entrypoint
        // instead of publishing the server code as static files.
        for (const serverOutput of ASTRO_SERVER_OUTPUTS) {
          if (yield* exists(serverOutput)) return defaults;
        }
        const files = yield* readOutputFiles(projectFolder, 'dist');
        return hasServerModule(files) ? defaults : toStaticConfig(defaults, files);
      }

      const dependencies = yield* readDependencies(projectFolder, 'node').pipe(
        Effect.catch(() => Effect.succeed(new Set<string>()))
      );
      return dependencies.has('@astrojs/node') ? defaults : toStaticConfig(defaults, []);
    }),
};
