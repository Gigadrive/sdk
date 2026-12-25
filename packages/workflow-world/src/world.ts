import { createWorkflowQueue } from '@gigadrive/sdk';
import { mintedSpecVersion, type MessageId, type Queue, type World, type WorldCapabilities } from '@workflow/world';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Database, type DatabaseOptions } from './db/client.js';
import { createEvents } from './storage/events.js';
import { createHooks } from './storage/hook-reads.js';
import { RunCache } from './storage/run-cache.js';
import { createRuns } from './storage/runs.js';
import { createSteps } from './storage/steps.js';
import { createStreams } from './streamer.js';

/** Options for {@link createWorld}. A deployment on Gigadrive Network needs none of them. */
export interface WorldOptions {
  /**
   * Where runs, events and streams are stored. Defaults to the database the platform creates for
   * workflows, read from `GIGADRIVE_DATABASE_WORKFLOW_SDK_URL` and `GIGADRIVE_DATABASE_WORKFLOW_SDK_TOKEN`.
   */
  database?: DatabaseOptions;
  /** What delivers the messages of runs. Defaults to `createWorkflowQueue()` of `@gigadrive/sdk`. */
  queue?: Queue;
}

/** Names this deployment and no other one, unlike the ids of a local or self-hosted setup. */
const DEPLOYMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** When the platform stops waiting for a delivery's answer, in Unix milliseconds. */
const DEADLINE_HEADER = 'x-gigadrive-queue-deadline';

/** How long a stream writer collects chunks before it stores them. Every write is a commit on the database. */
const STREAM_FLUSH_INTERVAL_MS = 25;

const DELIVERIES = Symbol.for('@gigadrive/workflow-world//deliveries');

interface Delivery {
  /** Unix milliseconds at which the invocation that handles it ends, if known. */
  deadline: number | undefined;
}

/** Kept on `globalThis`, because a bundler can load this module more than once. */
const deliveries = (): AsyncLocalStorage<Delivery> =>
  ((globalThis as { [DELIVERIES]?: AsyncLocalStorage<Delivery> })[DELIVERIES] ??= new AsyncLocalStorage());

/** The earlier of the queue's lease on the delivery and the function's own time limit. */
function deadlineOf(request: Request): number | undefined {
  const lease = Number(request.headers.get(DEADLINE_HEADER) ?? Number.NaN);
  const timeout = Number(process.env.GIGADRIVE_TIMEOUT_MS ?? Number.NaN);
  const limits = [lease, Date.now() + timeout].filter((limit) => Number.isFinite(limit) && limit > 0);
  return limits.length === 0 ? undefined : Math.min(...limits);
}

/** Everything a queue may have. Listed, because a spread leaves out the methods of a class. */
const QUEUE_MEMBERS: Record<keyof Queue, true> = {
  getDeploymentId: true,
  queueAuthMode: true,
  invoke: true,
  isDeploymentUnavailableError: true,
  queue: true,
  queueBatch: true,
  createQueueHandler: true,
  registerHandler: true,
  registerRoute: true,
};

/** The queue as a part of the World, which records the deadline of each delivery. */
function withDeadline(queue: Queue): Queue {
  const members = (Object.keys(QUEUE_MEMBERS) as (keyof Queue)[]).flatMap((name) => {
    const member: unknown = Reflect.get(queue, name);
    if (member === undefined) return [];
    return [[name, typeof member === 'function' ? (member.bind(queue) as unknown) : member]];
  });
  return {
    ...(Object.fromEntries(members) as Queue),
    createQueueHandler(prefix, handler) {
      const serve = queue.createQueueHandler(prefix, handler);
      return (request) => deliveries().run({ deadline: deadlineOf(request) }, () => serve(request));
    },
  };
}

/** What this World guarantees. The runtime uses a feature only if it is listed. */
function capabilitiesOf(deploymentId: string | undefined) {
  return {
    // A hook's token stays reserved after its run ended, until `retentionUntil`.
    hookRetention: { active: true },
    // `start({ hook })`: the token, the run, its hook and `run_created` commit in one transaction, or the
    // refusal is recorded.
    atomicStartHook: { active: true },
    // Stored with the run and returned with it until the run is deleted.
    dynamicWorkflowCode: true,
    // `hook_received` writes that share a `(runId, resumeId)` converge on one event.
    hookResumeDedup: true,
    // A token is taken over in the transaction that writes the holder's `hook_disposed`.
    hookForceClaim: true,
    // The queue delivers a run's wakes one at a time, in an ordering group named after the run. With the fence
    // below, these are the two halves of the single-writer guarantee.
    maxConcurrency: true,
    // The count of in-band events is a column of the run's row, compared and advanced by the write itself.
    inBandFence: true,
    // Stored on the event, so that a replay consumes the log in the order the live run did.
    consumedThrough: true,
    // One transaction decides a whole batch, so nothing is written above an outcome that was refused.
    batchOutcomeBarrier: true,
    // Each key's next free slot is a row, reserved by the transaction that writes the event.
    rateLimits: true,
    rateEventsInBatch: true,
    // Each key's holders and queue are a row, changed by the transaction that writes the event, and a run's
    // locks are released by the transaction that ends it.
    locks: true,
    // A deployment never changes and its messages are pinned to it, so a run reaching another one is a mistake
    // the runtime should correct. Without a platform deployment there is nothing to compare.
    ...(deploymentId !== undefined && DEPLOYMENT_ID.test(deploymentId) ? { deploymentAffinity: true } : {}),
  } satisfies WorldCapabilities;
}

/**
 * Creates the World that runs [Workflow SDK](https://workflow-sdk.dev) apps on Gigadrive Network: runs, events
 * and streams in the environment's workflow database, and messages over Gigadrive Network queues.
 *
 * On Gigadrive Network the runtime loads it by itself, and it reads its credentials from the environment.
 * Nothing is connected or checked here, because a build creates the World as well: a missing credential is
 * reported by the first call that needs it.
 *
 * @param options - Another database or queue, for tests and for running elsewhere.
 *
 * @example
 * ```ts
 * import { createWorld } from '@gigadrive/workflow-world';
 * import { setWorld } from 'workflow/runtime';
 *
 * setWorld(createWorld());
 * ```
 */
export function createWorld(options: WorldOptions = {}): World {
  const db = new Database(options.database ?? {});
  const runs = new RunCache();
  const capabilities = capabilitiesOf(process.env.GIGADRIVE_DEPLOYMENT_ID);
  return {
    // The newest version the declared capabilities allow. `WORKFLOW_SPEC_VERSION=8` keeps new runs on spec 8.
    // A run keeps the version it was created with, whatever this says later.
    specVersion: mintedSpecVersion(process.env, {
      inBandFence: capabilities.inBandFence,
      rateLimits: capabilities.rateLimits,
      locks: capabilities.locks,
    }),
    capabilities,
    ...withDeadline(options.queue ?? createWorkflowQueue<MessageId>()),
    runs: createRuns({ db, runs }),
    events: createEvents({ db, runs }),
    steps: createSteps(db),
    hooks: createHooks(db),
    streams: createStreams(db),
    streamFlushIntervalMs: STREAM_FLUSH_INTERVAL_MS,
    getRuntimeDeadline() {
      const deadline = deliveries().getStore()?.deadline;
      return Promise.resolve(deadline === undefined ? undefined : new Date(deadline));
    },
    close() {
      db.close();
      return Promise.resolve();
    },
  };
}
