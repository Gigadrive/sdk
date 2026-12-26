# @gigadrive/network-config

## 6.4.0

### Minor Changes

- Limit how many HTTP requests one copy of a function takes at once with `http_max_concurrency` (1 to 32), and set how long a request may wait for a free slot with `http_max_wait` (1 to 30 seconds). Both are optional and work for entries of `functions` and for container functions in `containers`. Without them, nothing changes: the platform defaults apply. They take effect with a new deployment, once Gigadrive Network supports them. ([#715](https://github.com/Gigadrive/sdk/pull/715))

## 6.3.0

### Minor Changes

- Declare the route that serves a deployment's background workflows as `services.workflows` in `gigadrive.yaml`. The path defaults to `/api/workflows`. ([#708](https://github.com/Gigadrive/sdk/pull/708))

## 6.2.1

### Patch Changes

- Accept the `dynamic` compute classification that Next.js 16.5 emits for prerenders, so build and prerender manifests with dynamic prerenders parse instead of being rejected. ([#702](https://github.com/Gigadrive/sdk/pull/702))

## 6.2.0

### Minor Changes

- Accept the `node-26` runtime, which runs Node.js 26 on Gigadrive Network. ([#699](https://github.com/Gigadrive/sdk/pull/699))

## 6.1.0

### Minor Changes

- The Astro preset now follows the build output instead of always expecting a server build: ([#680](https://github.com/Gigadrive/sdk/pull/680))

  - A static build (Astro's default `output: 'static'`, no `dist/server/entry.mjs`) deploys `dist` as static assets with no function. Each `about/index.html` answers `/about` and `/about/`, and a page built with `build.format: 'file'` (`about.html`) answers `/about`. Before, the deployment failed with `Entrypoint "dist/server/entry.mjs" does not exist`. Before the build, a project without `@astrojs/node` is planned as static. A `dist` that holds other server output (`dist/server` with a renamed `build.serverEntry`, a server directory renamed by `build.server`, any server `.mjs` module, or `dist/_worker.js`) is never published as a static site; a hashed Vite asset (`_astro/pdf.worker.min.[hash].mjs`), an `.mjs` copied from `public/` or one built by an endpoint is no server output, and neither is a page at `/server`.
  - A server build with prerendered pages (`@astrojs/node` with `output: 'server'`, or `output: 'static'` with pages that set `prerender = false`) publishes each prerendered page at the URL Astro links to (`/`, `/about/` for `about/index.html`, `/about` for `about.html` in a `build.format: 'file'` build), ahead of the catch-all function route. A file copied from `public/` or built by an endpoint (`legacy.html.ts`, `legacy/index.html.ts`), and in a directory-format build any `.html` file that is not an index, keeps its literal path. The format is told from the output, not from `astro.config.*`, so a `build.format: 'preserve'` site with nested index pages keeps the `.html` URL for its other pages. Before, every prerendered page except exact file paths answered 404. The prerendered HTML is also packaged with the function, so the `@astrojs/node` server answers the other spelling of a page and applies the site's `trailingSlash` redirects. With the adapter's `staticHeaders` option, the pages stay with the server, which sends them with the headers in `dist/_headers.json` (packaged too), such as their Content-Security-Policy. The server finds that file where the function runs from Astro 7.5 and `@astrojs/node` 11.2 on; older Astro versions record the build machine's absolute output path.

  `postProcessConfig` and `parseConfig` take a new `{ buildPending: true }` option for a source checkout whose build has not run yet: a config with build commands that resolves to nothing deployable then warns instead of failing, because the build will produce its output.

## 6.0.1

### Patch Changes

- The Next.js cache handlers no longer serve an entry when its tag lookup fails. A tag-state request that answers with an error status, a body that is not JSON, or no answer at all now reads as "invalidated", so the entry is a cache miss and the page or `use cache` function renders again. Before, such a failure read as "never revalidated", and an entry invalidated by `revalidateTag` stayed in use for as long as the lookup kept failing. A successful answer without times still reads as never revalidated. ([#679](https://github.com/Gigadrive/sdk/pull/679))

## 6.0.0

### Major Changes

- Move to Effect 4. ([#665](https://github.com/Gigadrive/sdk/pull/665))

  `@gigadrive/network-config` now has a peer dependency on `effect@^4.2.0` and no longer depends on `@effect/platform`. The package root and the `nextjs-adapter` entry load `effect` when they are imported, so every consumer of them, including Next.js builds that use the adapter, needs Effect 4 installed. Effect 4 ships only ES modules, so the CommonJS builds rely on `require()` of ES modules and need Node.js `^20.19.0 || >=22.12.0`. Programs that use its Effect APIs must run on Effect 4:

  - `FileSystem` and `Path` come from `effect`. Provide them with `NodeServices.layer` from `@effect/platform-node@^4`.
  - `ConfigModuleLoader`, `RawConfigReader`, `SchemaValidator`, `V4ConfigParser` and `VercelBuildOutputParser` are `Context.Service` classes. Their `Default` layers (and `RawConfigReader.DefaultWithoutDependencies`) and `NetworkConfigLive` keep their names. The static accessors are gone: write `V4ConfigParser.use((parser) => parser.parse(config, folder))` instead of `V4ConfigParser.parse(config, folder)`.
  - The exported schemas are Effect 4 schemas. Struct and record fields that were mutable stay mutable.
  - Manifest parsers keep keys they do not declare, as before.

  The `gigadrive` CLI runs on Effect 4's built-in CLI module. Commands, flags, aliases and defaults are unchanged. What you may notice:

  - Help output uses the Effect 4 layout: a command's help lists its subcommands by name and description.
  - Parse errors are worded differently and end with a `--help` hint. An unknown subcommand suggests the closest match.
  - `-v` at the top level prints the version, and every boolean flag also accepts `--no-<flag>`.
  - An environment variable set to an empty string, such as `GIGADRIVE_API_BASE_URL=`, now counts as unset, so the default applies.
  - The CLI needs Node.js 22.19 or later.

## 5.9.0

### Minor Changes

- Add SQLite databases: ([#662](https://github.com/Gigadrive/sdk/pull/662))

  - `gigadrive.yaml` accepts databases under `services`, either as a list (`- type: database`, with an optional `name` that defaults to `main` and an optional `engine: sqlite`) or, next to storage buckets and queues, as `services.databases` keyed by name. Each declared name becomes one `{ type: 'database', name, engine: 'sqlite' }` entry in the normalized config. Names must match `^[a-z][a-z0-9-]{0,62}$` and be unique.
  - `services.redis` and `services.postgres` now fail validation with a "not available yet" message instead of being accepted without effect. They are kept in the TypeScript types as deprecated.
  - `@gigadrive/sdk/database` exports `database(name?)`, which returns a `@libsql/client` client from `GIGADRIVE_DATABASE_<NAME>_URL` and `GIGADRIVE_DATABASE_<NAME>_TOKEN`. Without a name it uses the `main` database and falls back to `LIBSQL_URL` and `LIBSQL_AUTH_TOKEN`. `@libsql/client` is an optional peer dependency that only this entry point needs.

## 5.8.0

### Minor Changes

- Support cron jobs for Next.js apps in the shape Vercel uses. A Next.js project's `vercel.json` `crons` list is now read during detection, and `gigadrive.yaml` accepts a top-level `crons` list with the same `path` and `schedule` entries. The config file's list replaces the one in `vercel.json` when it is set, even to an empty list, and declaring cron jobs keeps the Next.js integration on. ([#652](https://github.com/Gigadrive/sdk/pull/652))

  The normalized config carries the result as `crons`. A schedule must be a five-field cron expression evaluated in UTC, and a path must start with `/`. Invalid entries in `gigadrive.yaml` are config errors; invalid entries in `vercel.json`, which deployments did not read before, are skipped with a warning. Cron jobs are kept only when one function serves every path, such as a Next.js server, so a static export skips them with a warning.

- Record each Next.js route's own `maxDuration` and `preferredRegion` in `.gigadrive/nextjs.json`. The build adapter now writes `server.routes`, a table keyed by the pathname of every route output, next to the server-wide `server.maxDuration`. A route that sets no segment config is listed with an empty entry, so a platform can give it the default duration instead of the longest limit of another route. ([#651](https://github.com/Gigadrive/sdk/pull/651))

  The standalone server's duration now also covers the platform default when any route sets no `maxDuration`. Before, an app whose only configured route set a limit below the default held every other route to that shorter limit.

## 5.7.0

### Minor Changes

- Publish a Next.js static export from a custom `distDir`. Next writes `output: 'export'` to that directory instead of `out`, so a deployment published only the stale or missing `out` folder. The adapter now records the export directory in `.gigadrive/nextjs.json`. ([#649](https://github.com/Gigadrive/sdk/pull/649))

  Serve standalone builds of Next.js 15.3 and older, which cannot load the build adapter. Detection now finds the standalone server without an adapter manifest and publishes `.next/static` and `public` next to it, as it does for Next.js 15.4 and 15.5.

## 5.6.0

### Minor Changes

- Keep the Next.js integration when a project also has a config file. Merging a `gigadrive.yaml` with the detected Next.js build dropped the framework metadata, image policy and shared artifacts, so any config file silently turned off Next.js routing, prerendering and image optimization. They are now kept as long as the config file declares no functions of its own. The config file's routes run before the Next.js server's catch-all, its environment variables and regions still apply, and its `images` policy wins when set. Declaring functions still turns the integration off, now with a build warning saying so, and `assets` declared next to a kept Next.js build are ignored with a warning. A config file's `images` policy is now also kept next to frameworks without one. ([#647](https://github.com/Gigadrive/sdk/pull/647))

## 5.5.5

### Patch Changes

- Encode Next.js images at quality 75 by default, like Next.js itself. The image loader sent no quality when an image set none, so the optimizer used its own higher default and images were about 40% larger than on Vercel. The quality is now the requested one or 75, snapped to the closest value in `images.qualities` when the app restricts them. ([`369b93e`](https://github.com/Gigadrive/sdk/commit/369b93eb39e9ec0e5c17f7d1a56649f642f37e66))

## 5.5.4

### Patch Changes

- Fix Next.js 15 builds and static export URLs. ([#643](https://github.com/Gigadrive/sdk/pull/643))

  - Next.js 15 loads the build adapter with an older contract: `modifyConfig(config)` without a context and `onBuildComplete({ routes, outputs })` without the project or config. The adapter destructured the missing context, so every Next.js 15 build failed with "Cannot destructure property 'phase' of 'undefined'". Next.js 15 builds now get standalone output and the legacy manifest, rebuilt from the config Next.js loaded.
  - A static export built with `trailingSlash: false`, the default, writes `about.html`. Pages are now published at `/about`, the URL Next.js links to, instead of `/about.html`.

## 5.5.3

### Patch Changes

- Read a `use cache` entry and the state of its tags in one request. A cache hit in a deployed Next.js app now makes one round trip to the runtime cache instead of two, and falls back to the separate tag lookup when the API answers the entry alone. ([#641](https://github.com/Gigadrive/sdk/pull/641))

## 5.5.2

### Patch Changes

- Report Next.js cache entries at their real age in processes resumed from a snapshot, where Next's monotonic clock falls behind the wall clock and entries would otherwise never go stale. ([#639](https://github.com/Gigadrive/sdk/pull/639))

## 5.5.1

### Patch Changes

- Regenerate Next.js prerenders that ship with a zeroed file timestamp, and record each prerender's runtime cache key in the build manifest so a regenerated page can be found by its Next.js key. ([#637](https://github.com/Gigadrive/sdk/pull/637))

## 5.5.0

### Minor Changes

- Add first-class Ruby support. ([#590](https://github.com/Gigadrive/sdk/pull/590))

  - New runtimes `ruby-40`, `ruby-34` and `ruby-33`, accepted by the v4 config schema. Functions on a Ruby runtime stream responses by default.
  - Framework detection gains the `ruby` language and the `bundler` package manager. Gems are read from `Gemfile.lock` (including transitive gems) or, without a lockfile, from the `Gemfile`. A detected Ruby framework always installs with `bundle install`; a Node framework never installs with Bundler because of a stray Gemfile.
  - New presets: Ruby on Rails (`rails`), Hanami (`hanami`), Sinatra (`sinatra`), Roda (`roda`) and a generic Rack preset (`rack`) run `config.ru` (or a classic Sinatra script) behind a streaming catch-all route and publish `public/` as static assets. Jekyll (`jekyll`) and Bridgetown (`bridgetown`) build static sites. Rails generates `SECRET_KEY_BASE` and precompiles assets when the app uses Propshaft or Sprockets.
  - Ruby presets pick their runtime from `.ruby-version`, `.tool-versions`, the Gemfile `ruby` directive or the `Gemfile.lock` `RUBY VERSION`, defaulting to `ruby-34` (`DEFAULT_RUBY_RUNTIME`). The pure, synchronous `rubyRuntimeFromProjectFiles(readFile)` applies the same rules to file contents the caller supplies, so a build can pick its Ruby exactly as the presets do; `detectRubyRuntime()` runs it over the Effect file system.
  - Static assets of a Ruby project never include dotfiles, Ruby sources, Bundler files or the `vendor/` directory.

## 5.4.0

### Minor Changes

- PHP framework presets pick their runtime from `composer.json` `require.php` instead of always using `php-84`: `php-84` when the constraint allows PHP 8.4, otherwise `php-83` when it allows PHP 8.3 (for example `~8.3.0` or `>=8.1 <8.4`). A missing or unparseable constraint, or one that allows neither, keeps `php-84`. ([#586](https://github.com/Gigadrive/sdk/pull/586))

## 5.3.1

### Patch Changes

- The CakePHP preset defaults `DEBUG=false`. The `config/app_local.php` that `composer install` creates from the example reads `env('DEBUG', true)`, so a deployment without the variable ran in debug mode. ([#582](https://github.com/Gigadrive/sdk/pull/582))

## 5.3.0

### Minor Changes

- Laravel, Symfony and CakePHP presets ask the platform for their application secret (`APP_KEY`, `APP_SECRET`, `SECURITY_SALT`) through the new `generatedSecret()` placeholder, which Gigadrive Network resolves per environment when a function starts. Laravel also defaults `CACHE_STORE=file` and `QUEUE_CONNECTION=sync`, since the skeleton's `database` defaults need a migrated database. ([#580](https://github.com/Gigadrive/sdk/pull/580))

## 5.2.0

### Minor Changes

- Detect CakePHP, CodeIgniter, Laminas MVC, Mezzio, Slim and Yii 2, plus any other Composer project or plain PHP files, so PHP applications deploy without a config file. Each preset serves its document root as static assets, routes everything else to the front controller, and lists the directories the framework writes to at runtime in the new `package.writablePaths` function setting. Laravel and Symfony declare theirs too; Symfony drops its `var` to `/tmp` symlink, which the build rejected, and its shared placeholder `APP_SECRET`. ([#577](https://github.com/Gigadrive/sdk/pull/577))

## 5.1.0

### Minor Changes

- `gigadrive.yaml` now accepts a top-level `containers` map for running Docker images on Gigadrive Network. ([#545](https://github.com/Gigadrive/sdk/pull/545))

  Each entry runs one image, from a registry (`image: redis:7-alpine`) or built from a Dockerfile in the repository (`build: .`, or `build: { context, dockerfile, target, args }`). Optional settings are `port`, `entrypoint`, `command`, `env`, `working_dir`, `user` and `memory`.

  - A container without `sidecar: true` runs as a function. Routes target it with `destination: container:<name>`. It also takes `max_duration`, `streaming` and `schedule`. A project that is nothing but one container function gets a catch-all route.
  - A container with `sidecar: true` runs next to every function instance, inside the same microVM, and answers at `<name>:<port>`. That makes it the place for an adjacent Redis or a search engine. A deployment may declare at most four sidecars, and a sidecar may not use a port the function's runtime binds.

  A new top-level `compose` key imports the services of a Compose file as containers. The service marked `x-gigadrive: { public: true }` becomes the function, or else the only service that builds from source; when that is ambiguous, the config is rejected until one is marked. Every other service becomes a sidecar. Entries under `containers` win over imported services of the same name.

  `detectContainerProject()` recognizes a project with a Compose file that declares an app, or failing that a root `Dockerfile`, and returns a deployable configuration. The CLI tries it only when a project has neither a `gigadrive.yaml` nor a detected framework, so a framework project that keeps a Compose file for local databases deploys exactly as before. The CLI also keeps `Dockerfile`, `Dockerfile.*`, `*.Dockerfile` and Compose files in the upload, and leaves `.dockerignore` to the image build when a deployment builds images, which matches what `docker build` sends.

  Exported additions:

  - `NormalizedConfig.sidecars`
  - `NormalizedConfigEntrypoint.container`
  - `NormalizedContainerSpec`, `NormalizedSidecar` and `NormalizedContainerImageSource`
  - `CONTAINER_RUNTIME`, `CONTAINER_ENTRYPOINT_PREFIX` and related constants
  - `ContainerConfigError`
  - `normalizeContainers`, `readComposeContainers`, `splitCommandWords` and `containerEntrypointPath`
  - `detectContainerProject`

  **Type change:** `NormalizedConfigEntrypoint.runtime` is now `Runtime | 'docker'`. Configs that declare no containers produce exactly the same output as before. Code that passes an entrypoint's runtime into a function typed `Runtime` must first handle the `docker` case. Such an entrypoint carries a `container` spec instead of a file path.

- A Dockerfile can be a function like any other: list it under `functions` with `runtime: docker` (for example `functions: { Dockerfile: { runtime: docker, port: 3000 } }`) and route to it by its path. The build context is the Dockerfile's directory, and a pattern such as `services/*/Dockerfile` makes one function per Dockerfile. `port` is accepted only with `runtime: docker`. ([#545](https://github.com/Gigadrive/sdk/pull/545))

  Container functions declared next to a detected framework now join the framework's app instead of replacing it, and routes to them take precedence over the framework's routes. Container names start with a letter, because a name such as `1234` resolves as an IP address before `/etc/hosts`.

- Add Network Queues. ([#544](https://github.com/Gigadrive/sdk/pull/544))

  `@gigadrive/sdk` gains a typed queue client. `queue<T>(name)` returns a handle that works with no configuration inside a
  deployment:

  - `send(payload, { delay, at, groupKey, deduplicationKey, deploymentId, headers })` and `sendBatch()` for immediate,
    delayed and scheduled sends (up to a year ahead), ordering groups and deduplication. `cancel(messageId)` deletes a
    message that has not been processed.
  - `handler(fn)` builds a push consumer (`(request: Request) => Promise<Response>`, such as a Next.js route handler).
    It verifies the delivery signature with `GIGADRIVE_QUEUE_SIGNING_SECRET`. Throw `RetryLaterError('5m')` to defer a
    message without spending an attempt, or `NonRetryableError` to dead-letter it.
  - `receive()` and `consume()` for pull queues, with `ack`, `retry`, `defer`, `deadLetter` and `extendLease` on each
    message. `consume()` acknowledges messages that finish together in one batch request
    (`client.queues.ackBatch()`, up to 100 messages, one billed operation per started ten acknowledged messages),
    retrying a batch that failed in transit or with a 5xx or 429.
  - `ensure()`, `pause()`, `resume()`, `purge()`, `redrive()`, `schedule()` and `unschedule()` for management and cron
    schedules.

  `client.queues` exposes the same API over REST, and `createWorkflowQueue()` implements the Workflow SDK World `Queue`
  interface on top of it, pinning every message to the deployment that sent it. `verifyQueueSignature()` and `signQueueDelivery()` are exported for custom servers and tests.
  `ApiError.code` now also reads a top-level `code` next to a string `error`.

  `@gigadrive/network-config` accepts `services.queues` in `gigadrive.yaml`: queues keyed by name with an optional
  `consumer` path, delivery and retry settings (durations such as `10m` or seconds), concurrency, rate limits and cron
  `schedules`. They normalize to a `queues` service with durations in seconds and schedule bodies as strings.

## 5.0.0

### Major Changes

- Publish a detected framework's `assetsDir` as real static assets. ([#501](https://github.com/Gigadrive/sdk/pull/501))

  Framework auto-detection only ever used `assetsDir` to compute the asset path
  prefix, so nothing enumerated the directory: every zero-config deployment
  resolved to zero static assets. Vite projects, which have no server entrypoint,
  failed outright with "does not resolve to any functions, assets or routes", and
  Astro, SvelteKit, Remix, Nuxt, Laravel and Symfony deployed their server
  function with none of its CSS, JS, fonts or images.

  `generateConfig` now walks `assetsDir` after the customer build and publishes
  what it finds. When a framework resolves its own asset sources (Next.js, or any
  prefix- or manifest-backed collection), those are still used untouched.

  Static-only output (no entrypoint and no routes) additionally serves directory
  index files at their extensionless path, so a prerendered
  `dist/about/index.html` answers `/about` the way static hosts serve it.

  Two directories are deliberately not enumerated. A PHP framework's `public/`
  document root skips `.php`, `.phtml` and `.phar`, because an exact-path asset
  route outranks the front controller's wildcard and would serve the script's
  source instead of running it. The Next.js fallback default (a standalone build
  with no Gigadrive build manifest) no longer declares `assetsDir` at all, since
  `.next/static` answers `/_next/static/...` and only the manifest-driven configs
  map those URLs.

  BREAKING: `generateConfig` is publicly exported, and it takes the project folder
  as a new third argument and now requires a `FileSystem`/`Path` layer, so its
  effect no longer runs on its own. Backward compatibility is not available even
  with an optional argument, because the layer requirement changes the effect's
  type either way. `detectFramework`, its only in-tree caller, already provides
  both.

## 4.6.1

### Patch Changes

- Export mutable Next.js prerender build seeds with complete classification metadata and explicit GET/HEAD scope, plus middleware matcher discovery. ([#473](https://github.com/Gigadrive/sdk/pull/473))

## 4.6.0

### Minor Changes

- Add optional type-safe `gigadrive.ts` config file support (plus `gigadrive.mts`/`.cts`/`.js`/`.mjs`/`.cjs` variants) and `gigadrive.json` discovery. A module config takes precedence over YAML/JSON when both exist; existing YAML/JSON configs continue to work unchanged. The new `defineConfig` helper is available from the dependency-free `@gigadrive/network-config/define-config` subpath (also re-exported from the package root). ([#470](https://github.com/Gigadrive/sdk/pull/470))

### Patch Changes

- fix(network-config): stop the regenerated Next.js 16.3 standalone server trace from including dev-only build toolchain dependencies ([#472](https://github.com/Gigadrive/sdk/pull/472))

  When a Next.js 16.3 Turbopack build omits `next-server.js.nft.json` (it skips the aggregate server traces whenever an adapter is configured), the adapter regenerates it with Next's `collectBuildTraces`. That fallback only carries the webpack-era ignore list, so it followed dev-only require edges (`router-server` → `setup-dev-bundler` → hot reloaders) into the application's build toolchain (webpack, terser, esbuild, swc, babel plugins), roughly quadrupling the standalone output. The adapter now merges the same dev-only ignore globs Turbopack's native server tracer uses into `outputFileTracingExcludes['next-server']`, producing a native-equivalent minimal trace while preserving genuine runtime dependencies.

## 4.5.0

### Minor Changes

- Add portable, manifest-backed static asset collections and emit Next.js static and prerender outputs as compact build sidecars. ([#468](https://github.com/Gigadrive/sdk/pull/468))

## 4.4.0

### Minor Changes

- Add environment-scoped bucket-name addressing, zero-configuration `client.storage` workload context, environment selectors, and the complete object trash lifecycle while retaining deprecated application and bucket UUID compatibility overloads. Add declarative `services.storage.buckets` configuration and normalized provisioning output for File Storage IaC. ([#449](https://github.com/Gigadrive/sdk/pull/449))

## 4.3.7

### Patch Changes

- Resolve the entrypoint for Express, Fastify, Hono, and Elysia projects from `package.json` (`main` field, then a `node <file>` start script, then common file locations on disk) instead of always using the preset's hardcoded path. Route destinations follow the resolved entrypoint. ([#438](https://github.com/Gigadrive/sdk/pull/438))

## 4.3.6

### Patch Changes

- Regenerate the aggregate server traces Next 16.3 stopped emitting in adapter builds. ([#436](https://github.com/Gigadrive/sdk/pull/436))

  Next 16.3 no longer writes `.next/next-server.js.nft.json` (and
  `next-minimal-server.js.nft.json`) from Turbopack builds when an adapter is
  configured, but `next build` still runs its `output: 'standalone'` writer after
  `onBuildComplete` — and that writer reads exactly this file, killing the build
  with `ENOENT` even though compilation succeeded. The managed runtime always
  builds standalone, so every Next 16.3 deployment failed at this step.

  `onBuildComplete` now checks for the aggregate trace and, when missing,
  regenerates both files with Next's own `collectBuildTraces` before the
  standalone writer needs them. Next 16.2 and webpack builds still emit the file
  themselves and skip the regeneration entirely.

## 4.3.5

### Patch Changes

- Avoid inspecting Node.js signal APIs when the Next.js runtime cache client is evaluated inside Edge Runtime. ([#424](https://github.com/Gigadrive/sdk/pull/424))

## 4.3.4

### Patch Changes

- Keep the Node-only resume signal listener out of Edge route bundles when a Gigadrive deployment ID is present during Next.js production builds. ([#420](https://github.com/Gigadrive/sdk/pull/420))

## 4.3.3

### Patch Changes

- Keep the runtime cache client compatible with Next.js Edge route builds while retaining Node microVM resume rewarming. ([#416](https://github.com/Gigadrive/sdk/pull/416))

## 4.3.2

### Patch Changes

- Bypass the image optimizer for SVG sources in the injected Next.js loader. ([#405](https://github.com/Gigadrive/sdk/pull/405))

  Next's own `get-img-props` marks `.svg` sources `unoptimized` before any loader runs, but that bypass only applies to the default loader — configuring a custom `loaderFile`, which this adapter injects, skips it. Every `<Image src="*.svg">` was therefore routed through `/_gigadrive/image/`, costing a format-negotiation redirect and an optimizer request for bytes no backend can rasterize anyway.

  The loader now returns SVG sources unchanged, matching Next's behavior and the existing handling of oversized source URLs.

  One behavioral note for apps that set `dangerouslyAllowSVG: true`: a remote SVG is now fetched by the browser directly from its origin instead of being proxied through the app host. That is what Next's `unoptimized` path does, and it keeps third-party SVG off the app's own origin.

## 4.3.1

### Patch Changes

- The Next.js runtime cache client now re-establishes its connection and refreshes its workload token when the microVM resumes from a suspend snapshot (SIGUSR2), so the first request after a wake no longer serializes behind reconnection. ([`ddbd1f9`](https://github.com/Gigadrive/sdk/commit/ddbd1f9570856a962137e789dc59ab0eeb30f678))

## 4.3.0

### Minor Changes

- Next.js: serve cache entry bytes from an in-process store and keep image URLs stable across deploys. ([`3344f62`](https://github.com/Gigadrive/sdk/commit/3344f62cb228b4288b222bf18ad2f5a079f6511c))

  A production incident showed the remote runtime-cache blob store degrading to multi-second reads, which
  turned every render of a _cached_ page into a 4-6 second response — the cache was slower than recomputing.
  Entry bytes are now served from a byte-bounded in-process cache (5-minute TTL, 64 MB cap) while tag state
  is still checked remotely on every read, so `revalidateTag` stays authoritative and cross-instance
  invalidation is unaffected. A failed durable write drops the local copy so it cannot mask the failure.

  The image loader now strips Next's `?dpl=<deploymentId>` marker from local sources. The optimizer resolves
  the deployment from the request hostname and never reads `dpl`, so the per-deploy URL only invalidated the
  CDN's entire image cache on every release — forcing a full re-optimization burst (and transiently broken
  images) after each deploy.

## 4.2.0

### Minor Changes

- Next.js: size the single standalone server at 1 GB instead of the 256 MB per-route default. ([`861844d`](https://github.com/Gigadrive/sdk/commit/861844dac583a36ffe3e0141af8e408913a16aec))

  The previous default sized a serverless function that served one route with a small module graph. A
  standalone server instead holds the whole application's graph and renders its heaviest pages, and Node
  derives its old-space heap from the container limit — so 256 MB left server rendering thrashing the
  garbage collector on large documents rather than merely constrained.

## 4.1.0

### Minor Changes

- Next.js: serve build-time prerenders from the deployment bundle and stop uploading them as assets. ([`5257ede`](https://github.com/Gigadrive/sdk/commit/5257edeb6b808e9bf440c4ed7e07d72dc122cf12))

  Injecting a `cacheHandler` replaces Next's `FileSystemCache` outright, which stranded every build-time
  prerender: pages were re-rendered on first request even though `writeStandaloneDirectory` already copies
  the full `.next/server/{app,pages}` output into the standalone bundle. To compensate, the deploy uploaded
  one HTML shell per prerendered output — over 10,000 objects, asset rows, and gateway outputs for a large
  content site — that nothing ever read.

  The cache handler now falls back to Next's own on-disk reader for the build output shipped inside the
  bundle, so prerendered pages serve immediately with no extra uploads and no platform state. Tag expiry for
  those entries is still resolved against the remote runtime cache, so a `revalidateTag` is never resurrected
  by the on-disk copy.

  Also fixes two latent bugs in the cache path:

  - **Page cache tags were never indexed.** Next does not populate `context.tags` for `APP_PAGE`/`APP_ROUTE`/
    `PAGES` — the tags live in the cached value's `x-next-cache-tags` header. Tags are now read from there, so
    the remote tag index (and therefore `revalidateTag` and CDN purging) works for pages and route handlers.
  - **RSC segment data was silently discarded.** Next stores `segmentData` as a `Map`, which serialized to
    `{}`, losing every prefetched segment on the next read. Maps now round-trip through the cache transport.

  Deployments additionally export a bounded `entryPagePaths` sample for CDN warming instead of the full
  prerender table. Requires the matching Network release to consume it.

## 4.0.0

### Major Changes

- Next.js: deploy modern apps (Next >= 16.2) as a single standalone server instead of one serverless function per route. ([#400](https://github.com/Gigadrive/sdk/pull/400))

  The adapter now sets `output: 'standalone'` while still injecting the durable cache handlers and custom image loader, so the whole deployment runs as one function per deployment while ISR, PPR, `use cache`/cacheComponents, and image optimization keep working through the platform's runtime-cache and edge image services. `.next/static` is registered as a single `/_next/static` prefix (via the new `NormalizedConfig.assets.prefixes`) rather than enumerating every hashed chunk, which collapses the per-file asset explosion.

  Breaking changes:

  - The per-route `adapter-v2` build path is removed. The manifest `mode` is now `standalone-v2` (or `export`); `mode: 'adapter-v2'` manifests are rejected.
  - The `@gigadrive/network-config/nextjs-ppr-runtime` entry point and the `nextjs-entrypoint-templates` are removed (per-route wrappers are no longer generated).
  - Removed manifest types `GigadriveNextRouteOutput`, `GigadriveNextEntrypoint`, `GigadriveNextEdgeRuntime`, `GigadriveNextStaticOutput`, and `GigadriveNextRuntime`. `GigadriveNextBuildManifestV2` is now a union of the standalone and export variants, and `NormalizedNextjsFramework` no longer carries per-route `entrypoints`/`outputs`.

  Requires the matching Network platform changes to consume the single-server manifest and serve `/_next/static` as a prefix.

### Patch Changes

- Updated dependencies [[`0978f20`](https://github.com/Gigadrive/sdk/commit/0978f206c352414e07f1fda7e09d36b8cdfc8bc0)]:
  - @gigadrive/commons@2.2.0

## 3.4.17

### Patch Changes

- Import Node route and middleware entrypoints lazily on the first request; eager top-level evaluation deadlocked MicroVM guests whose route module graphs block before the server is listening. ([#396](https://github.com/Gigadrive/sdk/pull/396))

## 3.4.16

### Patch Changes

- Evaluate Next.js edge chunks lazily on the first request instead of at wrapper module scope; eager top-level evaluation kept MicroVM guests from reaching their listening state and boot-looped edge-runtime functions. ([#394](https://github.com/Gigadrive/sdk/pull/394))

## 3.4.15

### Patch Changes

- Decide Pages Router revalidation success from the platform-owned `x-gigadrive-cache` header (falling back to Next's `x-nextjs-cache`) instead of CDN-vendor header names, guard the image loader against oversized optimizer URLs, and add runtime cache client test coverage. ([#392](https://github.com/Gigadrive/sdk/pull/392))

- Generate Next.js entrypoint wrappers from real template files instead of inline string literals, resolve handlers once at module scope (fixing a per-request `process.chdir` race), and support projects located at the repository root. ([#392](https://github.com/Gigadrive/sdk/pull/392))

## 3.4.14

### Patch Changes

- Run Next.js Node entrypoints from their project directory so monorepo deployments resolve platform cache handlers and server manifests correctly. ([#388](https://github.com/Gigadrive/sdk/pull/388))

## 3.4.13

### Patch Changes

- Await asynchronous Turbopack Node entrypoint exports before resolving Next.js 16.2 route and middleware handlers. ([#386](https://github.com/Gigadrive/sdk/pull/386))

## 3.4.12

### Patch Changes

- Keep Next.js 16.2 prerender and Cache Component writes local to the build process, and default zero-config split deployments to one region. ([#384](https://github.com/Gigadrive/sdk/pull/384))

## 3.4.11

### Patch Changes

- Fall back to portable standalone output for Next.js adapter releases before 16.2, whose build adapter context does not expose the version and routing metadata required by adapter-v2. ([#382](https://github.com/Gigadrive/sdk/pull/382))

## 3.4.10

### Patch Changes

- Support synchronous Pages Router path revalidation in split Next.js 16 functions. ([#379](https://github.com/Gigadrive/sdk/pull/379))

## 3.4.9

### Patch Changes

- Persist Next.js PPR shell and postponed-state updates through the managed runtime cache. ([#370](https://github.com/Gigadrive/sdk/pull/370))

## 3.4.8

### Patch Changes

- Emit an image filename extension that Bunny Optimizer recognizes for extensionless and dynamic Next.js image sources. ([#366](https://github.com/Gigadrive/sdk/pull/366))

- Persist the incremental-cache envelope required by Next.js so ISR entries can be read after regeneration. ([#368](https://github.com/Gigadrive/sdk/pull/368))

## 3.4.7

### Patch Changes

- Import Next.js Edge executables from their canonical packaged module paths. ([#363](https://github.com/Gigadrive/sdk/pull/363))

## 3.4.6

### Patch Changes

- Package Next.js Edge runtime assets at their adapter-defined target paths and publish `public/` files for split Next.js deployments. ([#361](https://github.com/Gigadrive/sdk/pull/361))

## 3.4.5

### Patch Changes

- Initialize Next's Node environment for App Router pages and evaluate canonical Turbopack Edge manifests and chunks before invoking Edge entrypoints. ([#359](https://github.com/Gigadrive/sdk/pull/359))

## 3.4.4

### Patch Changes

- Invoke Next.js Node middleware through its Web Request and Response contract so middleware can complete without hanging the deployment gateway. ([#357](https://github.com/Gigadrive/sdk/pull/357))

## 3.4.3

### Patch Changes

- Include configured Next.js cache handlers, Cache Component handlers, and image loaders in every split function overlay. ([#355](https://github.com/Gigadrive/sdk/pull/355))

## 3.4.2

### Patch Changes

- Emit compact mapped-file overlays for Next.js adapter-v2 functions while preserving pnpm dependency symlinks. ([#351](https://github.com/Gigadrive/sdk/pull/351))

## 3.4.1

### Patch Changes

- Accept traced directory assets emitted by the Next.js 16 build adapter while retaining repository-boundary validation. ([#349](https://github.com/Gigadrive/sdk/pull/349))

## 3.4.0

### Minor Changes

- Add the Next.js 16 deployment-adapter v2 manifest, split function plans, shared artifacts, runtime cache handlers, framework-neutral managed image policies, image URL helpers, image cache inspection and purge SDK methods, and Next-compatible child-process environment typing. ([#345](https://github.com/Gigadrive/sdk/pull/345))

### Patch Changes

- Updated dependencies [[`7778b12`](https://github.com/Gigadrive/sdk/commit/7778b12937dc3ee2046e632e4d11c78cf502db90)]:
  - @gigadrive/build-utils@1.0.3

## 3.3.2

### Patch Changes

- Preserve Vercel Build Output function directories when mapping files into deployment archives. ([#341](https://github.com/Gigadrive/sdk/pull/341))

## 3.3.1

### Patch Changes

- Use Vercel Build Output v3 as the authoritative Nuxt function layout instead of retaining the incompatible Nitro node-server default entrypoint. ([#339](https://github.com/Gigadrive/sdk/pull/339))

## 3.3.0

### Minor Changes

- Add the Gigadrive Next.js build adapter and zero-config standalone/static asset packaging metadata. ([#328](https://github.com/Gigadrive/sdk/pull/328))

## 3.2.0

### Minor Changes

- Allow function invocations to run for up to eight hours and clarify that `max_duration` applies uniformly to HTTP requests, response streams, and WebSocket connections. ([#324](https://github.com/Gigadrive/sdk/pull/324))

## 3.1.2

### Patch Changes

- Updated dependencies [[`5cd4a03`](https://github.com/Gigadrive/sdk/commit/5cd4a033ecd5d682ca3789c9c8eeb92fb727d086)]:
  - @gigadrive/build-utils@1.0.2

## 3.1.1

### Patch Changes

- Add explicit response streaming configuration for Node functions and Vercel Build Output functions. Node and Bun functions now stream by default and can opt out with `streaming: false`; Vercel Build Output functions can opt out with `supportsResponseStreaming: false`. ([#300](https://github.com/Gigadrive/sdk/pull/300))

## 3.1.0

### Minor Changes

- Add package include/exclude metadata to normalized function entrypoints, refine NestJS output path detection from `nest-cli.json`, and use Composer for detected PHP frameworks even when JavaScript lockfiles are present. ([#298](https://github.com/Gigadrive/sdk/pull/298))

## 3.0.1

### Patch Changes

- Move misplaced dependencies: effect and @effect/platform to peerDependencies in network-config, storybook packages to devDependencies in harmony ([#272](https://github.com/Gigadrive/sdk/pull/272))

## 3.0.0

### Major Changes

- Add framework auto-detection for zero-config deployments and migrate config parsing to Effect services. ([#268](https://github.com/Gigadrive/sdk/pull/268))

  **Framework auto-detection:** Projects using supported frameworks (Next.js, Nuxt, Remix, SvelteKit, Astro, Vite, Hono, Elysia, Express, Fastify, NestJS, Laravel, Symfony) can now be deployed without a `gigadrive.yaml` — the CLI detects the framework from project dependencies and generates appropriate build commands, entrypoints, routes, and runtime settings. When a config file is present alongside a detected framework, user settings take precedence while framework defaults fill gaps.

  **Effect-based config pipeline:** The config parsing internals (`RawConfigReader`, `SchemaValidator`, `V4ConfigParser`, `VercelBuildOutputParser`) are now Effect services using `@effect/platform` FileSystem, replacing direct `node:fs` calls and the `mock-fs` test dependency with injectable, testable layers.

## 2.1.2

### Patch Changes

- update dependencies ([#232](https://github.com/Gigadrive/sdk/pull/232))

- Updated dependencies [[`0a55d51`](https://github.com/Gigadrive/sdk/commit/0a55d51d3e7ac003b1524b0781c0e8849105f24a)]:
  - @gigadrive/build-utils@1.0.1
  - @gigadrive/commons@2.1.1

## 2.1.1

### Patch Changes

- fix functions being defined as assets ([#58](https://github.com/Gigadrive/sdk/pull/58))

## 2.1.0

### Minor Changes

- fix vercel-related issues and restructure some of the code ([#46](https://github.com/Gigadrive/sdk/pull/46))

### Patch Changes

- Updated dependencies [[`9e06f36`](https://github.com/Gigadrive/sdk/commit/9e06f3638a51c01c72050f8f9c12eb51c3851966)]:
  - @gigadrive/commons@2.1.0

## 2.0.4

### Patch Changes

- fix invalid version check on Vercel Build Output API v3 files ([#34](https://github.com/Gigadrive/sdk/pull/34))

## 2.0.3

### Patch Changes

- remove dirname function ([#32](https://github.com/Gigadrive/sdk/pull/32))

## 2.0.2

### Patch Changes

- added new commons functions, fixed schema and CLI issues ([#28](https://github.com/Gigadrive/sdk/pull/28))

## 2.0.1

### Patch Changes

- fix index barrel file ([`75c09ee`](https://github.com/Gigadrive/sdk/commit/75c09ee52836b7798b5235f215924661735ef7f2))

## 2.0.0

### Major Changes

- fixed exports and typings ([#19](https://github.com/Gigadrive/sdk/pull/19))

### Patch Changes

- Updated dependencies [[`04703f1`](https://github.com/Gigadrive/sdk/commit/04703f1a9a3adb76994b25c08b840f8cbde4cb84)]:
  - @gigadrive/build-utils@1.0.0

## 1.1.0

### Minor Changes

- add typings ([#10](https://github.com/Gigadrive/sdk/pull/10))

### Patch Changes

- Updated dependencies [[`45f65ed`](https://github.com/Gigadrive/sdk/commit/45f65ed1e6428a248c71c792a17c7c9b6eeb8c39)]:
  - @gigadrive/build-utils@0.1.0

## 1.0.0

### Major Changes

- add config v4 ([#8](https://github.com/Gigadrive/sdk/pull/8))
