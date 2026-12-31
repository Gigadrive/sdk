---
'@gigadrive/sdk': minor
---

Read feature flags in a browser without a server of your own. `<FlagsProvider clientKey="..." user={user.id}>` loads the values of the flags that are visible to browsers, keeps them fresh, and drops them as soon as somebody else signs in. `useFlagsReady()` says when they arrived. `@gigadrive/sdk/flags/client` has the same without React as `createBrowserFlags()`. Passing `values` that your own server decided works as before. `FlagsProviderProps` is a union now, so an interface that extends it has to extend `ServerFlagsProviderProps` or `BrowserFlagsProviderProps`.

`client.flags.create` and `client.flags.update` take `clientVisible`, and `client.flags.getAccess` returns the `clientKey` of an environment. Deciding a percentage takes much less time in Node.js, and so does comparing an attribute with a long list.
