---
'gigadrive': minor
'@gigadrive/sdk': minor
---

Environment variables, logs and queues in the CLI:

- `env set --env` takes the environment's name, slug or ID (`--env production`), and the new `env environments` lists an application's environments with their slugs and IDs.
- `env set` updates a variable that already exists with the same key in the same scope and environment, printing `Updated KEY.` (`Updated KEY in Production.` with `--env`) instead of failing. An existing sensitive variable stays sensitive.
- New `gigadrive logs`: recent routed requests and runtime output (stdout/stderr), filtered with `--since`, `--status` (`404` or `5xx`), `--path`, `--method`, `--kind`, `--stream`, `--search`, `--env` and `--deployment`, paged with `--limit` and `--cursor`, and `--json`.
- New `gigadrive queues list`, `queues messages <queue> [message-id]` (`--state ready|scheduled|inflight|dead`), `queues dead-letters <queue>` and `queues redrive <queue> [message-ids...]`, in the `production` environment unless `--env` says otherwise.

The SDK adds `client.applications.environments(applicationId)` and `client.applications.logs.list(applicationId, query)` for the application activity feed.
