---
'@gigadrive/sdk': minor
---

Report exposures and conversions to experiments with `flags.exposed()` and `flags.converted()`. Events are collected and sent in the background, and never hold up a decision. `flags.withdraw()` deletes what was reported about a user or an organization, and `flags.flush()` sends what waits. `decide()` returns a `receipt` when an experiment can count the decision. In `client.flags`, `setAccess` and `createKey` take `reports`.
