---
'@gigadrive/sdk': minor
---

Add background workflows. `workflow()` from `@gigadrive/sdk/workflows` defines a function whose steps are retried and recorded, so it survives crashes, deployments and sleeps of up to a year. `serve()` is the route that Gigadrive Network runs them through, `simulateWorkflow()` runs one in a test, and `client.workflows` starts, lists, cancels and retries runs by name.
