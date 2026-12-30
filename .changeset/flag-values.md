---
'@gigadrive/sdk': minor
---

Feature flags can have numbers and JSON objects. Read them with `flags.number()` and `flags.json()`, in `clientFlags` and with `useFlag()`. A JSON value that lacks a field of your fallback counts as the wrong type, so you get the fallback. The evaluator reads wire format v2 next to v1, and releases before this one go on with their boolean and string flags.

Add `@gigadrive/sdk/flags/openfeature`, a provider for `@openfeature/server-sdk` that decides with the reader from `createFlags()`. The OpenFeature SDK is an optional peer dependency.
