---
'@gigadrive/workflow-world': minor
'@gigadrive/sdk': patch
---

Run apps built with the Workflow SDK (`workflow` version 5) on Gigadrive Network without any configuration. The new package `@gigadrive/workflow-world` stores runs, hooks and streams in the environment's workflow database and sends their messages over a queue. `createWorkflowQueue()` in `@gigadrive/sdk` now follows the queue contract of version 5: it delivers the messages of a run in order, reports the attempt and the send time of a delivery, retries failed sends and splits large batches. Its `queueSettings` now add to the default settings of the queue instead of replacing them, and `maxAttempts` is at least 50, so that a run whose message keeps failing is recorded as failed.
