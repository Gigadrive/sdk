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
 * A static build: `dist` holds the whole site, there is no function, and
 * `generateConfig` publishes each `about/index.html` at `/about` because no
 * route can claim the path.
 */
const toStaticConfig = (defaults: FrameworkDefaultConfig): FrameworkDefaultConfig => ({
  ...defaults,
  entrypoint: undefined,
  assetsDir: 'dist',
  routes: [],
});

/**
 * The URL the edge publishes a prerendered page at, or `undefined` for a file
 * that keeps its literal path. Astro writes `about/index.html` for its default
 * `build.format: 'directory'` and links to `/about/`; with `'file'` it writes
 * `about.html` and links to `/about`. Published at that URL, the page outranks
 * the catch-all function route, which would otherwise take the request.
 *
 * A file under `_astro/` is a build asset, and an `.html` file copied from
 * `public/` is requested by its file name, so both keep their literal path.
 */
const prerenderedPagePath = (file: string, fromPublic: boolean) => {
  if (!file.endsWith('.html') || file.startsWith('_astro/') || fromPublic) {
    return undefined;
  }
  if (file === 'index.html') {
    return '';
  }
  if (file.endsWith('/index.html')) {
    return file.slice(0, -'index.html'.length);
  }
  return file.slice(0, -'.html'.length);
};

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
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const assetOverrides: NonNullable<FrameworkDefaultConfig['assetOverrides']> = { ...defaults.assetOverrides };

  for (const file of yield* collectAssetFiles(projectFolder, ASTRO_CLIENT_DIR)) {
    const fromPublic =
      file.endsWith('.html') &&
      (yield* fs
        .exists(pathService.join(projectFolder, 'public', file))
        .pipe(Effect.catch(() => Effect.succeed(false))));
    const pagePath = prerenderedPagePath(file, fromPublic);
    if (pagePath !== undefined) {
      assetOverrides[file] = { path: pagePath };
    }
  }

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
 *   'static'`), deployed as assets only.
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
        return toStaticConfig(defaults);
      }

      const dependencies = yield* readDependencies(projectFolder, 'node').pipe(
        Effect.catch(() => Effect.succeed(new Set<string>()))
      );
      return dependencies.has('@astrojs/node') ? defaults : toStaticConfig(defaults);
    }),
};
