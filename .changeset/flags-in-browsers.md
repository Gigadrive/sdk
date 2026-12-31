---
'@gigadrive/sdk': minor
---

Read feature flags in a browser without a server of your own. `<FlagsProvider clientKey="..." user={user.id}>` loads the values of the flags that are visible to browsers, keeps them fresh, and drops them as soon as somebody else signs in. `useFlagsReady()` says when they arrived. `@gigadrive/sdk/flags/client` has the same without React as `createBrowserFlags()`. Passing `values` that your own server decided works as before.
