import type { Plugin } from 'esbuild';
import { defineConfig } from 'tsup';

/** Parts of the dependencies that nothing here reaches, and what stands in for them. */
const UNREACHABLE = [
  // The database client can also speak WebSocket and pulls in `ws` for it. This package only uses HTTP.
  { filter: /^@libsql\/isomorphic-ws$/, contents: 'export const WebSocket = undefined;' },
  // Uploads to File Storage, which come along with the client the queue uses.
  { filter: /^tus-js-client$/, contents: 'export const Upload = undefined, DetailedError = undefined;' },
  // Zod's error messages in some fifty languages. The English ones are imported on their own.
  { filter: /\/locales\/index\.js$/, contents: 'export {};' },
];

/** Leaves them out: half the size, and a cold start loads this file. */
const withoutUnreachable: Plugin = {
  name: 'without-unreachable',
  setup(build) {
    for (const [index, { filter, contents }] of UNREACHABLE.entries()) {
      const namespace = `unreachable-${String(index)}`;
      build.onResolve({ filter }, ({ path }) => ({ path, namespace }));
      build.onLoad({ filter: /.*/, namespace }, () => ({ contents }));
    }
  },
};

/**
 * One file per format, with every dependency inside. The platform copies this package into the
 * `node_modules` of a function, where nothing else gets installed and the Workflow runtime loads it by name.
 * So nothing here may be external but Node's own modules, and the package has no runtime dependencies.
 */
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  outExtension: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
  platform: 'node',
  target: 'node22',
  dts: { entry: { index: 'src/index.ts' } },
  noExternal: [/.*/],
  splitting: false,
  sourcemap: false,
  clean: true,
  treeshake: true,
  esbuildPlugins: [withoutUnreachable],
});
