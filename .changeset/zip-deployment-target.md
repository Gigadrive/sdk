---
'@gigadrive/sdk': minor
'gigadrive': minor
---

Choose a ZIP deployment environment with `gigadrive deploy --target preview|production` or the SDK's `deployments.create({ applicationId, target })`. ZIP uploads still default to Preview. Use `--json` to read the selected target and final deployment status.

`CreateDeploymentInput` is now a union that prevents combining `target` with `gitSource`. If you extended the previous interface, use a type intersection instead.
