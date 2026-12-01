---
'@gigadrive/network-config': minor
'@gigadrive/sdk': minor
---

Add SQLite databases:

- `gigadrive.yaml` accepts databases under `services`, either as a list (`- type: database`, with an optional `name` that defaults to `main` and an optional `engine: sqlite`) or, next to storage buckets and queues, as `services.databases` keyed by name. Each declared name becomes one `{ type: 'database', name, engine: 'sqlite' }` entry in the normalized config. Names must match `^[a-z][a-z0-9-]{0,62}$` and be unique.
- `services.redis` and `services.postgres` now fail validation with a "not available yet" message instead of being accepted without effect. They are kept in the TypeScript types as deprecated.
- `@gigadrive/sdk/database` exports `database(name?)`, which returns a `@libsql/client` client from `GIGADRIVE_DATABASE_<NAME>_URL` and `GIGADRIVE_DATABASE_<NAME>_TOKEN`. Without a name it uses the `main` database and falls back to `LIBSQL_URL` and `LIBSQL_AUTH_TOKEN`. `@libsql/client` is an optional peer dependency that only this entry point needs.
