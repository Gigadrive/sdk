import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { postProcessConfig, type PostProcessConfigOptions } from '../../parse-config';
import { RawConfigReader } from '../../services/raw-config-reader';
import { VercelBuildOutputParser } from '../../services/vercel-build-output-parser';
import { makeTestFs, TestPathLayer } from '../../test-utils';
import {
  detectProject,
  expectNodePackageManagerPriority,
  expectNodePackageManagerVariants,
  packageJson,
} from './test-utils';

const dependencies = { astro: '^5.0.0' };
const nodeAdapterDependencies = { ...dependencies, '@astrojs/node': '^9.0.0' };

/** Astro's default config: `output: 'static'`, no adapter. */
const staticAstroConfig = "import { defineConfig } from 'astro/config';\n\nexport default defineConfig({});\n";

/** A server build with the Node adapter in standalone mode. */
const serverAstroConfig = [
  "import node from '@astrojs/node';",
  "import { defineConfig } from 'astro/config';",
  '',
  "export default defineConfig({ output: 'server', adapter: node({ mode: 'standalone' }) });",
  '',
].join('\n');

/**
 * A mixed build: `output: 'static'` with the Node adapter, so pages that set
 * `prerender = false` render on the server and every other page is prerendered
 * (Astro 4 called this `output: 'hybrid'`).
 */
const hybridAstroConfig = [
  "import node from '@astrojs/node';",
  "import { defineConfig } from 'astro/config';",
  '',
  "export default defineConfig({ output: 'static', adapter: node({ mode: 'standalone' }) });",
  '',
].join('\n');

/** Detects the project and applies the post-processing every consumer runs on the result. */
const resolveProject = async (files: Record<string, string>, options?: PostProcessConfigOptions) => {
  const { config } = await detectProject(files);
  return Effect.runPromise(
    postProcessConfig(config, '/project', options).pipe(
      Effect.provide(VercelBuildOutputParser.Default),
      Effect.provide(RawConfigReader.Default),
      Effect.provide(Layer.merge(makeTestFs(files), TestPathLayer))
    )
  );
};

describe('Astro framework detection', () => {
  expectNodePackageManagerVariants('Astro', dependencies, 'astro build');
  expectNodePackageManagerPriority(dependencies);

  it('should prefer Astro over Vite', async () => {
    const result = await detectProject({
      '/project/package.json': packageJson({ ...dependencies, vite: '^7.0.0' }),
    });

    expect(result.framework.slug).toBe('astro');
  });

  describe('static output', () => {
    it('should deploy a built static site as assets only, with directory indexes at their clean path', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/astro.config.mjs': staticAstroConfig,
        '/project/bun.lockb': '',
        '/project/dist/index.html': '<h1>Home</h1>',
        '/project/dist/start/hosted/index.html': '<h1>Hosted</h1>',
        '/project/dist/404.html': '<h1>Not found</h1>',
        '/project/dist/favicon.svg': '<svg/>',
        '/project/dist/_astro/index.abc123.css': 'body{}',
      });

      expect(result.framework).toMatchObject({ slug: 'astro', name: 'Astro' });
      expect(result.config.commands).toEqual(['bun install', 'astro build']);
      expect(result.config.entrypoints).toEqual([]);
      expect(result.config.routes).toEqual([]);
      expect(result.config.assets).toMatchObject({
        prefixToStrip: 'dist/',
        populateCache: true,
        paths: [
          'dist/404.html',
          'dist/_astro/index.abc123.css',
          'dist/favicon.svg',
          'dist/index.html',
          'dist/start/hosted/index.html',
        ],
        overrides: { 'index.html': { path: '' }, 'start/hosted/index.html': { path: 'start/hosted' } },
      });
    });

    it('should keep the literal path of an .html endpoint in a directory-format build', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/dist/index.html': '<h1>Home</h1>',
        '/project/dist/legacy/index.html': '<h1>Legacy</h1>',
        '/project/dist/legacy.html': '<h1>Legacy endpoint</h1>',
      });

      expect(result.config.assets?.overrides).toEqual({
        'index.html': { path: '' },
        'legacy/index.html': { path: 'legacy' },
      });
    });

    it('should keep the literal path of an .html endpoint in a site with no nested pages', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/src/pages/index.astro': '<h1>Home</h1>',
        '/project/src/pages/legacy.html.ts': 'export const GET = () => new Response("<h1>Legacy</h1>");',
        '/project/dist/index.html': '<h1>Home</h1>',
        '/project/dist/legacy.html': '<h1>Legacy</h1>',
      });

      expect(result.config.assets?.overrides).toEqual({ 'index.html': { path: '' } });
    });

    it('should keep the literal path of public copies and endpoints, indexes included', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/src/pages/about.astro': '<h1>About</h1>',
        '/project/src/pages/legacy/index.html.ts': 'export const GET = () => new Response("<h1>Legacy</h1>");',
        '/project/src/pages/sw.mjs.ts': 'export const GET = () => new Response("self.skipWaiting();");',
        '/project/public/manual/index.html': '<h1>Manual</h1>',
        '/project/public/old.html': '<h1>Old</h1>',
        '/project/dist/index.html': '<h1>Home</h1>',
        '/project/dist/about.html': '<h1>About</h1>',
        '/project/dist/legacy/index.html': '<h1>Legacy</h1>',
        '/project/dist/sw.mjs': 'self.skipWaiting();',
        // A Vite-emitted worker module, such as pdf.js's.
        '/project/dist/_astro/pdf.worker.min.BkX3q9aZ.mjs': 'self.onmessage = () => {};',
        '/project/dist/manual/index.html': '<h1>Manual</h1>',
        // Rewritten by a compression integration after the copy.
        '/project/dist/old.html': '<h1>Old</h1>\n',
      });

      expect(result.config.entrypoints).toEqual([]);
      expect(result.config.assets?.overrides).toEqual({
        'index.html': { path: '' },
        'about.html': { path: 'about' },
        'legacy/index.html': { path: 'legacy/index.html' },
        'manual/index.html': { path: 'manual/index.html' },
      });
    });

    it('should deploy a static site with a page at /server as a static site', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/dist/index.html': '<h1>Home</h1>',
        '/project/dist/server/index.html': '<h1>Our servers</h1>',
      });

      expect(result.config.entrypoints).toEqual([]);
      expect(result.config.routes).toEqual([]);
      expect(result.config.assets?.overrides).toEqual({
        'index.html': { path: '' },
        'server/index.html': { path: 'server' },
      });
    });

    it('should keep the literal path of a page whose clean path another file has', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/dist/index.html': '<h1>Home</h1>',
        '/project/dist/about.html': '<h1>About</h1>',
        '/project/dist/feed.html': '<h1>Feed</h1>',
        '/project/dist/feed': 'feed',
      });

      expect(result.config.assets?.overrides).toEqual({
        'index.html': { path: '' },
        'about.html': { path: 'about' },
      });
    });

    it("should publish pages built with build.format: 'file' at their clean URL", async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/public/google1234.html': 'google-site-verification',
        '/project/dist/index.html': '<h1>Home</h1>',
        '/project/dist/about.html': '<h1>About</h1>',
        '/project/dist/blog/first-post.html': '<h1>First post</h1>',
        '/project/dist/404.html': '<h1>Not found</h1>',
        '/project/dist/google1234.html': 'google-site-verification',
        '/project/dist/_astro/island.abc123.html': '<template></template>',
        '/project/public/sw.mjs': 'self.addEventListener("fetch", () => {});',
        '/project/dist/sw.mjs': 'self.addEventListener("fetch", () => {});',
      });

      expect(result.config.entrypoints).toEqual([]);
      expect(result.config.assets?.overrides).toEqual({
        'index.html': { path: '' },
        'about.html': { path: 'about' },
        'blog/first-post.html': { path: 'blog/first-post' },
      });
    });

    it('should deploy a static build even when the project lists the Node adapter', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(nodeAdapterDependencies),
        '/project/astro.config.mjs': hybridAstroConfig,
        '/project/dist/index.html': '<h1>Home</h1>',
      });

      expect(result.config.entrypoints).toEqual([]);
      expect(result.config.routes).toEqual([]);
      expect(result.config.assets).toMatchObject({ prefixToStrip: 'dist/', paths: ['dist/index.html'] });
    });

    it('should plan a static deployment before the build when there is no Node adapter', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/astro.config.mjs': staticAstroConfig,
      });

      expect(result.config.commands).toEqual(['npm install', 'astro build']);
      expect(result.config.entrypoints).toEqual([]);
      expect(result.config.routes).toEqual([]);
      expect(result.config.assets).toMatchObject({ prefixToStrip: 'dist/', paths: [] });
    });

    it('should let the CLI upload an unbuilt static site for the platform to build', async () => {
      const files = {
        '/project/package.json': packageJson(dependencies),
        '/project/astro.config.mjs': staticAstroConfig,
      };

      const beforeBuild = await resolveProject(files, { buildPending: true });
      expect(beforeBuild.errors).toEqual([]);
      expect(beforeBuild.warnings).toContain(
        'Nothing to deploy was found before the build, so the deployment relies on the build commands to produce it.'
      );

      const afterBuild = await resolveProject(files);
      expect(afterBuild.errors).toEqual([
        'The current project config does not resolve to any functions, assets or routes and can not be deployed.',
      ]);
    });
  });

  describe('server output', () => {
    it('should plan the Node adapter server before the build', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(nodeAdapterDependencies),
        '/project/astro.config.mjs': serverAstroConfig,
        '/project/pnpm-lock.yaml': '',
      });

      expect(result.config.commands).toEqual(['pnpm install', 'astro build']);
      expect(result.config.entrypoints).toEqual([
        expect.objectContaining({
          path: 'dist/server/entry.mjs',
          runtime: 'node-22',
          memory: 256,
          maxDuration: 30,
          streaming: true,
        }),
      ]);
      expect(result.config.routes).toEqual([
        expect.objectContaining({ path: '/*', destination: 'dist/server/entry.mjs' }),
      ]);
      expect(result.config.assets).toMatchObject({ prefixToStrip: 'dist/client/', populateCache: true });
    });

    it('should route every path to the server when no page is prerendered', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(nodeAdapterDependencies),
        '/project/astro.config.mjs': serverAstroConfig,
        '/project/dist/server/entry.mjs': 'export {}',
        '/project/dist/client/favicon.svg': '<svg/>',
        '/project/dist/client/_astro/client.abc123.js': 'export {}',
      });

      expect(result.config.entrypoints).toEqual([
        expect.objectContaining({ path: 'dist/server/entry.mjs', package: undefined }),
      ]);
      expect(result.config.routes).toEqual([
        expect.objectContaining({ path: '/*', destination: 'dist/server/entry.mjs' }),
      ]);
      expect(result.config.assets).toMatchObject({
        prefixToStrip: 'dist/client/',
        paths: ['dist/client/_astro/client.abc123.js', 'dist/client/favicon.svg'],
      });
      expect(result.config.assets?.overrides).toBeUndefined();
    });

    it.each([
      { name: 'a renamed build.serverEntry', serverFile: '/project/dist/server/main.mjs' },
      { name: 'the Cloudflare adapter', serverFile: '/project/dist/_worker.js/index.js' },
      { name: 'a renamed build.server', serverFile: '/project/dist/ssr/entry.mjs' },
      { name: 'build.server pointed at _astro/', serverFile: '/project/dist/_astro/entry.mjs' },
      { name: 'server chunks under _astro/', serverFile: '/project/dist/_astro/chunks/runtime_BkX3q9aZ.mjs' },
      { name: 'a server manifest under _astro/', serverFile: '/project/dist/_astro/manifest_BkX3q9aZ.mjs' },
    ])('should not publish server output from $name as static files', async ({ serverFile }) => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        [serverFile]: 'export {}',
        '/project/dist/client/index.html': '<h1>Home</h1>',
        '/project/dist/index.html': '<h1>Home</h1>',
      });

      expect(result.config.entrypoints).toEqual([expect.objectContaining({ path: 'dist/server/entry.mjs' })]);
      expect(result.config.assets).toMatchObject({ prefixToStrip: 'dist/client/' });
      expect(result.config.assets?.paths).not.toContain(serverFile.slice('/project/'.length));
    });

    it('should not mistake a server module for a copy of a public file at the same path', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/public/ssr/entry.mjs': 'export const unrelated = true;',
        '/project/dist/ssr/entry.mjs': 'export const handler = () => {};',
        '/project/dist/index.html': '<h1>Home</h1>',
      });

      expect(result.config.entrypoints).toEqual([expect.objectContaining({ path: 'dist/server/entry.mjs' })]);
      expect(result.config.assets).toMatchObject({ prefixToStrip: 'dist/client/' });
    });

    it('should use the server entry when it exists, even without the Node adapter in package.json', async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(dependencies),
        '/project/dist/server/entry.mjs': 'export {}',
      });

      expect(result.config.entrypoints).toEqual([expect.objectContaining({ path: 'dist/server/entry.mjs' })]);
      expect(result.config.routes).toEqual([
        expect.objectContaining({ path: '/*', destination: 'dist/server/entry.mjs' }),
      ]);
    });
  });

  describe('mixed output (server routes and prerendered pages)', () => {
    const hybridBuild = {
      '/project/package.json': packageJson(nodeAdapterDependencies),
      '/project/astro.config.mjs': hybridAstroConfig,
      '/project/public/google1234.html': 'google-site-verification',
      '/project/dist/server/entry.mjs': 'export {}',
      '/project/dist/client/index.html': '<h1>Home</h1>',
      '/project/dist/client/start/hosted/index.html': '<h1>Hosted</h1>',
      '/project/dist/client/legacy.html': '<h1>Legacy endpoint</h1>',
      '/project/dist/client/404.html': '<h1>Not found</h1>',
      '/project/dist/client/google1234.html': 'google-site-verification',
      '/project/dist/client/favicon.svg': '<svg/>',
      '/project/dist/client/_astro/page.abc123.js': 'export {}',
      '/project/dist/client/_astro/island.abc123.html': '<template></template>',
    };

    it('should publish prerendered pages at the URL Astro links to, ahead of the catch-all route', async () => {
      const result = await detectProject(hybridBuild);

      expect(result.config.routes).toEqual([
        expect.objectContaining({ path: '/*', destination: 'dist/server/entry.mjs' }),
      ]);
      expect(result.config.assets).toMatchObject({
        prefixToStrip: 'dist/client/',
        paths: [
          'dist/client/404.html',
          'dist/client/_astro/island.abc123.html',
          'dist/client/_astro/page.abc123.js',
          'dist/client/favicon.svg',
          'dist/client/google1234.html',
          'dist/client/index.html',
          'dist/client/legacy.html',
          'dist/client/start/hosted/index.html',
        ],
      });
      expect(result.config.assets?.overrides).toEqual({
        'index.html': { path: '' },
        'start/hosted/index.html': { path: 'start/hosted/' },
      });
    });

    it("should publish pages built with build.format: 'file' at their clean URL", async () => {
      const result = await detectProject({
        '/project/package.json': packageJson(nodeAdapterDependencies),
        '/project/dist/server/entry.mjs': 'export {}',
        '/project/dist/client/index.html': '<h1>Home</h1>',
        '/project/dist/client/about.html': '<h1>About</h1>',
        '/project/dist/client/blog/first-post.html': '<h1>First post</h1>',
        '/project/dist/client/404.html': '<h1>Not found</h1>',
      });

      expect(result.config.assets?.overrides).toEqual({
        'index.html': { path: '' },
        'about.html': { path: 'about' },
        'blog/first-post.html': { path: 'blog/first-post' },
      });
    });

    it('should leave prerendered pages to the server when it sends their static headers', async () => {
      const result = await detectProject({
        ...hybridBuild,
        '/project/dist/_headers.json': JSON.stringify([
          { pathname: '/', headers: [{ key: 'Content-Security-Policy', value: "script-src 'self'" }] },
        ]),
      });

      expect(result.config.assets?.overrides).toBeUndefined();
      expect(result.config.entrypoints).toEqual([
        expect.objectContaining({
          path: 'dist/server/entry.mjs',
          package: { includeFiles: ['dist/client/.*\\.html', 'dist/_headers\\.json'] },
        }),
      ]);
    });

    it('should package the prerendered pages with the server so it answers their other spellings', async () => {
      const result = await detectProject(hybridBuild);

      expect(result.config.entrypoints).toEqual([
        expect.objectContaining({
          path: 'dist/server/entry.mjs',
          package: { includeFiles: ['dist/client/.*\\.html'] },
        }),
      ]);
      expect(
        new RegExp(`^(?:${result.config.entrypoints[0]?.package?.includeFiles?.[0] ?? ''})$`).test(
          'dist/client/start/hosted/index.html'
        )
      ).toBe(true);
    });
  });
});
