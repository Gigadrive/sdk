# CLI Package — AGENTS.md

This package is the `gigadrive` CLI tool, built entirely with **Effect-TS** 4
and its built-in **`effect/cli`** module. Every side effect — HTTP requests, file I/O, OAuth flows,
process execution — flows through the Effect runtime for end-to-end type safety,
structured error handling, and composable dependency injection.

## Quick Reference

```text
packages/cli/
  src/
    index.ts                    # Entry point — answers `--version`, else loads main.ts
    main.ts                     # CLI wiring, layer composition, one-line error reporting
    domain.ts                   # Branded types + domain schemas
    errors.ts                   # All error types (Schema.TaggedError)
    services/
      oauth-config.ts           # OAuthConfigService — OIDC discovery + env config
      auth-storage.ts           # AuthStorageService — ~/.gigadrive/auth.json persistence
      auth.ts                   # AuthService — login, logout, token refresh, user info
      api-client.ts             # ApiClientService — shared @gigadrive/sdk client factory
      project-config.ts         # ProjectConfigService — gigadrive.ts/yaml/json resolution
      project-link.ts           # ProjectLinkService — .gigadrive/project.json (app link)
      package-manager.ts        # PackageManagerService — detect npm/yarn/pnpm/bun
      archive.ts                # ArchiveService — zip archive creation
      deployment-api.ts         # DeploymentApiService — deployment flow over ApiClientService
      env-file.ts               # EnvFileService — write .env files (0600) + .gitignore
      dev-credentials-store.ts  # DevCredentialsStore — ~/.gigadrive/dev-keys.json (app→key id)
      local-credentials.ts      # LocalCredentialsService — provision/rotate local-dev API keys
    lib/
      dotenv.ts                 # .env serialize/parse helpers (pure)
      domain-output.ts          # custom domain state labels + DNS record table (pure)
      microvm.ts                # microVM cp targets, tables, exit codes, StdinBatcher (pure)
      microvm-session.ts        # attachCommand: stream a remote command, forward stdin/resizes
      argv.ts                   # normalizeArgv: hoist --log-level, read its value (pure)
      progress.ts               # progress line on stderr for long waits
    commands/
      login/index.ts            # `gigadrive login`
      logout/index.ts           # `gigadrive logout`
      whoami/index.ts           # `gigadrive whoami`
      link/index.ts             # `gigadrive link` / `gigadrive unlink`
      apps/index.ts             # `gigadrive apps list|create`
      env/index.ts              # `gigadrive env list|set|rm|pull|environments`
      setup/index.ts            # `gigadrive setup` (link + pull + provision credentials)
      deployments/index.ts      # `gigadrive deployments list|inspect`
      domains/index.ts          # `gigadrive domains list|add|update|claim|inspect|check|rm|owners`
      logs/index.ts             # `gigadrive logs` (requests + runtime stdout/stderr)
      queues/index.ts           # `gigadrive queues list|messages|dead-letters|redrive`
      workflows/index.ts        # `gigadrive workflows list|runs|get|start|cancel|retry|event`
      ai/index.ts               # `gigadrive ai usage|budgets|policies|models|chat`
      microvms/index.ts         # `gigadrive microvms|vm create|ls|get|exec|shell|cp|stop|rm|extend|pause|resume|snapshot|snapshots|fork|images`
      build/index.ts            # `gigadrive build`
      debug/index.ts            # `gigadrive debug` (parent)
      debug/config/index.ts     # `gigadrive debug config`
      platform/index.ts         # `gigadrive platform` (parent)
      platform/deploy/index.ts  # `gigadrive deploy` / `gigadrive platform deploy`
```

Every command that talks to the Gigadrive Network API obtains its client from
**`ApiClientService`** — `getClient` for a raw `GigadriveClient` (used for
streaming, e.g. `ai chat --stream`), or `request(fn)` to run an SDK call and map
failures to a tagged `ApiRequestError`. `DeploymentApiService` is a thin wrapper
over `ApiClientService` that keeps deployment-specific errors. Resource commands
resolve their target application/organization from `ProjectLinkService`
(`.gigadrive/project.json`), overridable with `--app` / `--org`. `gigadrive
deploy` creates and links an application automatically when the current
directory is unlinked, selecting the sole organization or prompting when the
actor has multiple organizations.

## Architecture Overview

### Effect-TS Fundamentals

The CLI is structured around these Effect concepts:

| Concept                                 | Usage                                                                |
| --------------------------------------- | -------------------------------------------------------------------- |
| `Context.Service`                       | All business logic lives in service classes with a `Default` layer   |
| `Schema.TaggedError`                    | Every distinct failure has its own error type in `errors.ts`         |
| `Schema.brand`                          | Entity IDs (`DeploymentId`, `ApplicationId`, `UploadId`) are branded |
| `Config.*`                              | Environment variables are read via `Config.String()` with defaults   |
| `Effect.log`                            | All logging uses structured `Effect.log` (no `console.log`)          |
| `Layer.mergeAll` + `Layer.provideMerge` | Services are composed at the app root                                |
| `effect/cli` `Command`                  | CLI commands use `Command.make` with typed arguments and flags       |

### Dependency Graph

```text
AuthService
  ├── OAuthConfigService (OIDC discovery, env config)
  └── AuthStorageService (file-based token persistence)

ApiClientService         (requires AuthService — builds an authenticated @gigadrive/sdk client)
DeploymentApiService     (requires ApiClientService — deployment flow + deployment errors)
ProjectConfigService     (standalone — wraps @gigadrive/network-config)
ProjectLinkService       (standalone — reads/writes .gigadrive/project.json)
PackageManagerService    (standalone — detects npm/yarn/pnpm/bun)
ArchiveService           (standalone — zip creation with ignore rules)
```

All layers are composed flat in `src/main.ts`. `DeploymentApiService.Default`
already provides `ApiClientService.Default` (see "Layer Composition" below), so
both layers only need `BaseServices` for the transitive `AuthService`
requirement:

```ts
const BaseServices = Layer.mergeAll(
  OAuthConfigService.Default,
  AuthStorageService.Default,
  PackageManagerService.Default,
  ArchiveService.Default,
  NetworkConfigLive,
  ProjectConfigService.Default,
  ProjectLinkService.Default
).pipe(Layer.provideMerge(AuthService.Default));

const ApiClientLive = Layer.provide(ApiClientService.Default, BaseServices);
// DeploymentApiService.Default already provides ApiClientService, so
// DeploymentApiLive only needs BaseServices (for AuthService).
const DeploymentApiLive = Layer.provide(DeploymentApiService.Default, BaseServices);

const ServicesLive = Layer.mergeAll(BaseServices, ApiClientLive, DeploymentApiLive);
const AppLive = Layer.mergeAll(ServicesLive, PresenterLive).pipe(Layer.provideMerge(NodeServices.layer));
```

## Startup Time and Error Output

- `src/index.ts` answers `--version` without loading anything else; every other
  command loads `src/main.ts` through a dynamic import (tsup `splitting: true`).
- Import `@effect/platform-node` through its subpaths (`/NodeServices`,
  `/NodeRuntime`). The package root also loads the HTTP server, sockets and
  workers, about half a second the CLI never uses.
- The OIDC discovery document is cached on disk for its HTTP cache lifetime (24
  hours without cache headers); access tokens are refreshed 30 seconds before
  they expire, and `ApiClientService` puts a current token on every request, so
  long commands survive a refresh.
- Commands print their own one-line errors with a next step (see
  `errorMessage` in `commands/microvms`). `main.ts` prints one line only for a
  failure nobody explained, and the full cause with stack traces only at
  `--log-level debug`. The default log level is `Warn` (provided as
  `References.MinimumLogLevel`; the parser's built-in `--log-level` overrides it
  for the command); use `Effect.logDebug` for progress chatter. The parser reads
  `--opt=value` and global flags anywhere itself; `normalizeArgv` only hoists
  `--log-level` so `main.ts` knows the level before the command runs.
- Parse errors print only the error and a `--help` hint on stderr (the custom
  `PresenterLive` in `main.ts`), and `--version` prints only the version.

## Best Practices Enforced in This Package

### 1. Services: Always Use `Context.Service`

```ts
// CORRECT — Context.Service with a `Default` layer
export class MyService extends Context.Service<MyService>()('MyService', {
  make: Effect.gen(function* () {
    const other = yield* OtherService;
    const myMethod = Effect.gen(function* () {
      /* ... */
    });
    return { myMethod };
  }),
}) {
  static readonly DefaultWithoutDependencies = Layer.effect(this, this.make);
  static readonly Default = this.DefaultWithoutDependencies.pipe(Layer.provide([OtherService.Default]));
}

// WRONG — singleton class instance
export const myService = new MyService();
```

A service without dependencies only defines
`static readonly Default = Layer.effect(this, this.make)`. Services have no
static accessors: yield the service (`const my = yield* MyService`) or use
`MyService.use((my) => my.myMethod)`. In tests, build a stub with
`Layer.succeed(MyService, MyService.of({ ... }))` instead of casting an object.
The service's shape type is `MyService['Service']`.

### 2. Errors: Always Use `Schema.TaggedError`

Every distinct failure reason gets its own error type. Never use generic errors.

```ts
// CORRECT — specific, descriptive error types
export class ConfigNotFoundError extends Schema.TaggedError<ConfigNotFoundError>()('ConfigNotFoundError', {
  message: Schema.String,
  directory: Schema.String,
}) {}

// WRONG — generic error
throw new Error('Config not found');
```

All error types live in `src/errors.ts`. Error handling uses `catchTag`/`catchTags`:

```ts
yield *
  effect.pipe(
    Effect.catchTags({
      ConfigNotFoundError: (err) => Console.error(err.message),
      ConfigParseError: (err) => Console.error(`Parse error: ${err.message}`),
    })
  );
```

### 3. Branded Types for Entity IDs

```ts
export const DeploymentId = Schema.String.pipe(Schema.brand('@Gigadrive/DeploymentId'));
export type DeploymentId = Schema.Schema.Type<typeof DeploymentId>;
```

This prevents accidentally passing an `ApplicationId` where a `DeploymentId` is
expected. All entity IDs are defined in `src/domain.ts`.

### 4. Config: Use `Config.*` Instead of `process.env`

```ts
// CORRECT — validated, typed config
const ApiBaseUrl = Config.String('GIGADRIVE_API_BASE_URL').pipe(Config.withDefault('http://localhost:3000'));

// WRONG — direct env access
const url = process.env.GIGADRIVE_API_BASE_URL;
```

### 5. Logging: Use `Effect.log` Instead of `console.log`

```ts
// CORRECT — structured logging through Effect
yield * Effect.log('Creating deployment', { applicationId, region });
yield * Effect.logWarning('Deprecated config option used');

// WRONG — direct console output
console.log('Creating deployment');
```

For user-facing output in command handlers, use `Console.log` / `Console.error`
from `effect` (these are Effect-aware).

### 6. CLI Commands with `effect/cli`

Commands are defined with `Command.make` from `effect/cli`, with `Argument.*`
for positional arguments and `Flag.*` for options:

```ts
import { Console, Effect } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';

const name = Argument.String('name').pipe(Argument.withDescription('Name to use'));
const verbose = Flag.Boolean('verbose').pipe(
  Flag.withAlias('V'),
  Flag.withDescription('Print more output'),
  // A `Flag.Boolean` without a default fails when it is omitted.
  Flag.withDefault(false)
);
const org = Flag.String('org').pipe(Flag.withAlias('o'), Flag.optional); // Option<string>
const ports = Flag.String('port').pipe(Flag.atLeast(0)); // repeatable: ReadonlyArray<string>

export const myCommand = Command.make('my-command', { name, verbose, org, ports }, ({ name, verbose }) =>
  Effect.gen(function* () {
    const service = yield* MyService;
    yield* service.doSomething;
    yield* Console.log('Done!');
  }).pipe(
    Effect.catchTags({
      MyError: (err) => Console.error(err.message),
    })
  )
);
```

Prompts use `Prompt.Select` / `Prompt.Confirm` with `Prompt.run`; a cancelled
prompt fails with `QuitError`, which commands catch to print "Cancelled.".

Subcommands are composed with `Command.withSubcommands`:

```ts
const parentCommand = Command.make('parent', {}, () => Effect.void).pipe(
  Command.withSubcommands([childCommand1, childCommand2])
);
```

### 7. Layer Composition

- Use `Layer.mergeAll` for same-level, independent services
- Use `Layer.provideMerge` when one layer depends on another
- Provide a service's own dependencies in its `Default` layer, not at usage sites
- Compose all layers at the app root in `src/main.ts`

```ts
// CORRECT — dependencies provided by the service's Default layer
export class AuthService extends Context.Service<AuthService>()('AuthService', {
  make: Effect.gen(function* () {
    // ...
  }),
}) {
  static readonly DefaultWithoutDependencies = Layer.effect(this, this.make);
  static readonly Default = this.DefaultWithoutDependencies.pipe(
    Layer.provide([OAuthConfigService.Default, AuthStorageService.Default])
  );
}

// WRONG — providing layers at every call site
yield * myEffect.pipe(Effect.provide(AuthService.Default));
```

### 8. Effect.fn vs Plain Effect.gen

Use `Effect.fn("name")` for **service methods that take arguments** — it provides
automatic tracing with span names:

```ts
const detect = Effect.fn('PackageManagerService.detect')(function* (cwd: string) {
  yield* Effect.annotateCurrentSpan('cwd', cwd);
  // ...
});
```

Use plain `Effect.gen` for **service methods that take no arguments** — they
become plain Effects that can be `yield*`-ed directly:

```ts
const login = Effect.gen(function* () {
  // ...
});
```

### 9. Option Handling

Use `Option.match` with explicit handlers for both cases:

```ts
// CORRECT
yield *
  Option.match(stored, {
    onNone: () => Effect.fail(new TokenRefreshError({ message: 'No refresh token' })),
    onSome: (data) => Effect.succeed(data),
  });

// WRONG
const data = Option.getOrThrow(stored);
```

## Anti-Patterns (Forbidden)

| Pattern                               | Replacement                                      |
| ------------------------------------- | ------------------------------------------------ |
| `console.log(...)`                    | `Effect.log(...)` or `Console.log(...)`          |
| `process.env.X`                       | `Config.String('X')`                             |
| `throw new Error(...)`                | `Effect.fail(new SpecificError(...))`            |
| `Effect.runSync(...)` inside services | Keep everything in the Effect pipeline           |
| `catchAll(() => generic)`             | `catchTag`/`catchTags` for specific handling     |
| `null`/`undefined` in domain types    | `Option<T>`                                      |
| Singleton class instances             | `Context.Service` with layers                    |
| `process.exit(1)` in handlers         | `Effect.fail(...)` — let the runtime handle exit |

## Adding a New Command

1. Create `src/commands/<name>/index.ts`
2. Define the command with `Command.make`:
   ```ts
   export const myCommand = Command.make('my-command', {/* args/options */}, (config) =>
     Effect.gen(function* () {
       // command handler
     }).pipe(Effect.catchTags({/* error handlers */}))
   );
   ```
3. Register it in `src/main.ts` via `Command.withSubcommands`
4. If your command needs a new service, create it in `src/services/`

## Adding a New Service

1. Create `src/services/<name>.ts`
2. Define the service with `Context.Service`:
   ```ts
   export class MyService extends Context.Service<MyService>()('MyService', {
     make: Effect.gen(function* () {
       // ...
       return { method1, method2 };
     }),
   }) {
     static readonly DefaultWithoutDependencies = Layer.effect(this, this.make);
     static readonly Default = this.DefaultWithoutDependencies.pipe(Layer.provide([/* other services */]));
   }
   ```
3. Add any new error types to `src/errors.ts`
4. Add any new domain types/schemas to `src/domain.ts`
5. Add `MyService.Default` to the layer composition in `src/main.ts`

## Adding a New Error Type

1. Add to `src/errors.ts`:
   ```ts
   export class MySpecificError extends Schema.TaggedError<MySpecificError>()('MySpecificError', {
     message: Schema.String /* additional fields */,
   }) {}
   ```
2. Handle it with `catchTag`/`catchTags` in the appropriate command handler
3. Keep errors **specific** — prefer `UserNotFoundError` over `NotFoundError`

## Environment Variables

| Variable                             | Default                         | Description                                                                                       |
| ------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GIGADRIVE_NETWORK_OAUTH_ISSUER_URL` | `https://idp.gigadrive.de`      | OIDC issuer URL                                                                                   |
| `GIGADRIVE_NETWORK_OAUTH_CLIENT_ID`  | `0195c11c-…000001` (seeded CLI) | First-party CLI OAuth client ID. Default matches the seeded dev client; override per environment. |
| `GIGADRIVE_API_BASE_URL`             | `https://api.gigadrive.network` | Gigadrive Network API base URL (used by `ApiClientService`)                                       |
| `GIGADRIVE_CACHE_DIR`                | `~/.gigadrive`                  | Where the OIDC discovery document is cached (`oidc-discovery.json`)                               |

All read via `Config.String()` with defaults — never accessed via `process.env`.

## Build & Test

```bash
pnpm build --filter gigadrive    # Build with tsup
pnpm lint                        # ESLint check
pnpm format                      # Prettier check
pnpm test                        # Run all tests
```

## Effect Language Server

The `@effect/language-service` plugin is configured in `tsconfig.json`. It
provides Effect-specific diagnostics, hover info, and refactors. Ensure your
editor uses the workspace TypeScript version:

- **VSCode**: F1 -> "TypeScript: Select TypeScript Version" -> "Use Workspace Version"
- **JetBrains**: Settings -> Languages & Frameworks -> TypeScript -> Use workspace version
