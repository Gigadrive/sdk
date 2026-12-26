---
'@gigadrive/network-config': minor
---

Limit how many HTTP requests one copy of a function takes at once with `http_max_concurrency` (1 to 32), and set how long a request may wait for a free slot with `http_max_wait` (1 to 30 seconds). Both are optional and work for entries of `functions` and for container functions in `containers`. Without them, nothing changes: the platform defaults apply. They take effect with a new deployment, once Gigadrive Network supports them.
