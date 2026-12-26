import { ApiError } from '../errors';
import type { HttpClient } from '../http-client';
import { BaseResource } from './base-resource';
import { resolveStorageApplicationId } from './storage-context';

/** What a run is doing. `completed`, `failed` and `canceled` are final. */
export type WorkflowRunStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'canceled';

/** An error as it is stored with a run or a step. */
export interface WorkflowErrorRecord {
  name: string;
  message: string;
  stack?: string;
}

/** A cron schedule of a workflow. */
export interface WorkflowScheduleInfo {
  name: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  /** ISO 8601 time of the next run. */
  nextRunAt: string | null;
}

/** A workflow as the environment's deployments registered it. */
export interface WorkflowInfo {
  name: string;
  description: string | null;
  /** The push queue that carries the workflow's runs. */
  queue: string;
  timeoutSeconds: number;
  maxAttempts: number;
  concurrency: number | null;
  concurrencyPerKey: number | null;
  rateLimit: { count: number; periodSeconds: number } | null;
  schedules: WorkflowScheduleInfo[];
  /** The deployment that registered the workflow last. */
  deploymentId: string;
  registeredAt: string;
  /** Unfinished runs by state, and runs that failed in the last 24 hours. */
  runs: { queued: number; running: number; waiting: number; failedLastDay: number };
}

/** A run without its input, output and steps. Times are ISO 8601. */
export interface WorkflowRunSummary {
  id: string;
  workflow: string;
  status: WorkflowRunStatus;
  /** What started the run. */
  trigger: 'api' | 'console' | 'schedule' | 'workflow';
  /** Name of the schedule that started the run. */
  schedule: string | null;
  /** 1, plus one for every time the workflow failed outside a step. */
  attempt: number;
  error: WorkflowErrorRecord | null;
  idempotencyKey: string | null;
  concurrencyKey: string | null;
  /** The deployment the run executes on, once it started. */
  deploymentId: string | null;
  /** The run that waits for this one, when it was started with `step.invoke`. */
  parentRunId: string | null;
  /** When a queued or waiting run goes on, unless something wakes it earlier. */
  wakeAt: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** One step of a run. */
export interface WorkflowStepRecord {
  /** The step's name, with `#2`, `#3` and so on when the name repeats. */
  id: string;
  type: 'run' | 'sleep' | 'event' | 'invoke';
  status: 'running' | 'waiting' | 'retrying' | 'completed' | 'failed';
  attempt: number;
  /** Absent while the step is unfinished, and when it returned nothing. */
  output?: unknown;
  error: WorkflowErrorRecord | null;
  /** Name of the event an `event` step waits for. */
  event: string | null;
  /** The run an `invoke` step started. */
  childRunId: string | null;
  wakeAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** A run with its input, output and steps. */
export interface WorkflowRunRecord extends WorkflowRunSummary {
  input?: unknown;
  output?: unknown;
  steps: WorkflowStepRecord[];
}

/** What {@link WorkflowsResource.start} accepts for one run. */
export interface WorkflowStartInput {
  /** Any JSON value, up to 1 MiB. */
  input?: unknown;
  /** A second start with this key returns the first run, for as long as that run is kept. */
  idempotencyKey?: string;
  /** Runs with the same key share the workflow's limit per key. */
  concurrencyKey?: string;
  /** Start this many seconds later, up to one year. */
  delaySeconds?: number;
  /** ISO 8601 time to start at, up to one year ahead. Wins over {@link delaySeconds}. */
  startAt?: string;
  /** Deployment that executes the run. The environment's current one by default. */
  deploymentId?: string;
  /** Name of the schedule the run belongs to. Set by the SDK. */
  schedule?: string;
}

/** A run that was started. */
export interface WorkflowStartResult {
  runId: string;
  /** `false` when the idempotency key matched an earlier run, whose id this is. */
  created: boolean;
}

/** Scopes a call to an application and environment. */
export interface WorkflowScopeOptions {
  /** Application UUID. Defaults to the client's application, `GIGADRIVE_APPLICATION_ID` in a deployment. */
  applicationId?: string;
  /** Environment slug or UUID. Deployed workloads omit it: their credential selects the environment. */
  environment?: string;
}

/** Filters for {@link WorkflowsResource.listRuns}. */
export interface ListWorkflowRunsQuery {
  workflow?: string;
  status?: WorkflowRunStatus;
  /** `nextCursor` of the previous page. */
  cursor?: string;
  /** Runs per page, 50 by default and at most 100. */
  limit?: number;
}

/** One page of runs, newest first. */
export interface WorkflowRunList {
  items: WorkflowRunSummary[];
  /** Pass as `cursor` for the next page; `null` on the last one. */
  nextCursor: string | null;
}

/** An event for a run that waits with `step.waitForEvent`. */
export interface WorkflowEventInput {
  name: string;
  /** Any JSON value, up to 1 MiB. */
  payload?: unknown;
  /** A second event with this id is ignored. */
  id?: string;
}

/** @internal A delivery asks to execute a turn of a run. */
export interface WorkflowTurnInput {
  turn: number;
  messageId: string;
  deploymentId?: string;
  /** Whether the delivery holds the run's concurrency lane. */
  grouped?: boolean;
  maxAttempts?: number;
  /** The request that executes the turn. The platform finds the run's log lines by it. */
  requestId?: string;
}

/** @internal A run as its turn starts. Finished steps come first, in the order they finished. */
export interface WorkflowTurn {
  status: 'execute';
  epoch: number;
  run: Omit<WorkflowRunRecord, 'steps'>;
  steps: WorkflowStepRecord[];
}

/** @internal */
export type WorkflowTurnResult =
  | WorkflowTurn
  /** Another execution of the same message is still alive. */
  | { status: 'busy'; retryAfterSeconds: number }
  /** Nothing to do for this message. */
  | { status: 'skip'; reason: string };

/** @internal A try of a step that failed. */
export interface WorkflowFailedAttempt {
  number: number;
  startedAt: string;
  finishedAt: string;
  error: WorkflowErrorRecord;
}

/** @internal The state of a step as the engine reports it. */
export interface WorkflowStepReport {
  id: string;
  type: WorkflowStepRecord['type'];
  status: WorkflowStepRecord['status'];
  attempt?: number;
  /** Tries that failed since the last report of the step that was saved. */
  attempts?: WorkflowFailedAttempt[];
  /** Where the workflow calls the step, such as `src/workflows/order.ts:12`. */
  source?: string;
  output?: unknown;
  error?: WorkflowErrorRecord;
  event?: string;
  invoke?: { workflow: string; input?: unknown; concurrencyKey?: string };
  wakeAt?: string;
  startedAt?: string;
  finishedAt?: string;
}

/** @internal How a turn ends. */
export type WorkflowTurnOutcome =
  | { type: 'complete'; output?: unknown }
  | { type: 'fail'; error: WorkflowErrorRecord }
  | { type: 'retry'; error: WorkflowErrorRecord; delaySeconds: number }
  /** Every branch of the workflow waits for one of these steps. */
  | { type: 'suspend'; pending: string[] }
  /** Go on in a new turn, before the Function runs out of time. */
  | { type: 'continue' };

/** @internal */
export interface WorkflowCheckpoint {
  turn: number;
  epoch: number;
  steps?: WorkflowStepReport[];
  outcome?: WorkflowTurnOutcome;
}

/** Pauses before each repeat of a start that failed in transit or with a server error. */
const START_RETRY_DELAYS_MS = [250, 1_000, 3_000];
const BATCH_LIMIT = 100;

/**
 * Network Workflows: start, inspect and control the runs of an environment.
 *
 * Inside your application, use the handle that `workflow()` from
 * `@gigadrive/sdk/workflows` returns: it knows the types of a workflow's input
 * and output. This resource works with names, for scripts and for services that
 * do not contain the workflow's code.
 *
 * @example
 * ```ts
 * const { runId } = await client.workflows.start('crawl-site', { input: { url: 'https://example.com' } });
 * const run = await client.workflows.getRun(runId);
 * ```
 */
export class WorkflowsResource extends BaseResource {
  constructor(
    httpClient: HttpClient,
    private readonly defaultApplicationId?: string
  ) {
    super(httpClient);
  }

  private path(options: WorkflowScopeOptions | undefined, suffix: string): string {
    const applicationId = resolveStorageApplicationId(this.defaultApplicationId, options?.applicationId);
    return `/applications/${encodeURIComponent(applicationId)}${suffix}`;
  }

  private workflowPath(workflow: string, options: WorkflowScopeOptions | undefined, suffix = ''): string {
    return this.path(options, `/workflows/${encodeURIComponent(workflow)}${suffix}`);
  }

  private runPath(runId: string, options: WorkflowScopeOptions | undefined, suffix = ''): string {
    return this.path(options, `/workflow-runs/${encodeURIComponent(runId)}${suffix}`);
  }

  /** Lists the workflows the environment's deployments registered. */
  async list(options?: WorkflowScopeOptions): Promise<{ items: WorkflowInfo[]; total: number }> {
    return this.httpClient.get(this.path(options, '/workflows'), { query: { environment: options?.environment } });
  }

  /** Fetches one workflow with its schedules and open runs. */
  async get(workflow: string, options?: WorkflowScopeOptions): Promise<WorkflowInfo> {
    return this.httpClient.get(this.workflowPath(workflow, options), { query: { environment: options?.environment } });
  }

  /**
   * Starts a run. A start that fails in transit is repeated, and never starts a
   * second run: without an idempotency key of yours, the SDK sends its own.
   *
   * @throws {@link ApiError} with `code: 'workflow_not_found'` when no deployment
   *   registered the workflow, and `backlog_full` when the organization's queued
   *   storage is full.
   */
  async start(
    workflow: string,
    run: WorkflowStartInput = {},
    options?: WorkflowScopeOptions
  ): Promise<WorkflowStartResult> {
    return this.startRequest(this.workflowPath(workflow, options, '/runs'), {
      environment: options?.environment,
      ...withIdempotencyKey(run),
    });
  }

  /**
   * Starts many runs of one workflow, 100 per request, and returns them in the
   * order given. A request starts all of its runs or none; when a later request
   * fails, the runs of the earlier ones keep going.
   */
  async startBatch(
    workflow: string,
    runs: readonly WorkflowStartInput[],
    options?: WorkflowScopeOptions
  ): Promise<WorkflowStartResult[]> {
    const started: WorkflowStartResult[] = [];
    for (const chunk of chunkRuns(runs.map(withIdempotencyKey))) {
      const answer = await this.startRequest<{ runs: WorkflowStartResult[] }>(
        this.workflowPath(workflow, options, '/runs/batch'),
        { environment: options?.environment, runs: chunk }
      );
      started.push(...answer.runs);
    }
    return started;
  }

  private async startRequest<T>(path: string, body: unknown): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.httpClient.post<T>(path, body);
      } catch (error) {
        const delay = START_RETRY_DELAYS_MS[attempt];
        // `fetch` rejects with a TypeError when the connection fails.
        const transient = error instanceof ApiError ? error.status >= 500 : error instanceof TypeError;
        if (!transient || delay === undefined) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /** Lists runs, newest first. */
  async listRuns(query: ListWorkflowRunsQuery = {}, options?: WorkflowScopeOptions): Promise<WorkflowRunList> {
    const { workflow, status, cursor, limit } = query;
    return this.httpClient.get(this.path(options, '/workflow-runs'), {
      query: { environment: options?.environment, workflow, status, cursor, limit },
    });
  }

  /** Fetches a run with its steps. */
  async getRun(runId: string, options?: WorkflowScopeOptions & { signal?: AbortSignal }): Promise<WorkflowRunRecord> {
    return this.httpClient.get(this.runPath(runId, options), {
      query: { environment: options?.environment },
      signal: options?.signal,
    });
  }

  /** Ends a run and the runs it waits for. A run that is over is returned unchanged. */
  async cancelRun(runId: string, options?: WorkflowScopeOptions): Promise<WorkflowRunSummary> {
    return this.httpClient.post(this.runPath(runId, options, '/cancel'), { environment: options?.environment });
  }

  /** Runs a failed or canceled run again from its first unfinished step, on the current deployment. */
  async retryRun(runId: string, options?: WorkflowScopeOptions): Promise<WorkflowRunSummary> {
    return this.httpClient.post(this.runPath(runId, options, '/retry'), { environment: options?.environment });
  }

  /** Sends an event to a run. One that arrives before its `step.waitForEvent` is kept for it. */
  async sendEvent(
    runId: string,
    event: WorkflowEventInput,
    options?: WorkflowScopeOptions
  ): Promise<{ eventId: string }> {
    return this.httpClient.post(this.runPath(runId, options, '/events'), {
      environment: options?.environment,
      ...event,
    });
  }

  /** @internal Claims a turn of a run for one queue delivery. */
  async beginTurn(
    runId: string,
    input: WorkflowTurnInput,
    options?: WorkflowScopeOptions
  ): Promise<WorkflowTurnResult> {
    return this.httpClient.post(this.runPath(runId, options, '/turns'), input, {
      query: { environment: options?.environment },
    });
  }

  /** @internal Saves the progress of a turn, or ends it. */
  async checkpoint(runId: string, input: WorkflowCheckpoint, options?: WorkflowScopeOptions): Promise<void> {
    await this.httpClient.post(this.runPath(runId, options, '/checkpoints'), input, {
      query: { environment: options?.environment },
    });
  }
}

/** What a workflow handle needs of {@link WorkflowsResource}. */
export type WorkflowsApi = Pick<
  WorkflowsResource,
  'list' | 'get' | 'start' | 'startBatch' | 'listRuns' | 'getRun' | 'cancelRun' | 'retryRun' | 'sendEvent'
>;

/** What the route that executes workflows needs of {@link WorkflowsResource}. */
export type WorkflowTurnsApi = Pick<WorkflowsResource, 'start' | 'startBatch' | 'beginTurn' | 'checkpoint'>;

/** The `$` marks a key the SDK made up: the console and the API do not show it. */
const withIdempotencyKey = (run: WorkflowStartInput): WorkflowStartInput => ({
  ...run,
  idempotencyKey: run.idempotencyKey ?? `$auto:${crypto.randomUUID()}`,
});

/** Request bodies stay well under the API's 6 MiB, which JSON escaping could otherwise exceed. */
const BATCH_BYTES = 4 * 1024 * 1024;

const chunkRuns = (runs: readonly WorkflowStartInput[]): WorkflowStartInput[][] => {
  const chunks: WorkflowStartInput[][] = [];
  let bytes = 0;
  for (const run of runs) {
    // Three bytes per character is the most UTF-8 needs, and saves encoding every input twice.
    const size = (JSON.stringify(run.input)?.length ?? 0) * 3;
    const chunk = chunks.at(-1);
    if (!chunk || chunk.length >= BATCH_LIMIT || bytes + size > BATCH_BYTES) {
      chunks.push([run]);
      bytes = size;
    } else {
      chunk.push(run);
      bytes += size;
    }
  }
  return chunks;
};
