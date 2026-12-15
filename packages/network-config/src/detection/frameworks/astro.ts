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

/** The error pages Astro prerenders at the root of its output. */
const ASTRO_ERROR_PAGES = new Set(['404.html', '500.html']);

/** Whether `file` is a directory index (`index.html`, `about/index.html`). */
const isDirectoryIndex = (file: string) => file === 'index.html' || file.endsWith('/index.html');

/**
 * The URL the edge publishes a prerendered page at, or `undefined` for a file
 * that keeps its literal path. Astro writes `about/index.html` for its default
 * `build.format: 'directory'` and links to `/about/`; with `'file'` it writes
 * `about.html` and links to `/about`. Published at that URL, the page outranks
 * the catch-all function route, which would otherwise take the request.
 *
 * A file under `_astro/` is a build asset, an `.html` file copied from
 * `public/` is requested by its file name, and Astro's `404.html` and
 * `500.html` are error pages nothing links to, so all of them keep their
 * literal path.
 */
const prerenderedPagePath = (file: string, fromPublic: boolean) => {
  if (!file.endsWith('.html') || file.startsWith('_astro/') || ASTRO_ERROR_PAGES.has(file) || fromPublic) {
    return undefined;
  }
  if (isDirectoryIndex(file)) {
    return file.slice(0, -'index.html'.length);
  }
  return file.slice(0, -'.html'.length);
};

/**
 * Server output that has no place on the edge: `@astrojs/node` writes
 * `dist/server` (its entry can be renamed with `build.serverEntry`), and
 * `@astrojs/cloudflare` writes `dist/_worker.js`. A build that has either is
 * never deployed as a static site, which would publish its server code.
 */
const ASTRO_SERVER_OUTPUTS = ['dist/server', 'dist/_worker.js'];

/** Whether an `.html` file of the build output was copied from `public/`. */
const isFromPublic = Effect.fn('astro.isFromPublic')(function* (projectFolder: string, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  return yield* fs
    .exists(pathService.join(projectFolder, 'public', file))
    .pipe(Effect.catch(() => Effect.succeed(false)));
});

/**
 * The prerendered pages under `dir` with the URL the edge publishes each at,
 * keyed by the path below `dir`.
 */
const prerenderedPageOverrides = Effect.fn('astro.prerenderedPageOverrides')(function* (
  projectFolder: string,
  dir: string,
  include: (file: string) => boolean = () => true
) {
  const overrides: NonNullable<FrameworkDefaultConfig['assetOverrides']> = {};
  for (const file of yield* collectAssetFiles(projectFolder, dir)) {
    if (!file.endsWith('.html') || !include(file)) continue;
    const pagePath = prerenderedPagePath(file, yield* isFromPublic(projectFolder, file));
    if (pagePath !== undefined) {
      overrides[file] = { path: pagePath };
    }
  }
  return overrides;
});

/**
 * A static build: `dist` holds the whole site and there is no function.
 * `generateConfig` publishes each `about/index.html` at `/about`, because no
 * route can claim the path; a page built with `build.format: 'file'`
 * (`about.html`) is published at `/about` here, the URL Astro links to.
 */
const toStaticConfig = Effect.fn('astro.toStaticConfig')(function* (
  defaults: FrameworkDefaultConfig,
  projectFolder: string
) {
  const assetOverrides = {
    ...(yield* prerenderedPageOverrides(projectFolder, 'dist', (file) => !isDirectoryIndex(file))),
    ...defaults.assetOverrides,
  };
  return {
    ...defaults,
    entrypoint: undefined,
    assetsDir: 'dist',
    routes: [],
    ...(Object.keys(assetOverrides).length > 0 && { assetOverrides }),
  } satisfies FrameworkDefaultConfig;
});

/**
 * A server build (`@astrojs/node`, `output: 'server'`, or `output: 'static'`
 * with pages that opt out of prerendering): the function serves `/*`, and
 * every prerendered page is also published on the edge at the URL Astro links
 * to, so it does not wake the function.
 */
const toServerConfig = Effect.fn('astro.toServerConfig')(function* (
  defaults: FrameworkDefaultConfig,
  projectFolder: string
) {
  const assetOverrides = {
    ...(yield* prerenderedPageOverrides(projectFolder, ASTRO_CLIENT_DIR)),
    ...defaults.assetOverrides,
  };

  if (Object.keys(assetOverrides).length === 0) {
    return defaults;
  }

  return {
    ...defaults,
    assetOverrides,
    package: {
      ...defaults.package,
      includeFiles: [...(defaults.package?.includeFiles ?? []), PRERENDERED_PAGE_PATTERN],
    },
  };
});

/**
 * Astro. The build output decides the shape of the deployment:
 *
 * - `dist/server/entry.mjs` exists: a server build, see {@link toServerConfig}.
 * - `dist` exists without it: a static build (Astro's default `output:
 *   'static'`), deployed as assets only, unless `dist` holds other server
 *   output ({@link ASTRO_SERVER_OUTPUTS}).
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
        // `build.serverEntry`, another adapter): keep the server defaults, so
        // the deployment fails on the missing entrypoint instead of publishing
        // the server code as static files.
        for (const serverOutput of ASTRO_SERVER_OUTPUTS) {
          if (yield* exists(serverOutput)) return defaults;
        }
        return yield* toStaticConfig(defaults, projectFolder);
      }

      const dependencies = yield* readDependencies(projectFolder, 'node').pipe(
        Effect.catch(() => Effect.succeed(new Set<string>()))
      );
      return dependencies.has('@astrojs/node') ? defaults : yield* toStaticConfig(defaults, projectFolder);
    }),
};
