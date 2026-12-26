# @gigadrive/workflow-world

Runs apps built with the open source [Workflow SDK](https://workflow-sdk.dev) (`workflow` version 5) on
[Gigadrive Network](https://docs.gigadrive.de/network). It is a World: the part of the Workflow SDK that stores runs
and delivers their messages.

- Runs, steps, hooks and streams are stored in an SQLite database of the environment.
- Messages go through a [Gigadrive Network queue](https://docs.gigadrive.de/network/queues), so a run survives restarts,
  new deployments and long sleeps.

## On Gigadrive Network

There is nothing to install or configure. A deployment that contains workflows gets this package, a database and a queue
by itself. The console lists the runs under **Workflows**, with the steps, output and errors of each.

## Anywhere else

```bash
npm install @gigadrive/workflow-world
```

Set `WORKFLOW_TARGET_WORLD=@gigadrive/workflow-world` when you build and when you run the app. To run it, also set:

| Variable                                | Value                                                                |
| --------------------------------------- | -------------------------------------------------------------------- |
| `GIGADRIVE_DATABASE_WORKFLOW_SDK_URL`   | URL of a libSQL database, `https://` or `libsql://`                  |
| `GIGADRIVE_DATABASE_WORKFLOW_SDK_TOKEN` | Token for the database, if it needs one                              |
| `GIGADRIVE_APPLICATION_ID`              | The application whose queue delivers the messages                    |
| `GIGADRIVE_BEARER_TOKEN`                | API token that may create the application's queues and send messages |
| `GIGADRIVE_QUEUE_SIGNING_SECRET`        | The secret the application's queues sign their deliveries with       |

The tables are created on first use. Their names start with `wf_`.

To use a database client or a queue of your own, create the World yourself:

```ts
import { createWorld } from '@gigadrive/workflow-world';
import { createClient } from '@libsql/client';
import { setWorld } from 'workflow/runtime';

setWorld(createWorld({ database: { client: createClient({ url: 'file:workflows.db' }) } }));
```

## Limits

- The result of a step, the input or the result of a run, the payload of a hook and one chunk of a stream can each be up
  to 1.95 MB, after the compression the Workflow SDK applies. A larger one fails with a message that says so. Keep large
  files in file storage and pass their path.
- The arguments of `start()` can be up to about 750 KB, because they also travel in the first queue message.
- The queue has to deliver a message at least 50 times (`maxAttempts`). A new queue does. A queue that exists already
  keeps its own limit, so raise it if it is lower. The Workflow SDK records why a run failed after 48 deliveries, so a
  queue that gives up earlier leaves the run open.
- A database has one writer at a time, so all runs of an environment share its write speed.
- Finished runs are kept until you delete them. `deleteRuns([runId])` from `workflow/api` deletes what they stored and
  makes room in the database again.

## License

Apache-2.0. Parts are ported from the Workflow SDK, see [NOTICE](./NOTICE).
