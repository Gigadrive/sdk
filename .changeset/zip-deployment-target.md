---
'@gigadrive/sdk': minor
'gigadrive': minor
---

Choose a ZIP deployment environment with `gigadrive deploy --target preview|production` or the SDK's `deployments.create({ applicationId, target })`. ZIP uploads still default to Preview. Use `--json` to read the selected target and final deployment status.
