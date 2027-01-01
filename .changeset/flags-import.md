---
'@gigadrive/sdk': minor
---

`client.flags.import` creates any number of flags with their rules in one environment, for example to move from another tool. Up to 500 of them go live together in one publication. It never replaces rules that are live, and you can repeat it after an error.

An `ApiError` says with `flag` and `flagPath` which feature flag the problem is in, and where.
