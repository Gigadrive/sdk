---
'gigadrive': patch
---

Several `gigadrive` processes sharing one sign-in (CI matrix jobs, scripts, agents) no longer fail with "Refresh token is invalid or expired" or log each other out. A process now refreshes the sign-in under a lock in `~/.gigadrive`, and a process that waited uses the token the other one saved instead of spending the refresh token it just rotated. The auth file is written atomically.
