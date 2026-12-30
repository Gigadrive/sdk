---
'@gigadrive/sdk': minor
---

Add `@gigadrive/sdk/flags`. `createFlags()` reads the feature flags of an environment on a server and decides them in the process, with the credential of a Gigadrive Function or a flag key. Decisions never throw: they use the last known rules while the API cannot be reached, and your fallback without any. Add `client.flags` to create flags, publish rules and manage segments, schedules and keys.

`AuthenticationError` now has the `code` and `retryAfterSeconds` of the token endpoint, and `paginate` also accepts pages whose last `nextCursor` is `null`.
