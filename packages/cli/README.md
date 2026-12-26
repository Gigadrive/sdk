# Gigadrive CLI

Deploy a supported framework from its project directory without a Gigadrive
configuration file:

```bash
pnpm dlx gigadrive login
pnpm dlx gigadrive deploy
```

For an unlinked project, `deploy` selects the authenticated user's organization,
creates a Network application, saves the local `.gigadrive/project.json` link,
auto-detects the framework, and deploys it. Use `--org` when the user belongs to
multiple organizations and a non-interactive deployment must select one.

Applications can also be created independently:

```bash
pnpm dlx gigadrive apps create --org <organization-id> --name <application-name>
```

The legacy `gigadrive platform deploy` command remains available as an alias for
`gigadrive deploy`.

## ZIP deployment targets

`gigadrive deploy` builds in Preview by default, regardless of the current
branch or local project link. Choose Production explicitly to build with
Production variables in one step.

```bash
gigadrive deploy --target preview
gigadrive deploy --target production --json
```

Production requires an application without a Git connection. The same signed-in
owner or admin must have `network:deployments:trigger` and
`network:deployments:write` throughout the upload. A denied request stops the
deployment without falling back to Preview. The CLI also needs
`network:deployments:read` to follow the build.

The CLI prints the target before uploading. With `--json`, progress and build
logs go to stderr. The final JSON object on stdout includes `deploymentId`,
`target`, `status` and, when available, `url`. If an unlinked project has
multiple organizations to choose from, pass `--org` or `--app` with `--json`
to skip the interactive picker.

## Environment variables

```bash
gigadrive env environments                              # slugs, names and IDs of the application's environments
gigadrive env set API_URL=https://api.example.com       # application-wide
gigadrive env set STRIPE_KEY=sk_live_... --sensitive --env production   # one environment, by name, slug or ID
gigadrive env set LOG_LEVEL=debug --org <organization-id>
gigadrive env list
gigadrive env rm API_URL
gigadrive env pull                                      # write non-sensitive values to .env.local
```

`env set` updates the variable in place when the key already exists in that
scope and environment (`Updated KEY.` instead of `Set KEY.`, or
`Updated KEY in Production.` with `--env`). A sensitive variable stays
sensitive.

## Logs

`gigadrive logs` prints the application's recent routed requests and runtime
output (stdout/stderr), oldest first:

```bash
gigadrive logs --since 1h                       # everything from the last hour
gigadrive logs --status 5xx --path /api         # failing API requests
gigadrive logs --kind runtime --stream stderr   # what your functions wrote to stderr
gigadrive logs --env preview --search timeout --json
```

It shows 50 entries (`--limit`, up to 200); the line on stderr gives the
`--cursor` for older entries. With `--json` it prints the API page as is:
newest first, with the cursor in `nextCursor`.

## Queues

Queue commands default to the `production` environment; pass `--env` for
another one.

```bash
gigadrive queues list                           # depth and dead letters per queue
gigadrive queues messages emails                # ready messages (--state scheduled|inflight|dead)
gigadrive queues messages emails <message-id>   # one message, body in full
gigadrive queues dead-letters emails
gigadrive queues redrive emails                 # retry every dead letter, or pass message IDs
```

## Workflows

Workflow commands default to the `production` environment, like the queue
commands. They work with the workflows your deployment serves through
`@gigadrive/sdk/workflows`.

```bash
gigadrive workflows list                        # unfinished runs and the next scheduled run
gigadrive workflows runs crawl-site --status failed
gigadrive workflows get <run-id>                # steps, input, output and error
gigadrive workflows start crawl-site --input '{"url":"https://example.com"}'
gigadrive workflows cancel <run-id>             # or retry <run-id>
gigadrive workflows event <run-id> approved --payload '{"by":"jane"}'
```

`start` takes `--delay`, `--idempotency-key` and `--concurrency-key`, and every
command takes `--json`. If you signed in with an older CLI, run `gigadrive
login` once more to grant the permission.

## microVMs

microVMs are isolated Linux machines for running code. `gigadrive vm` is an
alias of `gigadrive microvms`.

```bash
gigadrive vm create --image node22 --port 3000 --timeout 30m   # waits until it runs, prints the ID and preview URLs
gigadrive vm exec <id> -- npm install                           # streams output, exits with its code
gigadrive vm exec <id> -- 'ls -la | wc -l'                      # one quoted argument runs through /bin/sh -c
gigadrive vm cp ./app vm:<id>:/app                              # copy in (directories are recursive, 8 files at a time)
gigadrive vm cp vm:<id>:/app/dist ./dist                        # and out
gigadrive vm shell <id>                                         # interactive terminal
gigadrive vm ls                                                 # running microVMs (--all includes stopped)
gigadrive vm extend <id> 1h                                     # stop it one hour from now
gigadrive vm network <id> --deny-egress                         # cut its internet while it runs
gigadrive vm pause <id> && gigadrive vm resume <id>             # keep memory and processes, stop paying for CPU
gigadrive vm snapshot <id> --name after-install                 # capture it; it keeps running
gigadrive vm snapshots ls                                       # and `snapshots get|rm <snapshot-id>`
gigadrive vm fork <snapshot-id> --port 3000                     # a new microVM from the snapshot
gigadrive vm stop <id> && gigadrive vm rm <id>
gigadrive vm images create py-ml --from python:3.13 --wait      # custom images (or --dockerfile ./Dockerfile)
```

`create` takes `--vcpus`, `--memory` and `--disk` (MiB), `--env KEY=VALUE`,
`--metadata KEY=VALUE`, `--deny-egress` and `--app` (defaults to the linked
application). `create` and `fork` wait until the microVM runs, up to
`--wait-timeout` (default 8m), with a progress line on stderr, and fail if it
fails to start; `--no-wait` returns as soon as the API answers. `pause`,
`resume` and `snapshot` wait the same way, and every one of them takes `--json`.
`exec` takes `--cwd`, `--env`, `--user`, `--sudo`, `--timeout` and `-i` to
forward stdin. `cp` takes `--concurrency` (default 8) and retries a file after
a server or network error.

Errors print one line with what to do next; pass `--log-level debug` (before or
after the subcommand) for details and stack traces.
