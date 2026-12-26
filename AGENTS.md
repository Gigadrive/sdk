# AGENTS.md

This is the Gigadrive SDK monorepo — a pnpm workspace containing the CLI, shared
libraries, UI components, and build utilities for the Gigadrive Network cloud platform.

## Repository Structure

```
packages/sdk              @gigadrive/sdk                Core SDK (API client, queues, workflows)
packages/workflow-world   @gigadrive/workflow-world     Runs Workflow SDK (`workflow`) apps on Gigadrive Network
packages/commons          @gigadrive/commons            Shared utilities (encryption, hashing, formatting)
packages/network-config   @gigadrive/network-config     Config parsing for deployments
packages/build-utils      @gigadrive/build-utils        Build utilities (exec, file downloads, globs)
packages/cli              gigadrive                     CLI tool (Commander-based, aliases: gigadrive / gn)
packages/harmony          @gigadrive/harmony            React UI component library (Radix + Tailwind)
local/tsup                @local/tsup                   Shared tsup build configs (private)
```

## Prerequisites

- Node.js v22 (see `.nvmrc`)
- pnpm 10.28+ (corepack-managed)

## Build / Lint / Test Commands

```bash
# Build
pnpm build                # Build all packages (via Turborepo)
pnpm build:no-cache       # Build without Turbo cache
pnpm clean                # Remove all dist directories

# Lint, Format & Type Check
pnpm lint                 # ESLint check
pnpm lint:fix             # ESLint autofix
pnpm format               # Prettier check
pnpm format:fix           # Prettier autofix
pnpm typecheck            # TypeScript type check (via Turborepo)

# Test (Vitest)
pnpm test                 # Run all tests once
pnpm test:watch           # Run in watch mode
pnpm test:coverage        # Run with Istanbul coverage

# Run a single test file
pnpm vitest run packages/commons/src/deep-merge.test.ts

# Run a single test by name
pnpm vitest run -t "should merge two objects correctly"

# Run all tests in one package
pnpm vitest run packages/commons/
```

**CI runs four parallel checks on every PR:** `pnpm test`, `pnpm lint`, `pnpm format`, `pnpm typecheck`.
All four must pass.

## Test Conventions

- **Framework:** Vitest (v3) with Istanbul coverage.
- **File naming:** `<name>.test.ts` co-located next to the source file.
- **Imports:** Use explicit imports from `vitest`:
  ```ts
  import { describe, expect, it } from 'vitest';
  ```
- **Structure:** `describe` blocks with `it` assertions and clear descriptive names.
- **Test files are excluded from ESLint** — no lint rules apply to `*.test.ts`.

## Code Style

### Formatting (Prettier)

- 2-space indentation, no tabs
- Single quotes
- 120 character print width
- ES5 trailing commas
- Imports are auto-sorted by `prettier-plugin-organize-imports`
- Tailwind classes are auto-sorted by `prettier-plugin-tailwindcss`

### TypeScript

- **Strict mode** is enabled (`strict: true`).
- Target: ES2022, module: ES2022, moduleResolution: bundler.
- Use `type` imports for type-only imports: `import type { Foo } from './foo'`.
- Prefer `as const` assertions for literal arrays that derive union types.
- Use generics where appropriate for reusable utilities.
- Interfaces for larger object shapes; inline `type` aliases for small types.

### Naming Conventions

| Element             | Convention       | Example                        |
| ------------------- | ---------------- | ------------------------------ |
| Files               | kebab-case       | `deep-merge.ts`                |
| Functions/variables | camelCase        | `deepMerge`, `resultBuffer`    |
| Types/interfaces    | PascalCase       | `CommandInput`, `RegionConfig` |
| Constants           | UPPER_SNAKE_CASE | `AVAILABLE_REGIONS`            |
| Test files          | kebab-case       | `deep-merge.test.ts`           |
| React components    | PascalCase       | `AlertDialog`, `Button`        |
| Component files     | kebab-case       | `alert-dialog.tsx`             |

### Imports

- Relative imports within a package: `import { deepMerge } from './deep-merge'`
- Cross-package imports: `import { ... } from '@gigadrive/commons'`
- Local utilities: `import { index } from '@local/tsup'`
- Node.js built-ins: prefer `node:` prefix in new code (`import fs from 'node:fs'`)
- Import order is auto-managed by Prettier — do not manually organize.

### Functions

- Small utility functions: arrow syntax (`export const fn = (...) => { }`)
- Larger/async functions: declaration syntax (`export async function fn(...) { }`)
- Document exported functions with JSDoc (`@param`, `@returns`, `@example`).

### Error Handling

- Guard clauses with early `throw new Error(...)` for invalid inputs.
- Catch unknown errors safely:
  ```ts
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
  }
  ```
- Use bare `catch { }` (no variable) only when re-throwing with a custom message.
- In Promise constructors: `reject(new Error(...))`.

### Exports

- Each package has a barrel `index.ts` that re-exports everything:
  ```ts
  export * from './deep-merge';
  export * from './format-bytes';
  ```
- Packages output dual CJS (`.js`) + ESM (`.mjs`) via tsup with conditional exports.

### Personal Data

Never use real email addresses or real names anywhere in this repository's code —
including tests, fixtures, stories, demo pages, and generated assets (screenshots
count: regenerate them if their source contained real data). Use neutral
placeholders instead, e.g. `you@example.com`, `jane@example.com`, "Jane Doe".

## Package Build Configuration

Most packages use a shared tsup config from `@local/tsup`:

```ts
import { index } from '@local/tsup';
export default index;
```

This outputs CJS, ESM, and IIFE formats with declarations, sourcemaps, and all
dependencies marked as external.

The `harmony` UI library uses Rslib instead (unbundled ESM + CJS with DTS).

## Versioning & Publishing

- Uses **Changesets** for versioning. Add a changeset via `pnpm changeset`.
- Publishing is automated via GitHub Actions on push to `main`.
- Turbo remote caching is enabled in CI.

## ESLint Notes

- ESLint v9 flat config (`eslint.config.js`).
- Type-checked rules from `typescript-eslint` are enabled for `.ts`/`.tsx`.
- Several `@typescript-eslint/no-unsafe-*` rules are intentionally disabled.
- Test files (`*.test.ts`, `*.test.tsx`) are **excluded** from linting entirely.
- React: `react-in-jsx-scope` is off (JSX transform handles it).

## Design Decisions

### Effect in network-config (detection module)

The `detection/` module in `@gigadrive/network-config` uses **Effect** with `@effect/platform`:

- Functions return `Effect.Effect<T, E, R>` — not Promises
- File I/O uses `FileSystem.FileSystem` from `@effect/platform` (not `node:fs` directly)
- Errors use `Schema.TaggedError` (e.g. `ManifestReadError`, `FrameworkNotDetectedError`)
- Named functions use `Effect.fn("name")` for tracing/observability
- The CLI provides `NodeContext.layer` which fulfills the `FileSystem` requirement
- Third-party consumers must provide a FileSystem layer (e.g. `NodeContext.layer`)

### Framework auto-detection

The detection module in `packages/network-config/src/detection/` auto-detects web frameworks:

- Framework definitions are pure data objects in `detection/frameworks/`
- Detection is language-aware: checks `package.json` for Node, `composer.json` for PHP
- `postProcessConfig()` in `parse-config.ts` applies Vercel Build Output v3 and must be
  called on both file-parsed and auto-detected configs
- When a user config exists alongside a detected framework, framework defaults fill gaps
  (user config always takes precedence)

## Cursor Cloud specific instructions

The startup update script runs `pnpm install`; dependencies are ready on boot. Standard
commands live in the sections above (`pnpm build|lint|format|typecheck|test`). Notes below
are the non-obvious gotchas discovered when running this repo end to end.

- **Build before test / typecheck / running the CLI.** Workspace packages resolve
  cross-package imports through their `dist/` outputs (see the `exports` maps), so a fresh
  checkout must run `pnpm build` first. Without it, `pnpm test` fails with e.g.
  `Failed to resolve entry for package "@gigadrive/build-utils"` and `pnpm typecheck`
  (`dependsOn: ^build`) is unreliable. This is the single most common setup gotcha here.
- **CLI (`gigadrive` / `gn`).** After `pnpm build`, run it directly with
  `node packages/cli/dist/index.mjs <command>` (e.g. `--help`, `--version`,
  `debug config`). `pnpm --filter gigadrive dev` just rebuilds then runs `dist/index.mjs`.
  `debug config` auto-detects the framework of the current working directory — a quick
  no-auth smoke test. Commands that hit the Gigadrive API/OAuth need network + credentials.
- **Harmony Storybook (the GUI app).** `pnpm --filter @gigadrive/harmony storybook` serves
  the dev server on port 6006 (`--host 0.0.0.0`). Caveat: the Vite dev preview iframe serves
  unbundled ESM modules and fires hundreds of concurrent requests, which can exhaust a
  headless/constrained browser's connection pool (`net::ERR_INSUFFICIENT_RESOURCES`, blank
  canvas, or an "Aw Snap" tab crash) even though the server itself is healthy. To view
  components reliably in such a browser, build a static Storybook with
  `pnpm --filter @gigadrive/harmony storybook:build` and serve `packages/harmony/storybook-static`
  (e.g. `python3 -m http.server 6007` from that dir) — the bundled chunks load fine.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
