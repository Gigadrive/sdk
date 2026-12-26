# @gigadrive/workflow-world

## 0.1.0

### Minor Changes

- Run apps built with the Workflow SDK (`workflow` version 5) on Gigadrive Network without any configuration. The new package `@gigadrive/workflow-world` stores runs, hooks and streams in the environment's workflow database and sends their messages over a queue. `createWorkflowQueue()` in `@gigadrive/sdk` now follows the queue contract of version 5: it delivers the messages of a run in order, reports the attempt and the send time of a delivery, retries failed sends and splits large batches. Its `queueSettings` now add to the default settings of the queue instead of replacing them, and a `maxAttempts` below 50 in them is raised to 50, so that a run whose message keeps failing is recorded as failed. A queue that exists already keeps its own limit unless `queueSettings` names one. ([#708](https://github.com/Gigadrive/sdk/pull/708))
