---
'@gigadrive/sdk': minor
---

Read environments with up to 10,000 feature flags and 16 MiB of rules. Before, it was 500 flags and 1 MiB. Large rules are checked in short steps, so a server goes on answering requests when a publication arrives. `@gigadrive/sdk/flags/evaluator` has this as `parseFlagSnapshotAsync` and `decodeFlagSnapshotAsync`. Both take a `signal` to give up.

`setAccess` of the flags resource can now change `reports` alone.
