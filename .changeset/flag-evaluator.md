---
'@gigadrive/sdk': minor
---

Add `@gigadrive/sdk/flags/evaluator`, a pure evaluator for boolean and string feature flags. It strictly decodes flag snapshots in wire format v1, decides a flag with its reason, and assigns stable percentage buckets that are the same in Node.js, edge runtimes and browsers. The golden fixtures ship with the package under `@gigadrive/sdk/fixtures/flags/v1/`.
