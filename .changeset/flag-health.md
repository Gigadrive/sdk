---
'@gigadrive/sdk': minor
---

Pass the header `x-request-id` as `requestId` to `flags.forRequest()`, so that the health checks of a flag can compare how requests go with each variation. `client.flags.getHealth()`, `setHealth()` and `approveHealth()` manage these checks.
