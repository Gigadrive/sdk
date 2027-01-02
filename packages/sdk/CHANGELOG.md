# @gigadrive/sdk

## 0.32.0

### Minor Changes

- The first flag decision of a new process is faster: ([#744](https://github.com/Gigadrive/sdk/pull/744))

  - A Function gets its rules with one request instead of two. It sends its own ID and secret, and asks for a token only when the API wants one.
  - Rules are checked faster, which shows with thousands of flags: a quarter less time in a Function with 5,000 large ones. What is accepted and refused stays the same.

## 0.31.0

### Minor Changes

- `client.flags.import` creates any number of flags with their rules in one environment, for example to move from another tool. Up to 500 of them go live together in one publication. It never replaces rules that are live, and you can repeat it after an error. ([#742](https://github.com/Gigadrive/sdk/pull/742))

  An `ApiError` says with `flag` and `flagPath` which feature flag the problem is in, and where.

## 0.30.0

### Minor Changes

- `client.flags.listSegments` says with `flagCount` how many flags use a segment, and with `outdatedFlagCount` how many of them use an older version of it. `usedBy` has the first 100 uses. The items have the type `FlagSegmentListItem`. ([#740](https://github.com/Gigadrive/sdk/pull/740))

## 0.29.0

### Minor Changes

- Read feature flags in a browser without a server of your own. `<FlagsProvider clientKey="..." user={user.id}>` loads the values of the flags that are visible to browsers, keeps them fresh, and drops them as soon as somebody else signs in. `useFlagsReady()` says when they arrived. `@gigadrive/sdk/flags/client` has the same without React as `createBrowserFlags()`. Passing `values` that your own server decided works as before. `FlagsProviderProps` is a union now, so an interface that extends it has to extend `ServerFlagsProviderProps` or `BrowserFlagsProviderProps`. ([#738](https://github.com/Gigadrive/sdk/pull/738))

  `client.flags.create` and `client.flags.update` take `clientVisible`, and `client.flags.getAccess` returns the `clientKey` of an environment. With a promise as `values`, a page that React is still taking over from the server is no longer rendered again when the promise resolves. Deciding a percentage takes much less time in Node.js, and so do comparing an attribute with a long list and checking the rules of a large environment.

## 0.28.0

### Minor Changes

- Request up to 8 vCPUs and 16 GiB of memory with the SDK or `gigadrive microvms create --vcpus 8 --memory 16384`. The API enforces plan limits and host availability. Defaults are unchanged. ([#729](https://github.com/Gigadrive/sdk/pull/729))

## 0.27.0

### Minor Changes

- Read environments with up to 10,000 feature flags and 16 MiB of rules. Before, it was 500 flags and 1 MiB. Large rules are checked in short steps, so a server goes on answering requests when a publication arrives. `@gigadrive/sdk/flags/evaluator` has this as `parseFlagSnapshotAsync` and `decodeFlagSnapshotAsync`. Both take a `signal` to give up. ([#735](https://github.com/Gigadrive/sdk/pull/735))

  `setAccess` of the flags resource can now change `reports` alone.

## 0.26.0

### Minor Changes

- Pass the header `x-request-id` as `requestId` to `flags.forRequest()`, so that the health checks of a flag can compare how requests go with each variation. `client.flags.getHealth()`, `setHealth()` and `approveHealth()` manage these checks. ([#732](https://github.com/Gigadrive/sdk/pull/732))

## 0.25.0

### Minor Changes

- Plan, launch, stop and archive experiments with `client.flags`, and read their results with `flags.getExperiment()`. ([#731](https://github.com/Gigadrive/sdk/pull/731))

- Report exposures and conversions to experiments with `flags.exposed()` and `flags.converted()`. Events are collected and sent in the background, and never hold up a decision. `flags.withdraw()` deletes what was reported about a user or an organization, and `flags.flush()` sends what waits. `decide()` returns a `receipt` when an experiment can count the decision. In `client.flags`, `setAccess` and `createKey` take `reports`. ([#727](https://github.com/Gigadrive/sdk/pull/727))

- Feature flags can have numbers and JSON objects. Read them with `flags.number()` and `flags.json()`, in `clientFlags` and with `useFlag()`. A JSON value that lacks a field of your fallback counts as the wrong type, so you get the fallback. The evaluator reads wire format v2 next to v1, and releases before this one go on with their boolean and string flags. ([#726](https://github.com/Gigadrive/sdk/pull/726))

  Add `@gigadrive/sdk/flags/openfeature`, a provider for `@openfeature/server-sdk` that decides with the reader from `createFlags()`. The OpenFeature SDK is an optional peer dependency.

## 0.24.0

### Minor Changes

- Add `@gigadrive/sdk/flags/evaluator`, a pure evaluator for boolean and string feature flags. It strictly decodes flag snapshots in wire format v1, decides a flag with its reason, and assigns stable percentage buckets that are the same in Node.js, edge runtimes and browsers. The golden fixtures ship with the package under `@gigadrive/sdk/fixtures/flags/v1/`. ([#721](https://github.com/Gigadrive/sdk/pull/721))

- Add `@gigadrive/sdk/flags`. `createFlags()` reads the feature flags of an environment on a server and decides them in the process, with the credential of a Gigadrive Function or a flag key. Decisions never throw: they use the last known rules while the API cannot be reached, and your fallback without any. Add `client.flags` to create flags, publish rules and manage segments, schedules and keys. ([#724](https://github.com/Gigadrive/sdk/pull/724))

  `AuthenticationError` now has the `code` and `retryAfterSeconds` of the token endpoint, and `paginate` also accepts pages whose last `nextCursor` is `null`.

- Add `@gigadrive/sdk/flags/react` with `FlagsProvider` and `useFlag`, which show flag values that a server decided. List the flags that a browser may know in `createFlags({ clientFlags })`, and get their values for one request with `forClient()`. React 18 or 19 is an optional peer dependency. ([#725](https://github.com/Gigadrive/sdk/pull/725))

## 0.23.0

### Minor Changes

- Choose a ZIP deployment environment with `gigadrive deploy --target preview|production` or the SDK's `deployments.create({ applicationId, target })`. ZIP uploads still default to Preview. Use `--json` to read the selected target and final deployment status. ([#717](https://github.com/Gigadrive/sdk/pull/717))

  `CreateDeploymentInput` is now a union that prevents combining `target` with `gitSource`. If you extended the previous interface, use a type intersection instead.

## 0.22.1

### Patch Changes

- Updated dependencies [[`26b1dd8`](https://github.com/Gigadrive/sdk/commit/26b1dd892ccaf00234f2be68c6e82037f3aca661)]:
  - @gigadrive/network-config@6.4.0

## 0.22.0

### Minor Changes

- Workflows report more about each step: the file and line that call it, when each failed attempt began and ended, and the request that executes a turn. The console shows the logs of a step while it still runs. File and line need source maps when the code is bundled. ([#712](https://github.com/Gigadrive/sdk/pull/712))

## 0.21.0

### Minor Changes

- Add background workflows. `workflow()` from `@gigadrive/sdk/workflows` defines a function whose steps are retried and recorded, so it survives crashes, deployments and sleeps of up to a year. `serve()` is the route that Gigadrive Network runs them through, `simulateWorkflow()` runs one in a test, and `client.workflows` starts, lists, cancels and retries runs by name. ([#708](https://github.com/Gigadrive/sdk/pull/708))

### Patch Changes

- Run apps built with the Workflow SDK (`workflow` version 5) on Gigadrive Network without any configuration. The new package `@gigadrive/workflow-world` stores runs, hooks and streams in the environment's workflow database and sends their messages over a queue. `createWorkflowQueue()` in `@gigadrive/sdk` now follows the queue contract of version 5: it delivers the messages of a run in order, reports the attempt and the send time of a delivery, retries failed sends and splits large batches. Its `queueSettings` now add to the default settings of the queue instead of replacing them, and a `maxAttempts` below 50 in them is raised to 50, so that a run whose message keeps failing is recorded as failed. A queue that exists already keeps its own limit unless `queueSettings` names one. ([#708](https://github.com/Gigadrive/sdk/pull/708))

- Updated dependencies [[`b05c616`](https://github.com/Gigadrive/sdk/commit/b05c6168c64fb2cced77549707be074c3ffc47b2)]:
  - @gigadrive/network-config@6.3.0

## 0.20.4

### Patch Changes

- Updated dependencies [[`6b92af5`](https://github.com/Gigadrive/sdk/commit/6b92af5fb5db41d535a2bdec3fa3a741d607e3da)]:
  - @gigadrive/network-config@6.2.1

## 0.20.3

### Patch Changes

- Updated dependencies [[`beeb4ce`](https://github.com/Gigadrive/sdk/commit/beeb4ce81d574f5c843cbcb0f604d1177c907707)]:
  - @gigadrive/network-config@6.2.0

## 0.20.2

### Patch Changes

- Updated dependencies [[`9bfb845`](https://github.com/Gigadrive/sdk/commit/9bfb84597d987a4e610be51f009cb773205d4ed3)]:
  - @gigadrive/network-config@6.1.0

## 0.20.1

### Patch Changes

- Updated dependencies [[`3369e2b`](https://github.com/Gigadrive/sdk/commit/3369e2bdd6194276f22c3823dd6b225f5efe00d5)]:
  - @gigadrive/network-config@6.0.1

## 0.20.0

### Minor Changes

- Environment variables, logs and queues in the CLI: ([#671](https://github.com/Gigadrive/sdk/pull/671))

  - `env set --env` takes the environment's name, slug or ID (`--env production`), and the new `env environments` lists an application's environments with their slugs and IDs.
  - `env set` updates a variable that already exists with the same key in the same scope and environment, printing `Updated KEY.` (`Updated KEY in Production.` with `--env`) instead of failing. An existing sensitive variable stays sensitive.
  - New `gigadrive logs`: recent routed requests and runtime output (stdout/stderr), filtered with `--since`, `--status` (`404` or `5xx`), `--path`, `--method`, `--kind`, `--stream`, `--search`, `--env` and `--deployment`, paged with `--limit` and `--cursor`, and `--json`.
  - New `gigadrive queues list`, `queues messages <queue> [message-id]` (`--state ready|scheduled|inflight|dead`), `queues dead-letters <queue>` and `queues redrive <queue> [message-ids...]`, in the `production` environment unless `--env` says otherwise.

  The SDK adds `client.applications.environments(applicationId)` and `client.applications.logs.list(applicationId, query)` for the application activity feed.

## 0.19.1

### Patch Changes

- Updated dependencies [[`0279bf9`](https://github.com/Gigadrive/sdk/commit/0279bf98465cd0fd6f821bf183e9dedf6b1a743d)]:
  - @gigadrive/network-config@6.0.0

## 0.19.0

### Minor Changes

- Add microVM pause, resume and snapshots, and keep waiting through `202` answers: ([#660](https://github.com/Gigadrive/sdk/pull/660))

  - `client.microvms.pause`, `resume` and `snapshot`, with `wait`, and `client.microvms.waitUntilSettled` to poll a microVM until its status stops changing on its own.
  - `client.microvms.snapshots`: `list`, `listAll`, `get`, `delete` and `waitUntilSettled`; create a microVM from one with `snapshotId`.
  - `MicroVM#pause`, `MicroVM#resume` and `MicroVM#snapshot` wait until the change finished, whether the API answered `200`/`201` or `202`.
  - `client.microvms.commands.run` and `vm.run` handle a `202` answer for a command that runs longer than the API holds a request: they keep waiting with `POST .../wait` in 45-second slices and read the output from the command log, so callers still get the exit code and output.

- Add SQLite databases: ([#662](https://github.com/Gigadrive/sdk/pull/662))

  - `gigadrive.yaml` accepts databases under `services`, either as a list (`- type: database`, with an optional `name` that defaults to `main` and an optional `engine: sqlite`) or, next to storage buckets and queues, as `services.databases` keyed by name. Each declared name becomes one `{ type: 'database', name, engine: 'sqlite' }` entry in the normalized config. Names must match `^[a-z][a-z0-9-]{0,62}$` and be unique.
  - `services.redis` and `services.postgres` now fail validation with a "not available yet" message instead of being accepted without effect. They are kept in the TypeScript types as deprecated.
  - `@gigadrive/sdk/database` exports `database(name?)`, which returns a `@libsql/client` client from `GIGADRIVE_DATABASE_<NAME>_URL` and `GIGADRIVE_DATABASE_<NAME>_TOKEN`. Without a name it uses the `main` database and falls back to `LIBSQL_URL` and `LIBSQL_AUTH_TOKEN`. `@libsql/client` is an optional peer dependency that only this entry point needs.

### Patch Changes

- Updated dependencies [[`40bb1aa`](https://github.com/Gigadrive/sdk/commit/40bb1aa1125bfe399a747356bbce990e0ce7ce78)]:
  - @gigadrive/network-config@5.9.0

## 0.18.8

### Patch Changes

- Updated dependencies [[`c1c4e12`](https://github.com/Gigadrive/sdk/commit/c1c4e12304eed976fea89ff9584bd2650cf52cda), [`e6ebea7`](https://github.com/Gigadrive/sdk/commit/e6ebea79cf6d3dd96610ba76cb99ed5cf36c8160)]:
  - @gigadrive/network-config@5.8.0

## 0.18.7

### Patch Changes

- Updated dependencies [[`217a31e`](https://github.com/Gigadrive/sdk/commit/217a31e3397ba147e8cffa6036f4d07d67d4b56f)]:
  - @gigadrive/network-config@5.7.0

## 0.18.6

### Patch Changes

- Updated dependencies [[`8ff5dfd`](https://github.com/Gigadrive/sdk/commit/8ff5dfdf2e13865cc18c81a1f565f44ffd2b24d8)]:
  - @gigadrive/network-config@5.6.0

## 0.18.5

### Patch Changes

- Updated dependencies [[`369b93e`](https://github.com/Gigadrive/sdk/commit/369b93eb39e9ec0e5c17f7d1a56649f642f37e66)]:
  - @gigadrive/network-config@5.5.5

## 0.18.4

### Patch Changes

- Updated dependencies [[`ea83bd4`](https://github.com/Gigadrive/sdk/commit/ea83bd4e19062cbc9583a5ad41938c05ff225295)]:
  - @gigadrive/network-config@5.5.4

## 0.18.3

### Patch Changes

- Updated dependencies [[`bb6705f`](https://github.com/Gigadrive/sdk/commit/bb6705f8770ba807d951fa90747251412455b23b)]:
  - @gigadrive/network-config@5.5.3

## 0.18.2

### Patch Changes

- Updated dependencies [[`eb49b53`](https://github.com/Gigadrive/sdk/commit/eb49b53902df1a652b843d3637c28c7b843a052d)]:
  - @gigadrive/network-config@5.5.2

## 0.18.1

### Patch Changes

- Updated dependencies [[`5cc23da`](https://github.com/Gigadrive/sdk/commit/5cc23da3e23635ce6d843448e17cde0633d2af35)]:
  - @gigadrive/network-config@5.5.1

## 0.18.0

### Minor Changes

- microVMs can add headers to their HTTPS requests to chosen domains, so a credential reaches an API without entering the microVM: `network.inject` on `MicroVM.create` and `updateNetwork`, `--inject DOMAIN:HEADER=VALUE` on `gigadrive microvms create` and `gigadrive microvms network` (with `--clear-inject` to remove the rules), and `inject=` in the Python client. Responses list the header names, never the values. ([#625](https://github.com/Gigadrive/sdk/pull/625))

## 0.17.0

### Minor Changes

- microVM volumes: persistent filesystems that outlive the microVMs they are attached to. `client.microvms.volumes` creates, lists, renames and deletes them, `MicroVM.create({ volumes: [{ volumeId, mountPath }] })` attaches up to four, `vm.saveVolumes()` saves them without stopping, and `vm.stop()` now waits until the volumes are saved. The CLI adds `gigadrive microvms volumes ls|create|rename|save|rm` and `microvms create --volume NAME:PATH`. The Python SDK adds `MicroVmVolumes`, `MicroVM.create(volumes=...)` and `vm.save_volumes()`. ([#623](https://github.com/Gigadrive/sdk/pull/623))

## 0.16.0

### Minor Changes

- Receive microVM lifecycle webhooks. `client.microvms.webhooks` lists, creates, updates, deletes and rotates the secret of an application's webhooks, and lists a webhook's recent deliveries. A webhook gets a signed `POST` when a microVM is created, starts, pauses, stops or fails. `verifyMicroVmWebhook({ body, headers, secret })` checks the Standard Webhooks signature and timestamp of a request and returns its event, throwing `MicroVmWebhookVerificationError` otherwise. `gigadrive microvms webhooks ls | add <url> [--event ...] | enable | disable | rotate-secret | deliveries | rm` manages them from the terminal. The Python SDK gains `MicroVmWebhooks` and `verify_microvm_webhook`. ([#621](https://github.com/Gigadrive/sdk/pull/621))

## 0.15.0

### Minor Changes

- Read a microVM's CPU, memory and disk use. `vm.getMetrics()` and `client.microvms.getMetrics(id, { windowMinutes })` return its CPU over the last `windowMinutes` (default 15, at most a day) as `{ time, cpuPercent }` points, and, while it runs, the memory and disk in use as the microVM reports them. `gigadrive microvms metrics <id> [--window <minutes>] [--json]` prints the same. Reading metrics never resumes a paused microVM. ([#619](https://github.com/Gigadrive/sdk/pull/619))

## 0.14.0

### Minor Changes

- Change what a running or paused microVM may reach without restarting it. `vm.updateNetwork('deny')`, `vm.updateNetwork({ egress: 'allow', allow: ['registry.npmjs.org'] })` and `client.microvms.updateNetwork(id, policy)` replace its egress policy, and `gigadrive microvms network <id>` takes `--deny-egress`, `--allow-egress` or `--allow-all-egress`. Connections the new rules no longer allow are closed; the others continue, and a paused microVM gets the new rules when it resumes. ([#616](https://github.com/Gigadrive/sdk/pull/616))

  `MicroVM.create({ onTimeout: 'pause' })` and `gigadrive microvms create --pause-on-timeout` pause a microVM when its timeout ends instead of stopping it, keeping its memory, processes and files for the plan's pause retention; a resume runs it for its full timeout again.

  `MicroVM.create({ autoResume: true })` and `gigadrive microvms create --auto-resume` resume a paused microVM on its own: a command or file call resumes it and waits, and a request to a public preview URL resumes it and waits up to 20 seconds.

## 0.13.1

### Patch Changes

- Egress allowlists take domain names. `MicroVM.create({ network: { egress: 'allow', allow: ['api.openai.com', '*.github.com'] } })` lets a microVM reach only those names (`*.` covers every subdomain) alongside any public IPv4 networks in the same list, and `gigadrive microvms create --allow-egress api.openai.com` accepts a name. A name is allowed by the addresses the microVM resolves it to: lookups of other names fail, and an address is blocked unless a listed network contains it or an allowed name resolved to it. ([#606](https://github.com/Gigadrive/sdk/pull/606))

## 0.13.0

### Minor Changes

- Watch a microVM directory. `vm.files.watch(path, { recursive })` iterates every change (`create`, `write`, `remove`, `rename`, `chmod`, `overflow`) until the directory is deleted or moved, or the loop ends. A microVM started before watching was available throws `MicroVmWatchUnsupportedError`, and a watch that fails partway throws `MicroVmWatchInterruptedError`. ([#602](https://github.com/Gigadrive/sdk/pull/602))

## 0.12.0

### Minor Changes

- Egress allowlists for microVMs. `MicroVM.create({ network: { egress: 'allow', allow: ['140.82.112.0/20'] } })` lets a microVM reach only the listed public IPv4 networks besides DNS, and `vm.info.network.allow` shows the list. The CLI gains a repeatable `gigadrive microvms create --allow-egress <network>`, and `microvms get` names the allowed networks. ([#600](https://github.com/Gigadrive/sdk/pull/600))

## 0.11.0

### Minor Changes

- Private preview URLs for microVMs. `MicroVM.create({ previews: 'private' })` makes a microVM's preview URLs answer only requests that carry its preview token, which the create answer shows once as `vm.previewToken`. `vm.waitForPort()` sends the token, `vm.shareUrl(port)` builds a browser link that signs in with it, `vm.rotatePreviewToken()` revokes the old token, and `MicroVM.get(id, { previewToken })` reattaches it. `MicroVmPreviewTokenRequiredError` reports a private microVM without a valid token. The CLI gains `gigadrive microvms create --private-previews`, which prints the token once. ([#598](https://github.com/Gigadrive/sdk/pull/598))

## 0.10.1

### Patch Changes

- Keep following a quiet microVM command's output. The host ends a command's output stream after 15 idle minutes, which the API reports as a retryable error, and the SDK counted every such close as a failed reconnect, so `logs()`, `output()` and streamed `run()` calls failed after about 90 quiet minutes. A connection that stayed open at least 30 seconds before closing or failing, with the command confirmed still running, no longer counts. ([#594](https://github.com/Gigadrive/sdk/pull/594))

## 0.10.0

### Minor Changes

- Add microVMs: `MicroVM.create/get/list`, `vm.run` and `vm.spawn` with streamed, resumable command output (`Command.logs/wait/kill/write/resize`), `vm.files` (read, write, writeMany, list, stat, exists, mkdir, remove, move), preview URLs with `vm.url` and `vm.waitForPort`, `vm.extendTimeout/stop/delete` and `await using` disposal, custom images through `client.microvms.images`, typed errors (with backoff on `microvm_busy` for reads and log streams), and the low-level `client.microvms` REST resource. `parseSSEEvents` exposes SSE event names and ids, and streamed request bodies now send `duplex: 'half'`. ([#592](https://github.com/Gigadrive/sdk/pull/592))

### Patch Changes

- `MicroVM.create` starts the microVM without holding the request open and polls until it runs (up to 10 minutes, covering a wait for capacity), so proxies in front of the API can't cut a long create short. When it gives up (time out or abort), it deletes the microVM so it never boots unseen. ([#592](https://github.com/Gigadrive/sdk/pull/592))

  `MicroVM.waitForPort` throws `MicroVmNotRunningError` as soon as the gateway reports the microVM stopped, instead of polling until its timeout.

## 0.9.5

### Patch Changes

- Updated dependencies [[`ea56adc`](https://github.com/Gigadrive/sdk/commit/ea56adc07008f094f7a628ef346073c68d8e0a70)]:
  - @gigadrive/network-config@5.5.0

## 0.9.4

### Patch Changes

- Updated dependencies [[`d9f3b1c`](https://github.com/Gigadrive/sdk/commit/d9f3b1cc02691c3b7651bff67f197e227397c5e1)]:
  - @gigadrive/network-config@5.4.0

## 0.9.3

### Patch Changes

- Updated dependencies [[`a6ed55f`](https://github.com/Gigadrive/sdk/commit/a6ed55fa11f3c3e3058c7f18476f6d13cb6eea6c)]:
  - @gigadrive/network-config@5.3.1

## 0.9.2

### Patch Changes

- Updated dependencies [[`1127863`](https://github.com/Gigadrive/sdk/commit/11278631a9272a8b2fab01babfcc6fd5ca14ddaa)]:
  - @gigadrive/network-config@5.3.0

## 0.9.1

### Patch Changes

- Updated dependencies [[`587d61f`](https://github.com/Gigadrive/sdk/commit/587d61f5ad3bcdfe9c0c619e7c3371a286f21510)]:
  - @gigadrive/network-config@5.2.0

## 0.9.0

### Minor Changes

- Custom domains for Gigadrive Network applications. ([#537](https://github.com/Gigadrive/sdk/pull/537))

  - **SDK:** `client.applications.domains` lists, adds, updates, checks, removes and claims custom
    domains, and `waitUntilActive()` polls until a domain serves traffic. It throws
    `DomainNotActiveError` when the domain fails, is suspended or removed, or the wait runs out of
    time; rate limits, server errors and network failures are retried until the timeout, and aborting
    or timing out cancels the request in flight. `client.organizations.domains` manages the domains an
    organization verified with a TXT record. `Hostname.type` now includes `'CUSTOM'`, and `ApiError`
    also exposes the `code` and `reason` the API sends next to a string `error`.
  - **CLI:** `gigadrive domains list|add|update|claim|inspect|check|rm` and `gigadrive domains owners
list|add|verify|rm`. `domains add` prints the DNS records to publish as a table, supports
    `--production`, `--branch`, or `--redirect-to` with `--status` and `--drop-path` (conflicting
    flags are refused), and `--wait` to follow the domain until it is live. `list`, `add`, `update`,
    `claim`, `inspect`, `check`, `owners list` and `owners add` accept `--json`, which prints only the
    result on stdout. Removing asks for confirmation, or requires
    `--yes` when not running in a terminal.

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

- `client.storage.upload()` and `uploadBatch()` now support empty (zero-byte) files such as `.gitkeep` or `__init__.py`. ([#534](https://github.com/Gigadrive/sdk/pull/534))

  The Network API stores an empty object while it creates the upload session. It returns the session already
  `completed`, with `upload: null` and the stored `object`. The SDK skips the tus transfer and any
  `waitForCompletion` polling in that case, so an empty file takes one API call. It returns `object` and `url` from
  the response. An API deployment that doesn't send the top-level `publicObjectUrl` yet costs one extra bucket lookup
  to build `url`. Every input kind (`path`, `stream`, `Buffer`,
  `Uint8Array`, `ArrayBuffer`, `Blob`) sends `contentLength: 0` with the empty SHA-256. An empty `stream` only needs
  `contentLength: 0`, because the SDK fills in the digest.

  `CreateUploadSessionResponse.upload` is now nullable. The response has a new `object: StorageObject | null` field
  and an optional top-level `publicObjectUrl`. If you call `client.storage.uploadSessions.create()` directly, check `upload` before you start a transfer.

### Patch Changes

- A refused queue send now raises `ApiError` with status 400 when the refusal is not retryable, and keeps 429 for refusals that may succeed later, so retry logic that keys on the status no longer retries a message the platform will never accept. ([#546](https://github.com/Gigadrive/sdk/pull/546))

- `client.storage.uploadSessions.uploadToUrl()` and `resumeFromUrl()` now close the file they open for a `path` source ([#535](https://github.com/Gigadrive/sdk/pull/535))
  when the upload finishes, fails, or is aborted. Before, a failed or aborted path upload left the file open.
- Updated dependencies [[`40d1484`](https://github.com/Gigadrive/sdk/commit/40d1484fe0cffadd48346afe04bf02a9ae22f99b), [`e2b4b22`](https://github.com/Gigadrive/sdk/commit/e2b4b22f47ea598439f07eed6bb27eb3f390143d), [`7df86dc`](https://github.com/Gigadrive/sdk/commit/7df86dc2d25ce53cdd28818345aa07dda33011f8)]:
  - @gigadrive/network-config@5.1.0

## 0.8.6

### Patch Changes

- Updated dependencies [[`59a9d6d`](https://github.com/Gigadrive/sdk/commit/59a9d6dfbe259719e1d32220648165d0a398e7ba)]:
  - @gigadrive/network-config@5.0.0

## 0.8.5

### Patch Changes

- Updated dependencies [[`20b7f88`](https://github.com/Gigadrive/sdk/commit/20b7f8877e6020b063f8db762780a2640e778d46)]:
  - @gigadrive/network-config@4.6.1

## 0.8.4

### Patch Changes

- Updated dependencies [[`e5eb657`](https://github.com/Gigadrive/sdk/commit/e5eb657b535138b32c22d2af2c47355e3d596222), [`532ed1b`](https://github.com/Gigadrive/sdk/commit/532ed1bea4fa1b52d8073108cc1669f5dbcd5b7e)]:
  - @gigadrive/network-config@4.6.0

## 0.8.3

### Patch Changes

- Updated dependencies [[`87320e0`](https://github.com/Gigadrive/sdk/commit/87320e021d6324466ddb9b5d7996ec439f9ce54d)]:
  - @gigadrive/network-config@4.5.0

## 0.8.2

### Patch Changes

- Avoid duplicating the TUS protocol header when uploading through `tus-js-client` in browsers. ([#460](https://github.com/Gigadrive/sdk/pull/460))

## 0.8.1

### Patch Changes

- Fix Node.js storage uploads from `Blob`, `Uint8Array`, and `ArrayBuffer` inputs by converting them to a `Buffer` before invoking the resumable upload transport. ([#453](https://github.com/Gigadrive/sdk/pull/453))

## 0.8.0

### Minor Changes

- Add environment-scoped bucket-name addressing, zero-configuration `client.storage` workload context, environment selectors, and the complete object trash lifecycle while retaining deprecated application and bucket UUID compatibility overloads. Add declarative `services.storage.buckets` configuration and normalized provisioning output for File Storage IaC. ([#449](https://github.com/Gigadrive/sdk/pull/449))

### Patch Changes

- Updated dependencies [[`4966169`](https://github.com/Gigadrive/sdk/commit/4966169c6ad510da7627f32383e5e06634de624f)]:
  - @gigadrive/network-config@4.4.0

## 0.7.28

### Patch Changes

- Updated dependencies [[`bb560e5`](https://github.com/Gigadrive/sdk/commit/bb560e5357de9f5ffe0a611a9cc24e68db01e567)]:
  - @gigadrive/network-config@4.3.7

## 0.7.27

### Patch Changes

- Updated dependencies [[`50fddf4`](https://github.com/Gigadrive/sdk/commit/50fddf41404c8ac6627355ff166aa52c30afc7a6)]:
  - @gigadrive/network-config@4.3.6

## 0.7.26

### Patch Changes

- Updated dependencies [[`10ceb01`](https://github.com/Gigadrive/sdk/commit/10ceb01d7926b0d4ad8edf3cda841eb467f816c4)]:
  - @gigadrive/network-config@4.3.5

## 0.7.25

### Patch Changes

- Updated dependencies [[`ae7a4ab`](https://github.com/Gigadrive/sdk/commit/ae7a4abf09180d7e624d0931b24c3080e1e89a44)]:
  - @gigadrive/network-config@4.3.4

## 0.7.24

### Patch Changes

- Updated dependencies [[`50d11e6`](https://github.com/Gigadrive/sdk/commit/50d11e6d3912634aab1cef9c5e5923bfe6013de0)]:
  - @gigadrive/network-config@4.3.3

## 0.7.23

### Patch Changes

- Updated dependencies [[`e3c4946`](https://github.com/Gigadrive/sdk/commit/e3c494682ecedc8a7bbe0104648ced5c72e90b7e)]:
  - @gigadrive/network-config@4.3.2

## 0.7.22

### Patch Changes

- Updated dependencies [[`ddbd1f9`](https://github.com/Gigadrive/sdk/commit/ddbd1f9570856a962137e789dc59ab0eeb30f678)]:
  - @gigadrive/network-config@4.3.1

## 0.7.21

### Patch Changes

- Updated dependencies [[`3344f62`](https://github.com/Gigadrive/sdk/commit/3344f62cb228b4288b222bf18ad2f5a079f6511c)]:
  - @gigadrive/network-config@4.3.0

## 0.7.20

### Patch Changes

- Updated dependencies [[`861844d`](https://github.com/Gigadrive/sdk/commit/861844dac583a36ffe3e0141af8e408913a16aec)]:
  - @gigadrive/network-config@4.2.0

## 0.7.19

### Patch Changes

- Updated dependencies [[`5257ede`](https://github.com/Gigadrive/sdk/commit/5257edeb6b808e9bf440c4ed7e07d72dc122cf12)]:
  - @gigadrive/network-config@4.1.0

## 0.7.18

### Patch Changes

- Updated dependencies [[`fefd5fa`](https://github.com/Gigadrive/sdk/commit/fefd5fa9edfd309be88dc9efed39f674f7b1b135)]:
  - @gigadrive/network-config@4.0.0

## 0.7.17

### Patch Changes

- Updated dependencies [[`0edfa5e`](https://github.com/Gigadrive/sdk/commit/0edfa5e0317a21b84452d84bb3985dd0f6fdaf7c)]:
  - @gigadrive/network-config@3.4.17

## 0.7.16

### Patch Changes

- Updated dependencies [[`296e491`](https://github.com/Gigadrive/sdk/commit/296e49130395f1977565a6207c5eb430eaec5d8a)]:
  - @gigadrive/network-config@3.4.16

## 0.7.15

### Patch Changes

- Updated dependencies [[`d2ff4df`](https://github.com/Gigadrive/sdk/commit/d2ff4dfd5a04941114838194f5f9859a51a5b9f4), [`60e22e0`](https://github.com/Gigadrive/sdk/commit/60e22e06cd0aad6b394a57e230537c7179bfa39d)]:
  - @gigadrive/network-config@3.4.15

## 0.7.14

### Patch Changes

- Updated dependencies [[`d300e34`](https://github.com/Gigadrive/sdk/commit/d300e34dfd51de975754b0a1d4422d6beff13234)]:
  - @gigadrive/network-config@3.4.14

## 0.7.13

### Patch Changes

- Updated dependencies [[`23a8fb3`](https://github.com/Gigadrive/sdk/commit/23a8fb30a46dc22998fdb1266502e2d0b3d74c53)]:
  - @gigadrive/network-config@3.4.13

## 0.7.12

### Patch Changes

- Updated dependencies [[`53e9b24`](https://github.com/Gigadrive/sdk/commit/53e9b2470dca3a010dd174e0d8c383b8cafc1c1b)]:
  - @gigadrive/network-config@3.4.12

## 0.7.11

### Patch Changes

- Updated dependencies [[`0065c5f`](https://github.com/Gigadrive/sdk/commit/0065c5ff15a8d7944e2b56822cf4bf948451509e)]:
  - @gigadrive/network-config@3.4.11

## 0.7.10

### Patch Changes

- Updated dependencies [[`7fed891`](https://github.com/Gigadrive/sdk/commit/7fed8915e144a8fc87b2f2f52290c86e7d05b80f)]:
  - @gigadrive/network-config@3.4.10

## 0.7.9

### Patch Changes

- Updated dependencies [[`26918e7`](https://github.com/Gigadrive/sdk/commit/26918e7469c99e625a791a0e0eebd527860b4dfc)]:
  - @gigadrive/network-config@3.4.9

## 0.7.8

### Patch Changes

- Emit an image filename extension that Bunny Optimizer recognizes for extensionless and dynamic Next.js image sources. ([#366](https://github.com/Gigadrive/sdk/pull/366))

- Persist the incremental-cache envelope required by Next.js so ISR entries can be read after regeneration. ([#368](https://github.com/Gigadrive/sdk/pull/368))

- Updated dependencies [[`aaecb15`](https://github.com/Gigadrive/sdk/commit/aaecb15eb4676c5b109cd1ba76746d0bbf03f210), [`d7ebdfc`](https://github.com/Gigadrive/sdk/commit/d7ebdfcce9f2156272a21cc52031ef696d4abec3)]:
  - @gigadrive/network-config@3.4.8

## 0.7.7

### Patch Changes

- Updated dependencies [[`ea03062`](https://github.com/Gigadrive/sdk/commit/ea0306202eb4c89e96c0a4c73437d610181f2ceb)]:
  - @gigadrive/network-config@3.4.7

## 0.7.6

### Patch Changes

- Updated dependencies [[`b5d430b`](https://github.com/Gigadrive/sdk/commit/b5d430b082124c33a1ebd6c239cc8eeb9beb320d)]:
  - @gigadrive/network-config@3.4.6

## 0.7.5

### Patch Changes

- Updated dependencies [[`8dfb7a4`](https://github.com/Gigadrive/sdk/commit/8dfb7a4ac337a1c87cada7d571c1804a79c973e6)]:
  - @gigadrive/network-config@3.4.5

## 0.7.4

### Patch Changes

- Updated dependencies [[`759d1ee`](https://github.com/Gigadrive/sdk/commit/759d1ee11f0d136ef4200d7ac9cb0d7f9f776680)]:
  - @gigadrive/network-config@3.4.4

## 0.7.3

### Patch Changes

- Updated dependencies [[`e30cc34`](https://github.com/Gigadrive/sdk/commit/e30cc34dcaed19ae93ee599601649bd92161cea4)]:
  - @gigadrive/network-config@3.4.3

## 0.7.2

### Patch Changes

- Updated dependencies [[`4645c12`](https://github.com/Gigadrive/sdk/commit/4645c1200947e508fce5c29f8200dd11fed77fec)]:
  - @gigadrive/network-config@3.4.2

## 0.7.1

### Patch Changes

- Updated dependencies [[`b281599`](https://github.com/Gigadrive/sdk/commit/b281599530e0ae02df3fa98028d1f9b509364a93)]:
  - @gigadrive/network-config@3.4.1

## 0.7.0

### Minor Changes

- Add the Next.js 16 deployment-adapter v2 manifest, split function plans, shared artifacts, runtime cache handlers, framework-neutral managed image policies, image URL helpers, image cache inspection and purge SDK methods, and Next-compatible child-process environment typing. ([#345](https://github.com/Gigadrive/sdk/pull/345))

### Patch Changes

- Updated dependencies [[`7778b12`](https://github.com/Gigadrive/sdk/commit/7778b12937dc3ee2046e632e4d11c78cf502db90)]:
  - @gigadrive/network-config@3.4.0

## 0.6.1

### Patch Changes

- Type deployment debug logs returned by the Network API. ([#335](https://github.com/Gigadrive/sdk/pull/335))

## 0.6.0

### Minor Changes

- Add application creation to the SDK and CLI, and make `gigadrive deploy` automatically create and link an application for an unlinked project. ([#330](https://github.com/Gigadrive/sdk/pull/330))

## 0.5.0

### Minor Changes

- Add the zero-configuration `stickySessions.createUrl` API for routing HTTP, ([#320](https://github.com/Gigadrive/sdk/pull/320))
  streaming, and WebSocket traffic with the same key to one MicroVM instance.

## 0.4.0

### Minor Changes

- Add organization management and product entitlement APIs to the SDK. ([#315](https://github.com/Gigadrive/sdk/pull/315))

  `client.organizations` now supports `get` and `create`, plus nested
  `members.list` and `products` helpers for listing product access and checking
  entitlements. Product subscriptions are read-only through the public API.

## 0.3.0

### Minor Changes

- Add `gigadrive env pull` and `gigadrive setup` for local development ([#308](https://github.com/Gigadrive/sdk/pull/308))

  - `gigadrive env pull [file]` pulls a project's resolved, non-sensitive environment
    variables to a local `.env.local` (written 0600 and added to `.gitignore`).
    `--with-credentials` additionally provisions least-privilege, application-scoped
    API credentials (`GIGADRIVE_CLIENT_ID` / `GIGADRIVE_CLIENT_SECRET` /
    `GIGADRIVE_API_BASE_URL`) with rotate/reuse so the local app can call the API.
  - `gigadrive setup` wires up a fresh checkout end to end: link (if needed) → pull →
    provision credentials.
  - CLI login now requests the Network API capability scopes it uses.
  - SDK: `client.applications.envVars.pull(...)` and a new `client.apiKeys` resource
    (create / list / delete).

## 0.2.0

### Minor Changes

- Add application hostname management to the SDK and broaden CLI coverage of the Gigadrive Network API. ([#307](https://github.com/Gigadrive/sdk/pull/307))

  **@gigadrive/sdk**
  - `client.applications.checkHostnameAvailability(applicationId, label)` — check whether a production hostname label is available (`GET /applications/:id/hostname/availability`).
  - `client.applications.setProductionHostname(applicationId, label)` — set the application's production hostname (`PUT /applications/:id/hostname`).
  - New exported types `HostnameAvailability` and `SetProductionHostnameResult`.

  **gigadrive (CLI)**
  - New `ApiClientService` — a single, shared factory for the authenticated `@gigadrive/sdk` client used by every API-backed command. `DeploymentApiService` now delegates to it.
  - Project linking: `gigadrive link` / `gigadrive unlink` persist the selected application to `.gigadrive/project.json`; `gigadrive platform deploy` now deploys to the linked application (or `--app`) instead of a hard-coded ID and prints the real `*.gigadrive.app` hostname on success.
  - New commands: `gigadrive apps list`, `gigadrive env list|set|rm`, `gigadrive deployments list|inspect`, `gigadrive ai usage|budgets|policies|models|chat`, and `gigadrive logout`.
  - `GIGADRIVE_API_BASE_URL` now defaults to the production API (`https://api.gigadrive.network`), and the CLI version is sourced from `package.json`.

- Production-grade file uploads and a complete, corrected API surface. ([#302](https://github.com/Gigadrive/sdk/pull/302))

  **File uploads (storage):** new high-level `client.applications.storage.upload()` that auto-computes the required SHA-256, infers content type, and uploads with progress, `AbortSignal` cancellation, and resumable retries. Supports browser `File`/`Blob`, Node `Buffer`/`Uint8Array`/`ArrayBuffer`, a Node file `path`, and Node readable `stream`s. Adds `uploadBatch()` (concurrent, per-file error isolation), `waitForCompletion()`, and `uploadSessions.uploadToUrl()`/`resumeFromUrl()`.

  **Correctness fixes (breaking, pre-1.0):**
  - AI Gateway endpoints now use the correct `/ai/v1` base path (were `/v1`).
  - Storage objects are addressed by object ID; `getAccessUrl()` now takes a `bucketId` and supports `expiresInSeconds`. Object listing supports `prefix`/`delimiter`/`cursor`/`limit` and returns `commonPrefixes`/`nextCursor`; added `getByKey()`.
  - Upload-session creation now sends the required SHA-256 checksum.
  - Bucket creation requires `environmentId` and accepts an optional `slug`.
  - Removed non-public provider fields from `StorageBucket`/`StorageObject`.
  - Corrected the `DeploymentStatus` union.

  **New surface:** streamed chat completions (`chatCompletionsStream`), Responses, audio (speech/transcriptions), video generation, and richer model metadata; organization-scoped AI Gateway governance (`organizations.aiGateway` usage/budgets/policies); application & deployment hostnames; application request logs; list pagination (`page`/`perPage`/`cursor`) with a `paginate()` helper; and a README with a full upload guide.

## 0.1.2

### Patch Changes

- update dependencies ([#232](https://github.com/Gigadrive/sdk/pull/232))

## 0.1.1

### Patch Changes

- fixed exports and typings ([#19](https://github.com/Gigadrive/sdk/pull/19))

## 0.1.0

### Minor Changes

- add typings ([#10](https://github.com/Gigadrive/sdk/pull/10))
