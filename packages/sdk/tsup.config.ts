import { index, tsupDefaults } from '@local/tsup';

const existingExternal = Array.isArray(index.external) ? index.external : [];

export default [
  {
    ...index,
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
];
