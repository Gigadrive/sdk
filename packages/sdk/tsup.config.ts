import { index, tsupDefaults } from '@local/tsup';

const existingExternal = Array.isArray(index.external) ? index.external : [];

export default [
  // `dist` is removed once by the `build` script before tsup starts: tsup runs
  // the entries of this array concurrently, so a per-entry `clean` could delete
  // the other entry's freshly written declarations.
  {
    ...index,
    clean: false,
    // Keep Node built-ins external — they are only reached via guarded dynamic
    // imports in Node, and must not be bundled into the browser (IIFE/ESM) output.
    external: [...existingExternal, 'node:fs', 'node:crypto', 'node:stream', 'node:path'],
  },
  // The database helper is its own entry so that only code importing
  // `@gigadrive/sdk/database` needs the optional `@libsql/client` peer.
  // It has no IIFE build: it needs a package import that a script tag cannot provide.
  {
    ...tsupDefaults,
    clean: false,
    format: ['cjs', 'esm'],
    entry: { database: 'src/database.ts' },
  },
  // Workflows contain server code (the replay engine and the route), so they stay out of the main entry.
  {
    ...tsupDefaults,
    clean: false,
    format: ['cjs', 'esm'],
    entry: { workflows: 'src/workflows/index.ts' },
  },
  // The flag evaluator runs in any runtime with Web Crypto. It stays out of the main entry, and has no IIFE build.
  {
    ...tsupDefaults,
    clean: false,
    format: ['cjs', 'esm'],
    entry: { 'flags/evaluator': 'src/flags/evaluator.ts' },
    // Bundlers for the web treat `node:crypto` as a Node.js built-in, but look for a package called `crypto`.
    removeNodeProtocol: false,
  },
  // Reading flags needs a credential, so it is for servers. Bundles for the browser get the second file.
  // Both stay apart from the evaluator, which has to work as a single file.
  {
    ...tsupDefaults,
    clean: false,
    format: ['cjs', 'esm'],
    entry: { 'flags/index': 'src/flags/index.ts', 'flags/browser': 'src/flags/browser.ts' },
    removeNodeProtocol: false,
  },
  // Client components, which need the optional `react` peer.
  {
    ...tsupDefaults,
    clean: false,
    format: ['cjs', 'esm'],
    entry: { 'flags/react': 'src/flags/react.ts' },
  },
  // Reads flags in a browser without a server. It needs nothing but `fetch`.
  {
    ...tsupDefaults,
    clean: false,
    format: ['cjs', 'esm'],
    entry: { 'flags/client': 'src/flags/live-entry.ts' },
  },
  // The provider for OpenFeature, which needs the optional `@openfeature/server-sdk` peer.
  {
    ...tsupDefaults,
    clean: false,
    format: ['cjs', 'esm'],
    entry: { 'flags/openfeature': 'src/flags/openfeature.ts' },
  },
];
