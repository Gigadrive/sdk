# gigadrive

## 3.4.4

### Patch Changes

- Updated dependencies [[`edf3484`](https://github.com/Gigadrive/sdk/commit/edf34842b65346e1a54bc846178c06e11f0af3f8)]:
  - @gigadrive/sdk@0.32.0

## 3.4.3

### Patch Changes

- Updated dependencies [[`a088adb`](https://github.com/Gigadrive/sdk/commit/a088adb95e013da54e4a64b3fc2741a5aff8fd79)]:
  - @gigadrive/sdk@0.31.0

## 3.4.2

### Patch Changes

- Updated dependencies [[`0dc9ef6`](https://github.com/Gigadrive/sdk/commit/0dc9ef67efe0f44d977898c4a43648a0518f219e)]:
  - @gigadrive/sdk@0.30.0

## 3.4.1

### Patch Changes

- Updated dependencies [[`4d8dfb3`](https://github.com/Gigadrive/sdk/commit/4d8dfb32eaaceb15b55737d87c86172ab0f9c1e3)]:
  - @gigadrive/sdk@0.29.0

## 3.4.0

### Minor Changes

- Request up to 8 vCPUs and 16 GiB of memory with the SDK or `gigadrive microvms create --vcpus 8 --memory 16384`. The API enforces plan limits and host availability. Defaults are unchanged. ([#729](https://github.com/Gigadrive/sdk/pull/729))

### Patch Changes

- Updated dependencies [[`881dee9`](https://github.com/Gigadrive/sdk/commit/881dee97ea5dafa714df47759d163710d16e04c4)]:
  - @gigadrive/sdk@0.28.0

## 3.3.4

### Patch Changes

- Updated dependencies [[`506ce42`](https://github.com/Gigadrive/sdk/commit/506ce42022d2a50eb836af2f9f283e910a02a30a)]:
  - @gigadrive/sdk@0.27.0

## 3.3.3

### Patch Changes

- Updated dependencies [[`9c3da5a`](https://github.com/Gigadrive/sdk/commit/9c3da5ad78306fb3d01bf3b63327b0d999335869)]:
  - @gigadrive/sdk@0.26.0

## 3.3.2

### Patch Changes

- Updated dependencies [[`1dd888e`](https://github.com/Gigadrive/sdk/commit/1dd888ec40d230e293e65205d9a1dad02b27131f), [`714fe44`](https://github.com/Gigadrive/sdk/commit/714fe445b24a8dcd504b4311362efd7310b80b1a), [`6d102e2`](https://github.com/Gigadrive/sdk/commit/6d102e22424ff1d4739f559e6a32716b29810035)]:
  - @gigadrive/sdk@0.25.0

## 3.3.1

### Patch Changes

- Updated dependencies [[`4836262`](https://github.com/Gigadrive/sdk/commit/48362626866967ac1601018c0d452b2200a149a7), [`e722f6f`](https://github.com/Gigadrive/sdk/commit/e722f6ff0500cc6b9cfd33ba49d4a621bd9b7831), [`7c9008b`](https://github.com/Gigadrive/sdk/commit/7c9008baebb022523a84c86a2b441120891b7dcd)]:
  - @gigadrive/sdk@0.24.0

## 3.3.0

### Minor Changes

- Choose a ZIP deployment environment with `gigadrive deploy --target preview|production` or the SDK's `deployments.create({ applicationId, target })`. ZIP uploads still default to Preview. Use `--json` to read the selected target and final deployment status. ([#717](https://github.com/Gigadrive/sdk/pull/717))

  `CreateDeploymentInput` is now a union that prevents combining `target` with `gitSource`. If you extended the previous interface, use a type intersection instead.

### Patch Changes

- Updated dependencies [[`6b1ffb2`](https://github.com/Gigadrive/sdk/commit/6b1ffb212330c27bda1c52f318564f08a5f4da9a)]:
  - @gigadrive/sdk@0.23.0

## 3.2.2

### Patch Changes

- Updated dependencies [[`26b1dd8`](https://github.com/Gigadrive/sdk/commit/26b1dd892ccaf00234f2be68c6e82037f3aca661)]:
  - @gigadrive/network-config@6.4.0
  - @gigadrive/sdk@0.22.1

## 3.2.1

### Patch Changes

- Updated dependencies [[`24bd0f8`](https://github.com/Gigadrive/sdk/commit/24bd0f80551eb281ebd9ac81add012f61a09a9fd)]:
  - @gigadrive/sdk@0.22.0

## 3.2.0

### Minor Changes

- Add `gigadrive workflows`: list the workflows of an environment and their runs, print a run with its steps, start a run, and cancel, retry or send an event to one. `gigadrive login` now asks for the workflow scopes, and leaves out scopes that the sign-in server does not know yet. The JSON that `gigadrive queues`, `gigadrive logs` and `gigadrive workflows` print no longer lets a text of the application control the terminal. ([#708](https://github.com/Gigadrive/sdk/pull/708))

### Patch Changes

- Updated dependencies [[`8e3f0b7`](https://github.com/Gigadrive/sdk/commit/8e3f0b767cdecadd15a890cfcbc1c32e99c809eb), [`b05c616`](https://github.com/Gigadrive/sdk/commit/b05c6168c64fb2cced77549707be074c3ffc47b2), [`c06ed12`](https://github.com/Gigadrive/sdk/commit/c06ed1299aa098cb9879a96f274cc95bcc36ff8b)]:
  - @gigadrive/sdk@0.21.0
  - @gigadrive/network-config@6.3.0

## 3.1.4

### Patch Changes

- Updated dependencies [[`6b92af5`](https://github.com/Gigadrive/sdk/commit/6b92af5fb5db41d535a2bdec3fa3a741d607e3da)]:
  - @gigadrive/network-config@6.2.1
  - @gigadrive/sdk@0.20.4

## 3.1.3

### Patch Changes

- Updated dependencies [[`beeb4ce`](https://github.com/Gigadrive/sdk/commit/beeb4ce81d574f5c843cbcb0f604d1177c907707)]:
  - @gigadrive/network-config@6.2.0
  - @gigadrive/sdk@0.20.3

## 3.1.2

### Patch Changes

- `gigadrive deploy` uploads an unbuilt static site (a fresh Astro, Vite or Jekyll project without its build output) for the platform to build, instead of failing with "does not resolve to any functions, assets or routes" before the upload. ([#680](https://github.com/Gigadrive/sdk/pull/680))

- Updated dependencies [[`9bfb845`](https://github.com/Gigadrive/sdk/commit/9bfb84597d987a4e610be51f009cb773205d4ed3)]:
  - @gigadrive/network-config@6.1.0
  - @gigadrive/sdk@0.20.2

## 3.1.1

### Patch Changes

- Updated dependencies [[`3369e2b`](https://github.com/Gigadrive/sdk/commit/3369e2bdd6194276f22c3823dd6b225f5efe00d5)]:
  - @gigadrive/network-config@6.0.1
  - @gigadrive/sdk@0.20.1

## 3.1.0

### Minor Changes

- Environment variables, logs and queues in the CLI: ([#671](https://github.com/Gigadrive/sdk/pull/671))

  - `env set --env` takes the environment's name, slug or ID (`--env production`), and the new `env environments` lists an application's environments with their slugs and IDs.
  - `env set` updates a variable that already exists with the same key in the same scope and environment, printing `Updated KEY.` (`Updated KEY in Production.` with `--env`) instead of failing. An existing sensitive variable stays sensitive.
  - New `gigadrive logs`: recent routed requests and runtime output (stdout/stderr), filtered with `--since`, `--status` (`404` or `5xx`), `--path`, `--method`, `--kind`, `--stream`, `--search`, `--env` and `--deployment`, paged with `--limit` and `--cursor`, and `--json`.
  - New `gigadrive queues list`, `queues messages <queue> [message-id]` (`--state ready|scheduled|inflight|dead`), `queues dead-letters <queue>` and `queues redrive <queue> [message-ids...]`, in the `production` environment unless `--env` says otherwise.

  The SDK adds `client.applications.environments(applicationId)` and `client.applications.logs.list(applicationId, query)` for the application activity feed.

### Patch Changes

- `gigadrive login` now asks for every Network API permission a developer uses, except the AI Gateway governance ones, which need an application-bound client. Before, `gigadrive domains` always failed with "Insufficient scope", and API keys minted with the CLI's sign-in could not carry scopes such as `network:queues:read` ("exceeds your own access"), even for an organization owner. Existing sign-ins keep their old permissions until you run `gigadrive login` again; a command that hits a missing permission now says so. ([#669](https://github.com/Gigadrive/sdk/pull/669))

- Several `gigadrive` processes sharing one sign-in (CI matrix jobs, scripts, agents) no longer fail with "Refresh token is invalid or expired" or log each other out. A process now refreshes the sign-in under a lock in `~/.gigadrive`, and a process that waited uses the token the other one saved instead of spending the refresh token it just rotated. The auth file is written atomically. ([#668](https://github.com/Gigadrive/sdk/pull/668))

- Updated dependencies [[`4fe226f`](https://github.com/Gigadrive/sdk/commit/4fe226f0a4ec017946d3e6035deae6366cdbc0df)]:
  - @gigadrive/sdk@0.20.0

## 3.0.0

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

### Patch Changes

- Updated dependencies [[`0279bf9`](https://github.com/Gigadrive/sdk/commit/0279bf98465cd0fd6f821bf183e9dedf6b1a743d)]:
  - @gigadrive/network-config@6.0.0
  - @gigadrive/sdk@0.19.1

## 2.18.0

### Minor Changes

- Close the gaps found in the microVM benchmark: ([#660](https://github.com/Gigadrive/sdk/pull/660))

  - `microvms create --port` works again: `-p 3000 -p 8080`, `--port 3000`, `-p=3000` and `--port=3000` are all accepted, and a value that is not a port from 1 to 65535 is refused with a clear message instead of being dropped.
  - `microvms create` waits until the microVM runs when the API answers while it still waits for capacity, with a progress line on stderr (so `--json` stays parseable). It exits non-zero with the stop reason when the microVM fails to start. New `--wait-timeout` (default 8m) and `--no-wait`.
  - New `microvms pause`, `resume`, `snapshot` and `fork <snapshot-id>`: each one accepts a `202` answer, polls until the change finished with progress on stderr, and supports `--json` and `--wait-timeout`. New `microvms snapshots ls|get|rm` to manage snapshots (`ls` and `get` support `--json`).
  - `microvms cp` copies 8 files at a time (`--concurrency` to change it), retries a file after a server or network error, and shows progress on stderr.
  - Faster startup: `--version` answers without loading the CLI, `@effect/platform-node` is loaded through its subpaths, the OIDC discovery document is cached on disk for its HTTP cache lifetime (24 hours without cache headers), and the access token is refreshed 30 seconds before it expires and kept current during long commands.
  - Errors print one line with what to do next (for example "Pass --app <id> or run `gigadrive link`", or "<id> is not a microVM ID"); stack traces only at `--log-level debug`. The default log level is now `warning`, and `--log-level` is accepted after the subcommand.

### Patch Changes

- Updated dependencies [[`bdcde1e`](https://github.com/Gigadrive/sdk/commit/bdcde1ebf9a36ee6adb4443cf7024c75abfa31f1), [`40bb1aa`](https://github.com/Gigadrive/sdk/commit/40bb1aa1125bfe399a747356bbce990e0ce7ce78)]:
  - @gigadrive/sdk@0.19.0
  - @gigadrive/network-config@5.9.0

## 2.17.8

### Patch Changes

- Updated dependencies [[`c1c4e12`](https://github.com/Gigadrive/sdk/commit/c1c4e12304eed976fea89ff9584bd2650cf52cda), [`e6ebea7`](https://github.com/Gigadrive/sdk/commit/e6ebea79cf6d3dd96610ba76cb99ed5cf36c8160)]:
  - @gigadrive/network-config@5.8.0
  - @gigadrive/sdk@0.18.8

## 2.17.7

### Patch Changes

- Updated dependencies [[`217a31e`](https://github.com/Gigadrive/sdk/commit/217a31e3397ba147e8cffa6036f4d07d67d4b56f)]:
  - @gigadrive/network-config@5.7.0
  - @gigadrive/sdk@0.18.7

## 2.17.6

### Patch Changes

- Updated dependencies [[`8ff5dfd`](https://github.com/Gigadrive/sdk/commit/8ff5dfdf2e13865cc18c81a1f565f44ffd2b24d8)]:
  - @gigadrive/network-config@5.6.0
  - @gigadrive/sdk@0.18.6

## 2.17.5

### Patch Changes

- Updated dependencies [[`369b93e`](https://github.com/Gigadrive/sdk/commit/369b93eb39e9ec0e5c17f7d1a56649f642f37e66)]:
  - @gigadrive/network-config@5.5.5
  - @gigadrive/sdk@0.18.5

## 2.17.4

### Patch Changes

- Updated dependencies [[`ea83bd4`](https://github.com/Gigadrive/sdk/commit/ea83bd4e19062cbc9583a5ad41938c05ff225295)]:
  - @gigadrive/network-config@5.5.4
  - @gigadrive/sdk@0.18.4

## 2.17.3

### Patch Changes

- Updated dependencies [[`bb6705f`](https://github.com/Gigadrive/sdk/commit/bb6705f8770ba807d951fa90747251412455b23b)]:
  - @gigadrive/network-config@5.5.3
  - @gigadrive/sdk@0.18.3

## 2.17.2

### Patch Changes

- Updated dependencies [[`eb49b53`](https://github.com/Gigadrive/sdk/commit/eb49b53902df1a652b843d3637c28c7b843a052d)]:
  - @gigadrive/network-config@5.5.2
  - @gigadrive/sdk@0.18.2

## 2.17.1

### Patch Changes

- Updated dependencies [[`5cc23da`](https://github.com/Gigadrive/sdk/commit/5cc23da3e23635ce6d843448e17cde0633d2af35)]:
  - @gigadrive/network-config@5.5.1
  - @gigadrive/sdk@0.18.1

## 2.17.0

### Minor Changes

- `gigadrive microvms create` and `gigadrive microvms network` take `--inject-file <path>`: the `--inject` rules, one `DOMAIN:HEADER=VALUE` per line (blank lines and `#` comments skipped), read from a file or from `/dev/stdin`. Unlike `--inject`, the values never appear in the process arguments, where other users of the same machine could read them. ([#629](https://github.com/Gigadrive/sdk/pull/629))

## 2.16.0

### Minor Changes

- microVMs can add headers to their HTTPS requests to chosen domains, so a credential reaches an API without entering the microVM: `network.inject` on `MicroVM.create` and `updateNetwork`, `--inject DOMAIN:HEADER=VALUE` on `gigadrive microvms create` and `gigadrive microvms network` (with `--clear-inject` to remove the rules), and `inject=` in the Python client. Responses list the header names, never the values. ([#625](https://github.com/Gigadrive/sdk/pull/625))

### Patch Changes

- Updated dependencies [[`9205a3c`](https://github.com/Gigadrive/sdk/commit/9205a3c3c2ee5b5f1edd9742f411f94f7e1549a4)]:
  - @gigadrive/sdk@0.18.0

## 2.15.0

### Minor Changes

- microVM volumes: persistent filesystems that outlive the microVMs they are attached to. `client.microvms.volumes` creates, lists, renames and deletes them, `MicroVM.create({ volumes: [{ volumeId, mountPath }] })` attaches up to four, `vm.saveVolumes()` saves them without stopping, and `vm.stop()` now waits until the volumes are saved. The CLI adds `gigadrive microvms volumes ls|create|rename|save|rm` and `microvms create --volume NAME:PATH`. The Python SDK adds `MicroVmVolumes`, `MicroVM.create(volumes=...)` and `vm.save_volumes()`. ([#623](https://github.com/Gigadrive/sdk/pull/623))

### Patch Changes

- Updated dependencies [[`e4dd0e4`](https://github.com/Gigadrive/sdk/commit/e4dd0e42469e7ade3a5aac0a2f1254af70f0a417)]:
  - @gigadrive/sdk@0.17.0

## 2.14.0

### Minor Changes

- Receive microVM lifecycle webhooks. `client.microvms.webhooks` lists, creates, updates, deletes and rotates the secret of an application's webhooks, and lists a webhook's recent deliveries. A webhook gets a signed `POST` when a microVM is created, starts, pauses, stops or fails. `verifyMicroVmWebhook({ body, headers, secret })` checks the Standard Webhooks signature and timestamp of a request and returns its event, throwing `MicroVmWebhookVerificationError` otherwise. `gigadrive microvms webhooks ls | add <url> [--event ...] | enable | disable | rotate-secret | deliveries | rm` manages them from the terminal. The Python SDK gains `MicroVmWebhooks` and `verify_microvm_webhook`. ([#621](https://github.com/Gigadrive/sdk/pull/621))

### Patch Changes

- Updated dependencies [[`f4ef24c`](https://github.com/Gigadrive/sdk/commit/f4ef24c85471c2f0f3bde9be0554165e993cb76e)]:
  - @gigadrive/sdk@0.16.0

## 2.13.0

### Minor Changes

- Read a microVM's CPU, memory and disk use. `vm.getMetrics()` and `client.microvms.getMetrics(id, { windowMinutes })` return its CPU over the last `windowMinutes` (default 15, at most a day) as `{ time, cpuPercent }` points, and, while it runs, the memory and disk in use as the microVM reports them. `gigadrive microvms metrics <id> [--window <minutes>] [--json]` prints the same. Reading metrics never resumes a paused microVM. ([#619](https://github.com/Gigadrive/sdk/pull/619))

### Patch Changes

- Updated dependencies [[`57abc69`](https://github.com/Gigadrive/sdk/commit/57abc692dd40f90a24304ad6f8a25997b292c7f2)]:
  - @gigadrive/sdk@0.15.0

## 2.12.0

### Minor Changes

- Change what a running or paused microVM may reach without restarting it. `vm.updateNetwork('deny')`, `vm.updateNetwork({ egress: 'allow', allow: ['registry.npmjs.org'] })` and `client.microvms.updateNetwork(id, policy)` replace its egress policy, and `gigadrive microvms network <id>` takes `--deny-egress`, `--allow-egress` or `--allow-all-egress`. Connections the new rules no longer allow are closed; the others continue, and a paused microVM gets the new rules when it resumes. ([#616](https://github.com/Gigadrive/sdk/pull/616))

  `MicroVM.create({ onTimeout: 'pause' })` and `gigadrive microvms create --pause-on-timeout` pause a microVM when its timeout ends instead of stopping it, keeping its memory, processes and files for the plan's pause retention; a resume runs it for its full timeout again.

  `MicroVM.create({ autoResume: true })` and `gigadrive microvms create --auto-resume` resume a paused microVM on its own: a command or file call resumes it and waits, and a request to a public preview URL resumes it and waits up to 20 seconds.

### Patch Changes

- Updated dependencies [[`27a437e`](https://github.com/Gigadrive/sdk/commit/27a437e8da13f1aa28cef298550fe369b13ba472)]:
  - @gigadrive/sdk@0.14.0

## 2.11.0

### Minor Changes

- Egress allowlists take domain names. `MicroVM.create({ network: { egress: 'allow', allow: ['api.openai.com', '*.github.com'] } })` lets a microVM reach only those names (`*.` covers every subdomain) alongside any public IPv4 networks in the same list, and `gigadrive microvms create --allow-egress api.openai.com` accepts a name. A name is allowed by the addresses the microVM resolves it to: lookups of other names fail, and an address is blocked unless a listed network contains it or an allowed name resolved to it. ([#606](https://github.com/Gigadrive/sdk/pull/606))

### Patch Changes

- Updated dependencies [[`816dd77`](https://github.com/Gigadrive/sdk/commit/816dd779fa4b88db31a6c8b5ffecd597419bc8b5)]:
  - @gigadrive/sdk@0.13.1

## 2.10.1

### Patch Changes

- Updated dependencies [[`606b1cf`](https://github.com/Gigadrive/sdk/commit/606b1cf3dcf71507709c281538bb6544207a6bfc)]:
  - @gigadrive/sdk@0.13.0

## 2.10.0

### Minor Changes

- Egress allowlists for microVMs. `MicroVM.create({ network: { egress: 'allow', allow: ['140.82.112.0/20'] } })` lets a microVM reach only the listed public IPv4 networks besides DNS, and `vm.info.network.allow` shows the list. The CLI gains a repeatable `gigadrive microvms create --allow-egress <network>`, and `microvms get` names the allowed networks. ([#600](https://github.com/Gigadrive/sdk/pull/600))

### Patch Changes

- Updated dependencies [[`840afb3`](https://github.com/Gigadrive/sdk/commit/840afb38f4ce894e83c9c90b59e6306ded6e05c4)]:
  - @gigadrive/sdk@0.12.0

## 2.9.0

### Minor Changes

- Private preview URLs for microVMs. `MicroVM.create({ previews: 'private' })` makes a microVM's preview URLs answer only requests that carry its preview token, which the create answer shows once as `vm.previewToken`. `vm.waitForPort()` sends the token, `vm.shareUrl(port)` builds a browser link that signs in with it, `vm.rotatePreviewToken()` revokes the old token, and `MicroVM.get(id, { previewToken })` reattaches it. `MicroVmPreviewTokenRequiredError` reports a private microVM without a valid token. The CLI gains `gigadrive microvms create --private-previews`, which prints the token once. ([#598](https://github.com/Gigadrive/sdk/pull/598))

### Patch Changes

- Updated dependencies [[`4e00f69`](https://github.com/Gigadrive/sdk/commit/4e00f69f1cb50b1e99437c608ae72341d8b65c35)]:
  - @gigadrive/sdk@0.11.0

## 2.8.1

### Patch Changes

- Updated dependencies [[`90cadf8`](https://github.com/Gigadrive/sdk/commit/90cadf892f6721f49dfa1dc3475dba4fb04d3cc7)]:
  - @gigadrive/sdk@0.10.1

## 2.8.0

### Minor Changes

- Add `gigadrive microvms` (alias `gigadrive vm`): `create`, `ls`, `get`, `exec <id> -- <command>` (streams output and exits with the command's exit code), `shell <id>` (interactive terminal), `cp` between local paths and `vm:<id>:<path>`, `stop`, `rm`, `extend` and `images ls|create|rm`. Login now requests the microVM scopes. ([#592](https://github.com/Gigadrive/sdk/pull/592))

### Patch Changes

- Updated dependencies [[`bb3f660`](https://github.com/Gigadrive/sdk/commit/bb3f6606c40a99cfb691cb2918fc7fa769ab4d08), [`181c33a`](https://github.com/Gigadrive/sdk/commit/181c33a6d31d449ac7208397fb771cf2cff4f16b)]:
  - @gigadrive/sdk@0.10.0

## 2.7.5

### Patch Changes

- Updated dependencies [[`ea56adc`](https://github.com/Gigadrive/sdk/commit/ea56adc07008f094f7a628ef346073c68d8e0a70)]:
  - @gigadrive/network-config@5.5.0
  - @gigadrive/sdk@0.9.5

## 2.7.4

### Patch Changes

- Updated dependencies [[`d9f3b1c`](https://github.com/Gigadrive/sdk/commit/d9f3b1cc02691c3b7651bff67f197e227397c5e1)]:
  - @gigadrive/network-config@5.4.0
  - @gigadrive/sdk@0.9.4

## 2.7.3

### Patch Changes

- Updated dependencies [[`a6ed55f`](https://github.com/Gigadrive/sdk/commit/a6ed55fa11f3c3e3058c7f18476f6d13cb6eea6c)]:
  - @gigadrive/network-config@5.3.1
  - @gigadrive/sdk@0.9.3

## 2.7.2

### Patch Changes

- Updated dependencies [[`1127863`](https://github.com/Gigadrive/sdk/commit/11278631a9272a8b2fab01babfcc6fd5ca14ddaa)]:
  - @gigadrive/network-config@5.3.0
  - @gigadrive/sdk@0.9.2

## 2.7.1

### Patch Changes

- Updated dependencies [[`587d61f`](https://github.com/Gigadrive/sdk/commit/587d61f5ad3bcdfe9c0c619e7c3371a286f21510)]:
  - @gigadrive/network-config@5.2.0
  - @gigadrive/sdk@0.9.1

## 2.7.0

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

### Patch Changes

- Updated dependencies [[`af8d481`](https://github.com/Gigadrive/sdk/commit/af8d48139be5ead86bd5dc0a587df824c8f7ba9e), [`40d1484`](https://github.com/Gigadrive/sdk/commit/40d1484fe0cffadd48346afe04bf02a9ae22f99b), [`e2b4b22`](https://github.com/Gigadrive/sdk/commit/e2b4b22f47ea598439f07eed6bb27eb3f390143d), [`7df86dc`](https://github.com/Gigadrive/sdk/commit/7df86dc2d25ce53cdd28818345aa07dda33011f8), [`4b92f44`](https://github.com/Gigadrive/sdk/commit/4b92f4483abaaa60eaafadf4dad704f4c1d9a74c), [`730734c`](https://github.com/Gigadrive/sdk/commit/730734c5f4d2998ca1b43987f8c8c276c1f8c9b1), [`ee1da4b`](https://github.com/Gigadrive/sdk/commit/ee1da4b89d7ff328512a3af74ff79f827faa244a)]:
  - @gigadrive/sdk@0.9.0
  - @gigadrive/network-config@5.1.0

## 2.6.2

### Patch Changes

- Updated dependencies [[`59a9d6d`](https://github.com/Gigadrive/sdk/commit/59a9d6dfbe259719e1d32220648165d0a398e7ba)]:
  - @gigadrive/network-config@5.0.0
  - @gigadrive/sdk@0.8.6

## 2.6.1

### Patch Changes

- Updated dependencies [[`20b7f88`](https://github.com/Gigadrive/sdk/commit/20b7f8877e6020b063f8db762780a2640e778d46)]:
  - @gigadrive/network-config@4.6.1
  - @gigadrive/sdk@0.8.5

## 2.6.0

### Minor Changes

- Add optional type-safe `gigadrive.ts` config file support (plus `gigadrive.mts`/`.cts`/`.js`/`.mjs`/`.cjs` variants) and `gigadrive.json` discovery. A module config takes precedence over YAML/JSON when both exist; existing YAML/JSON configs continue to work unchanged. The new `defineConfig` helper is available from the dependency-free `@gigadrive/network-config/define-config` subpath (also re-exported from the package root). ([#470](https://github.com/Gigadrive/sdk/pull/470))

### Patch Changes

- Updated dependencies [[`e5eb657`](https://github.com/Gigadrive/sdk/commit/e5eb657b535138b32c22d2af2c47355e3d596222), [`532ed1b`](https://github.com/Gigadrive/sdk/commit/532ed1bea4fa1b52d8073108cc1669f5dbcd5b7e)]:
  - @gigadrive/network-config@4.6.0
  - @gigadrive/sdk@0.8.4

## 2.5.38

### Patch Changes

- Updated dependencies [[`87320e0`](https://github.com/Gigadrive/sdk/commit/87320e021d6324466ddb9b5d7996ec439f9ce54d)]:
  - @gigadrive/network-config@4.5.0
  - @gigadrive/sdk@0.8.3

## 2.5.37

### Patch Changes

- Updated dependencies [[`d25a45b`](https://github.com/Gigadrive/sdk/commit/d25a45bdeebbcbc6d12f31b71ef48e9f818a1fc4)]:
  - @gigadrive/sdk@0.8.2

## 2.5.36

### Patch Changes

- Updated dependencies [[`dbc5315`](https://github.com/Gigadrive/sdk/commit/dbc531570d16a5fb87c118d02869ac14c23fd37b)]:
  - @gigadrive/sdk@0.8.1

## 2.5.35

### Patch Changes

- Updated dependencies [[`4966169`](https://github.com/Gigadrive/sdk/commit/4966169c6ad510da7627f32383e5e06634de624f)]:
  - @gigadrive/sdk@0.8.0
  - @gigadrive/network-config@4.4.0

## 2.5.34

### Patch Changes

- Updated dependencies [[`bb560e5`](https://github.com/Gigadrive/sdk/commit/bb560e5357de9f5ffe0a611a9cc24e68db01e567)]:
  - @gigadrive/network-config@4.3.7
  - @gigadrive/sdk@0.7.28

## 2.5.33

### Patch Changes

- Updated dependencies [[`50fddf4`](https://github.com/Gigadrive/sdk/commit/50fddf41404c8ac6627355ff166aa52c30afc7a6)]:
  - @gigadrive/network-config@4.3.6
  - @gigadrive/sdk@0.7.27

## 2.5.32

### Patch Changes

- Updated dependencies [[`10ceb01`](https://github.com/Gigadrive/sdk/commit/10ceb01d7926b0d4ad8edf3cda841eb467f816c4)]:
  - @gigadrive/network-config@4.3.5
  - @gigadrive/sdk@0.7.26

## 2.5.31

### Patch Changes

- Updated dependencies [[`ae7a4ab`](https://github.com/Gigadrive/sdk/commit/ae7a4abf09180d7e624d0931b24c3080e1e89a44)]:
  - @gigadrive/network-config@4.3.4
  - @gigadrive/sdk@0.7.25

## 2.5.30

### Patch Changes

- Updated dependencies [[`50d11e6`](https://github.com/Gigadrive/sdk/commit/50d11e6d3912634aab1cef9c5e5923bfe6013de0)]:
  - @gigadrive/network-config@4.3.3
  - @gigadrive/sdk@0.7.24

## 2.5.29

### Patch Changes

- Updated dependencies [[`e3c4946`](https://github.com/Gigadrive/sdk/commit/e3c494682ecedc8a7bbe0104648ced5c72e90b7e)]:
  - @gigadrive/network-config@4.3.2
  - @gigadrive/sdk@0.7.23

## 2.5.28

### Patch Changes

- Updated dependencies [[`ddbd1f9`](https://github.com/Gigadrive/sdk/commit/ddbd1f9570856a962137e789dc59ab0eeb30f678)]:
  - @gigadrive/network-config@4.3.1
  - @gigadrive/sdk@0.7.22

## 2.5.27

### Patch Changes

- Updated dependencies [[`3344f62`](https://github.com/Gigadrive/sdk/commit/3344f62cb228b4288b222bf18ad2f5a079f6511c)]:
  - @gigadrive/network-config@4.3.0
  - @gigadrive/sdk@0.7.21

## 2.5.26

### Patch Changes

- Updated dependencies [[`861844d`](https://github.com/Gigadrive/sdk/commit/861844dac583a36ffe3e0141af8e408913a16aec)]:
  - @gigadrive/network-config@4.2.0
  - @gigadrive/sdk@0.7.20

## 2.5.25

### Patch Changes

- Updated dependencies [[`5257ede`](https://github.com/Gigadrive/sdk/commit/5257edeb6b808e9bf440c4ed7e07d72dc122cf12)]:
  - @gigadrive/network-config@4.1.0
  - @gigadrive/sdk@0.7.19

## 2.5.24

### Patch Changes

- Updated dependencies [[`0978f20`](https://github.com/Gigadrive/sdk/commit/0978f206c352414e07f1fda7e09d36b8cdfc8bc0), [`fefd5fa`](https://github.com/Gigadrive/sdk/commit/fefd5fa9edfd309be88dc9efed39f674f7b1b135)]:
  - @gigadrive/commons@2.2.0
  - @gigadrive/network-config@4.0.0
  - @gigadrive/sdk@0.7.18

## 2.5.23

### Patch Changes

- Updated dependencies [[`0edfa5e`](https://github.com/Gigadrive/sdk/commit/0edfa5e0317a21b84452d84bb3985dd0f6fdaf7c)]:
  - @gigadrive/network-config@3.4.17
  - @gigadrive/sdk@0.7.17

## 2.5.22

### Patch Changes

- Updated dependencies [[`296e491`](https://github.com/Gigadrive/sdk/commit/296e49130395f1977565a6207c5eb430eaec5d8a)]:
  - @gigadrive/network-config@3.4.16
  - @gigadrive/sdk@0.7.16

## 2.5.21

### Patch Changes

- Updated dependencies [[`d2ff4df`](https://github.com/Gigadrive/sdk/commit/d2ff4dfd5a04941114838194f5f9859a51a5b9f4), [`60e22e0`](https://github.com/Gigadrive/sdk/commit/60e22e06cd0aad6b394a57e230537c7179bfa39d)]:
  - @gigadrive/network-config@3.4.15
  - @gigadrive/sdk@0.7.15

## 2.5.20

### Patch Changes

- Updated dependencies [[`d300e34`](https://github.com/Gigadrive/sdk/commit/d300e34dfd51de975754b0a1d4422d6beff13234)]:
  - @gigadrive/network-config@3.4.14
  - @gigadrive/sdk@0.7.14

## 2.5.19

### Patch Changes

- Updated dependencies [[`23a8fb3`](https://github.com/Gigadrive/sdk/commit/23a8fb30a46dc22998fdb1266502e2d0b3d74c53)]:
  - @gigadrive/network-config@3.4.13
  - @gigadrive/sdk@0.7.13

## 2.5.18

### Patch Changes

- Updated dependencies [[`53e9b24`](https://github.com/Gigadrive/sdk/commit/53e9b2470dca3a010dd174e0d8c383b8cafc1c1b)]:
  - @gigadrive/network-config@3.4.12
  - @gigadrive/sdk@0.7.12

## 2.5.17

### Patch Changes

- Updated dependencies [[`0065c5f`](https://github.com/Gigadrive/sdk/commit/0065c5ff15a8d7944e2b56822cf4bf948451509e)]:
  - @gigadrive/network-config@3.4.11
  - @gigadrive/sdk@0.7.11

## 2.5.16

### Patch Changes

- Updated dependencies [[`7fed891`](https://github.com/Gigadrive/sdk/commit/7fed8915e144a8fc87b2f2f52290c86e7d05b80f)]:
  - @gigadrive/network-config@3.4.10
  - @gigadrive/sdk@0.7.10

## 2.5.15

### Patch Changes

- Updated dependencies [[`26918e7`](https://github.com/Gigadrive/sdk/commit/26918e7469c99e625a791a0e0eebd527860b4dfc)]:
  - @gigadrive/network-config@3.4.9
  - @gigadrive/sdk@0.7.9

## 2.5.14

### Patch Changes

- Emit an image filename extension that Bunny Optimizer recognizes for extensionless and dynamic Next.js image sources. ([#366](https://github.com/Gigadrive/sdk/pull/366))

- Persist the incremental-cache envelope required by Next.js so ISR entries can be read after regeneration. ([#368](https://github.com/Gigadrive/sdk/pull/368))

- Updated dependencies [[`aaecb15`](https://github.com/Gigadrive/sdk/commit/aaecb15eb4676c5b109cd1ba76746d0bbf03f210), [`d7ebdfc`](https://github.com/Gigadrive/sdk/commit/d7ebdfcce9f2156272a21cc52031ef696d4abec3)]:
  - @gigadrive/network-config@3.4.8
  - @gigadrive/sdk@0.7.8

## 2.5.13

### Patch Changes

- Updated dependencies [[`ea03062`](https://github.com/Gigadrive/sdk/commit/ea0306202eb4c89e96c0a4c73437d610181f2ceb)]:
  - @gigadrive/network-config@3.4.7
  - @gigadrive/sdk@0.7.7

## 2.5.12

### Patch Changes

- Updated dependencies [[`b5d430b`](https://github.com/Gigadrive/sdk/commit/b5d430b082124c33a1ebd6c239cc8eeb9beb320d)]:
  - @gigadrive/network-config@3.4.6
  - @gigadrive/sdk@0.7.6

## 2.5.11

### Patch Changes

- Updated dependencies [[`8dfb7a4`](https://github.com/Gigadrive/sdk/commit/8dfb7a4ac337a1c87cada7d571c1804a79c973e6)]:
  - @gigadrive/network-config@3.4.5
  - @gigadrive/sdk@0.7.5

## 2.5.10

### Patch Changes

- Updated dependencies [[`759d1ee`](https://github.com/Gigadrive/sdk/commit/759d1ee11f0d136ef4200d7ac9cb0d7f9f776680)]:
  - @gigadrive/network-config@3.4.4
  - @gigadrive/sdk@0.7.4

## 2.5.9

### Patch Changes

- Updated dependencies [[`e30cc34`](https://github.com/Gigadrive/sdk/commit/e30cc34dcaed19ae93ee599601649bd92161cea4)]:
  - @gigadrive/network-config@3.4.3
  - @gigadrive/sdk@0.7.3

## 2.5.8

### Patch Changes

- Updated dependencies [[`4645c12`](https://github.com/Gigadrive/sdk/commit/4645c1200947e508fce5c29f8200dd11fed77fec)]:
  - @gigadrive/network-config@3.4.2
  - @gigadrive/sdk@0.7.2

## 2.5.7

### Patch Changes

- Updated dependencies [[`b281599`](https://github.com/Gigadrive/sdk/commit/b281599530e0ae02df3fa98028d1f9b509364a93)]:
  - @gigadrive/network-config@3.4.1
  - @gigadrive/sdk@0.7.1

## 2.5.6

### Patch Changes

- Allow CLI API commands to use non-interactive SDK bearer, client-credential, or refresh-token environment credentials. ([#347](https://github.com/Gigadrive/sdk/pull/347))

## 2.5.5

### Patch Changes

- Updated dependencies [[`7778b12`](https://github.com/Gigadrive/sdk/commit/7778b12937dc3ee2046e632e4d11c78cf502db90)]:
  - @gigadrive/network-config@3.4.0
  - @gigadrive/sdk@0.7.0
  - @gigadrive/build-utils@1.0.3

## 2.5.4

### Patch Changes

- Updated dependencies [[`1ba4b4c`](https://github.com/Gigadrive/sdk/commit/1ba4b4cd59b1ceb12f146b18fc4ecb31dca6576d)]:
  - @gigadrive/network-config@3.3.2

## 2.5.3

### Patch Changes

- Updated dependencies [[`1f83908`](https://github.com/Gigadrive/sdk/commit/1f839081e04412b78e5fe06d137d4f62636d9fbb)]:
  - @gigadrive/network-config@3.3.1

## 2.5.2

### Patch Changes

- Type deployment debug logs returned by the Network API. ([#335](https://github.com/Gigadrive/sdk/pull/335))

- Updated dependencies [[`b9e6a4d`](https://github.com/Gigadrive/sdk/commit/b9e6a4d98a4c124dbb01e5c03e96b923af4e9b1b)]:
  - @gigadrive/sdk@0.6.1

## 2.5.1

### Patch Changes

- Stop requesting application-bound AI Gateway governance scopes during CLI login. ([#332](https://github.com/Gigadrive/sdk/pull/332))

- Exclude dependencies, repository metadata, and project-ignored files from deployment archives by default. ([#334](https://github.com/Gigadrive/sdk/pull/334))

## 2.5.0

### Minor Changes

- Add application creation to the SDK and CLI, and make `gigadrive deploy` automatically create and link an application for an unlinked project. ([#330](https://github.com/Gigadrive/sdk/pull/330))

### Patch Changes

- Updated dependencies [[`3c48fdb`](https://github.com/Gigadrive/sdk/commit/3c48fdbfaee987aa4988671fd8a398419202f780)]:
  - @gigadrive/sdk@0.6.0

## 2.4.4

### Patch Changes

- Updated dependencies [[`4d78524`](https://github.com/Gigadrive/sdk/commit/4d78524d786bd3e88d9aa5cd73b643859310221e)]:
  - @gigadrive/network-config@3.3.0

## 2.4.3

### Patch Changes

- Updated dependencies [[`657690c`](https://github.com/Gigadrive/sdk/commit/657690c7f5617981eb636375f4078b29443e216f)]:
  - @gigadrive/network-config@3.2.0

## 2.4.2

### Patch Changes

- Updated dependencies [[`5cd4a03`](https://github.com/Gigadrive/sdk/commit/5cd4a033ecd5d682ca3789c9c8eeb92fb727d086)]:
  - @gigadrive/build-utils@1.0.2
  - @gigadrive/network-config@3.1.2

## 2.4.1

### Patch Changes

- Updated dependencies [[`b36412e`](https://github.com/Gigadrive/sdk/commit/b36412e07e2aa9008828339b1f10592fca79f304)]:
  - @gigadrive/sdk@0.5.0

## 2.4.0

### Minor Changes

- Replace the CLI login's local callback server with the OAuth 2.0 Device Authorization Grant (RFC 8628). ([#311](https://github.com/Gigadrive/sdk/pull/311))

  `gigadrive login` no longer starts a local HTTP server or binds an ephemeral port to catch a
  browser redirect. Instead it requests a device/user code, opens your browser to the verification
  page (with the code prefilled), and polls for approval — so login now works cleanly over SSH, in
  containers, and other headless environments. When run in a TTY the browser opens automatically and
  you can press `c` to copy the verification URL; in a non-interactive shell it prints the URL and
  code and polls without a browser.

### Patch Changes

- Updated dependencies [[`3305e61`](https://github.com/Gigadrive/sdk/commit/3305e61c0f08930003abe05dc64664c1e269dbd1)]:
  - @gigadrive/sdk@0.4.0

## 2.3.0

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

### Patch Changes

- Updated dependencies [[`b85680a`](https://github.com/Gigadrive/sdk/commit/b85680a5737a1bbc999e44e95020e2b1f883417d)]:
  - @gigadrive/sdk@0.3.0

## 2.2.0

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

### Patch Changes

- Updated dependencies [[`a8c8233`](https://github.com/Gigadrive/sdk/commit/a8c823343e32ab6338004575b874dcfe9c5d46da), [`e5da96a`](https://github.com/Gigadrive/sdk/commit/e5da96a0e288fa1319a6503db003a36bb0ee79b7)]:
  - @gigadrive/sdk@0.2.0

## 2.1.3

### Patch Changes

- Updated dependencies [[`d4ac36f`](https://github.com/Gigadrive/sdk/commit/d4ac36f6f3a23d16b7f974e692b49d1fa1c8c185)]:
  - @gigadrive/network-config@3.1.1

## 2.1.2

### Patch Changes

- Updated dependencies [[`e0d2ff0`](https://github.com/Gigadrive/sdk/commit/e0d2ff036883cd29ce6be2c105b0b9b60aa1c7b3)]:
  - @gigadrive/network-config@3.1.0

## 2.1.1

### Patch Changes

- Updated dependencies [[`f2dd03b`](https://github.com/Gigadrive/sdk/commit/f2dd03bd48b282c9be3d26e380647671cf0d4a5a)]:
  - @gigadrive/network-config@3.0.1

## 2.1.0

### Minor Changes

- refactor: move architecture from Commander to Effect ([#266](https://github.com/Gigadrive/sdk/pull/266))

- Add framework auto-detection for zero-config deployments and migrate config parsing to Effect services. ([#268](https://github.com/Gigadrive/sdk/pull/268))

  **Framework auto-detection:** Projects using supported frameworks (Next.js, Nuxt, Remix, SvelteKit, Astro, Vite, Hono, Elysia, Express, Fastify, NestJS, Laravel, Symfony) can now be deployed without a `gigadrive.yaml` — the CLI detects the framework from project dependencies and generates appropriate build commands, entrypoints, routes, and runtime settings. When a config file is present alongside a detected framework, user settings take precedence while framework defaults fill gaps.

  **Effect-based config pipeline:** The config parsing internals (`RawConfigReader`, `SchemaValidator`, `V4ConfigParser`, `VercelBuildOutputParser`) are now Effect services using `@effect/platform` FileSystem, replacing direct `node:fs` calls and the `mock-fs` test dependency with injectable, testable layers.

### Patch Changes

- Updated dependencies [[`7a69f89`](https://github.com/Gigadrive/sdk/commit/7a69f89288ea4f2a0247ff75fae2a158e9f2bfe4)]:
  - @gigadrive/network-config@3.0.0

## 2.0.0

### Major Changes

- - add CLI login with `gigadrive login` command, as well as `gigadrive whoami` to show the currently authenticated user information ([#182](https://github.com/Gigadrive/sdk/pull/182))

## 1.1.2

### Patch Changes

- update dependencies ([#232](https://github.com/Gigadrive/sdk/pull/232))

- Updated dependencies [[`0a55d51`](https://github.com/Gigadrive/sdk/commit/0a55d51d3e7ac003b1524b0781c0e8849105f24a)]:
  - @gigadrive/network-config@2.1.2
  - @gigadrive/build-utils@1.0.1
  - @gigadrive/commons@2.1.1

## 1.1.1

### Patch Changes

- Updated dependencies [[`d76b8aa`](https://github.com/Gigadrive/sdk/commit/d76b8aaea3f81ddc010271a9a50d61f650989b9a)]:
  - @gigadrive/network-config@2.1.1

## 1.1.0

### Minor Changes

- add debug config command ([#36](https://github.com/Gigadrive/sdk/pull/36))

### Patch Changes

- fix vercel-related issues and restructure some of the code ([#46](https://github.com/Gigadrive/sdk/pull/46))

- Updated dependencies [[`9e06f36`](https://github.com/Gigadrive/sdk/commit/9e06f3638a51c01c72050f8f9c12eb51c3851966)]:
  - @gigadrive/network-config@2.1.0
  - @gigadrive/commons@2.1.0

## 1.0.2

### Patch Changes

- Updated dependencies [[`62008e5`](https://github.com/Gigadrive/sdk/commit/62008e5f2eb6e16d4a2e33264b57142cf3c1c40d)]:
  - @gigadrive/network-config@2.0.4

## 1.0.1

### Patch Changes

- remove dirname function ([#32](https://github.com/Gigadrive/sdk/pull/32))

- Updated dependencies [[`14d00a2`](https://github.com/Gigadrive/sdk/commit/14d00a2a90deca6f611e1962667556e6b1655297)]:
  - @gigadrive/commons@2.0.0
  - @gigadrive/network-config@2.0.3

## 1.0.0

### Major Changes

- added new commons functions, fixed schema and CLI issues ([#28](https://github.com/Gigadrive/sdk/pull/28))

### Patch Changes

- Updated dependencies [[`e41be7a`](https://github.com/Gigadrive/sdk/commit/e41be7a8798ad53e58438bfb0c78324b47344c72)]:
  - @gigadrive/commons@1.1.0
  - @gigadrive/network-config@2.0.2

## 0.0.4

### Patch Changes

- Updated dependencies [[`75c09ee`](https://github.com/Gigadrive/sdk/commit/75c09ee52836b7798b5235f215924661735ef7f2)]:
  - @gigadrive/network-config@2.0.1

## 0.0.3

### Patch Changes

- fixed exports and typings ([#19](https://github.com/Gigadrive/sdk/pull/19))

- Updated dependencies [[`04703f1`](https://github.com/Gigadrive/sdk/commit/04703f1a9a3adb76994b25c08b840f8cbde4cb84)]:
  - @gigadrive/network-config@2.0.0
  - @gigadrive/build-utils@1.0.0

## 0.0.2

### Patch Changes

- Updated dependencies [[`45f65ed`](https://github.com/Gigadrive/sdk/commit/45f65ed1e6428a248c71c792a17c7c9b6eeb8c39)]:
  - @gigadrive/network-config@1.1.0
  - @gigadrive/build-utils@0.1.0
