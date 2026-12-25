import type { QueueDuration } from '../queues/encoding';
import type {
  ListWorkflowRunsQuery,
  WorkflowRunList,
  WorkflowRunRecord,
  WorkflowRunSummary,
  WorkflowsApi,
  WorkflowScopeOptions,
} from '../resources/workflows';
import type { Jsonify } from './json';
import type { StandardSchema } from './schema';

/** A fixed pause between attempts, or the first and the longest pause of an exponential backoff. */
export type RetryDelay = QueueDuration | { min?: QueueDuration; max?: QueueDuration };

/** A cron schedule that starts runs. Preview environments run no schedules. */
export interface WorkflowSchedule<Input = unknown> {
  /** Five-field cron expression, such as `0 8 * * MON-FRI`. */
  cron: string;
  /** IANA time zone the expression is read in. Default `UTC`. */
  timezone?: string;
  /** Input of the runs it starts. */
  input?: Input;
  /** Told apart by name when a workflow has several. Default `default`, then `schedule-2` and so on. */
  name?: string;
}

/** How many runs of a workflow may execute at the same time. A run that sleeps or waits does not count. */
export interface WorkflowConcurrency<Input = unknown> {
  /** Runs of the workflow that may execute at once. Default 100. */
  limit?: number;
  /** Groups runs, for example by website. Return `undefined` to leave a run out of any group. */
  key?: (input: Input) => string | undefined;
  /** Runs of one key that may execute at once. Default 1. */
  perKey?: number;
}

/** Settings of a workflow. */
export interface WorkflowOptions<Input = unknown> {
  /**
   * Unique in the application: letters, digits, `_`, `.` and `-`, up to 128
   * characters. Runs belong to the name, so renaming a workflow starts a new one.
   */
  name: string;
  /** Shown in the console. */
  description?: string;
  /**
   * Validates the input when a run is started and again when it executes. Any
   * [Standard Schema](https://standardschema.dev) works, such as a Zod object. The
   * types of the input are taken from it.
   */
  input?: StandardSchema;
  /**
   * How often the workflow is tried when it fails outside of a step, or when its
   * Function dies. Steps that finished are not repeated. Default 3.
   */
  maxAttempts?: number;
  /** Pause before the workflow is tried again. Default 5 seconds, doubling up to 5 minutes. */
  retryDelay?: RetryDelay;
  /**
   * Longest time the workflow executes in one go, and so the longest a single step
   * may take. Default 5 minutes, at most 8 hours. The Function's own max duration
   * applies as well. A run as a whole has no limit: it continues in a new request.
   */
  timeout?: QueueDuration;
  /** Limits how many runs execute at once: a number for all runs, or per key. */
  concurrency?: number | WorkflowConcurrency<Input>;
  /** Limits how often runs start or resume: at most `count` times per `period`. */
  rateLimit?: { count: number; period: QueueDuration };
  /**
   * Starts runs on a schedule: a cron expression in UTC, or one or more schedules. A
   * schedule whose `input` the workflow refuses fails the registration of the deployment.
   */
  schedule?: string | WorkflowSchedule<Input> | readonly WorkflowSchedule<Input>[];
}

/** Settings of one step. */
export interface StepOptions {
  /** How often the step is tried. Default 3. With 1, it never runs twice, also when the Function dies. */
  maxAttempts?: number;
  /** Pause between attempts. Default 1 second, doubling up to 5 minutes. */
  retryDelay?: RetryDelay;
  /** Fails an attempt that takes longer, and aborts its `signal`. */
  timeout?: QueueDuration;
}

/** What the function of a step receives. */
export interface StepContext {
  /** 1 on the first try. */
  attempt: number;
  /** The same for every attempt of this step. Pass it to an API that supports idempotency keys. */
  idempotencyKey: string;
  /** Aborts when the step times out and when the run is canceled. Pass it to `fetch`. */
  signal: AbortSignal;
}

/** Options for starting a run. */
export interface TriggerOptions {
  /** A second start with this key returns the first run, for as long as that run is kept (30 days). */
  idempotencyKey?: string;
  /** Overrides the key the workflow's `concurrency.key` computes. */
  concurrencyKey?: string;
  /** Start later, up to one year. */
  delay?: QueueDuration;
  /** Start at this time, up to one year ahead. Wins over {@link delay}. */
  at?: Date | string | number;
}

/** One run of {@link Workflow.triggerBatch}. */
export type TriggerBatchItem<Input> = TriggerOptions & (undefined extends Input ? { input?: Input } : { input: Input });

/** `input` may be left out exactly when the workflow takes none. */
export type InputArguments<Input, Options> = undefined extends Input
  ? [input?: Input, options?: Options]
  : [input: Input, options?: Options];

/** A run that was started. */
export interface StartedRun {
  id: string;
  /** `false` when the idempotency key matched an earlier run, whose id this is. */
  created: boolean;
}

/** Options for {@link WorkflowSteps.waitForEvent}. */
export interface WaitForEventOptions {
  /** Event to wait for. Default: the step's name. */
  event?: string;
  /** Stop waiting after this long, up to one year. Default 7 days. */
  timeout?: QueueDuration;
}

/** The durable operations of a workflow. Every one is recorded, and skipped when the run resumes. */
export interface WorkflowSteps {
  /**
   * Runs `fn` once and records its result. A run that resumes gets the recorded
   * result instead of calling `fn` again. When `fn` throws, it is tried again;
   * {@link StepFailedError} is thrown once its attempts are used up.
   *
   * Throw `NonRetryableError` to fail at once, and `RetryLaterError` to try again
   * later without using up an attempt.
   *
   * The result is stored as JSON, up to 1 MiB.
   *
   * @example
   * ```ts
   * const page = await step.run('fetch', ({ signal }) => fetchPage(input.url, signal));
   * await step.run('store', { maxAttempts: 10, retryDelay: '30s' }, () => store(page));
   * ```
   */
  run<T>(name: string, fn: (context: StepContext) => T | Promise<T>): Promise<Jsonify<T>>;
  run<T>(name: string, options: StepOptions, fn: (context: StepContext) => T | Promise<T>): Promise<Jsonify<T>>;
  /** Pauses the run, up to one year. A run that sleeps uses no compute. */
  sleep(name: string, duration: QueueDuration): Promise<void>;
  /** Pauses the run until a time, up to one year ahead. */
  sleepUntil(name: string, time: Date | string | number): Promise<void>;
  /**
   * Waits until somebody sends the run an event with this name, and returns its
   * payload, or `undefined` after the timeout. An event that was sent before is
   * returned at once.
   *
   * @example
   * ```ts
   * const approval = await step.waitForEvent<{ by: string }>('approved', { timeout: '3d' });
   * if (!approval) return { status: 'expired' };
   * ```
   */
  waitForEvent<T = unknown>(name: string, options?: WaitForEventOptions): Promise<T | undefined>;
  /** Starts a run of another workflow and waits for its output. Throws {@link StepFailedError} when it fails. */
  invoke<Input, Output>(
    name: string,
    workflow: Workflow<Input, Output>,
    ...args: InputArguments<Input, Pick<TriggerOptions, 'concurrencyKey'>>
  ): Promise<Output>;
  /** Starts a run of another workflow and goes on. Starts it once, also when the step is retried. */
  trigger<Input>(
    name: string,
    workflow: Workflow<Input, unknown>,
    ...args: InputArguments<Input, TriggerOptions>
  ): Promise<StartedRun>;
  /** Starts many runs of another workflow and goes on. */
  triggerBatch<Input>(
    name: string,
    workflow: Workflow<Input, unknown>,
    runs: readonly TriggerBatchItem<Input>[]
  ): Promise<StartedRun[]>;
}

/** What a workflow knows about its run. The same every time the run resumes, except `attempt`. */
export interface WorkflowRunInfo {
  id: string;
  workflow: string;
  /** 1, plus one for every time the workflow failed outside a step. */
  attempt: number;
  trigger: WorkflowRunSummary['trigger'];
  /** Name of the schedule that started the run. */
  schedule: string | null;
  /** The run that waits for this one. */
  parentRunId: string | null;
  /** When the run was started. Use it instead of `new Date()`, which differs every time the run resumes. */
  createdAt: Date;
}

/** What a workflow function receives. */
export interface WorkflowContext<Input = undefined> {
  input: Input;
  step: WorkflowSteps;
  run: WorkflowRunInfo;
}

/** Options for {@link WorkflowRun.result}. */
export interface RunResultOptions {
  /** Give up after this long. Waits without a limit by default. */
  timeout?: QueueDuration;
  signal?: AbortSignal;
}

/** One run of a workflow. */
export interface WorkflowRun<Output = unknown> extends StartedRun {
  /** The run with its steps, as it is now. */
  get(): Promise<WorkflowRunRecord>;
  /**
   * Waits until the run is over and returns its output, by asking every few
   * seconds. Inside a workflow, use `step.invoke` instead.
   *
   * @throws {@link WorkflowRunFailedError} when the run failed or was canceled.
   */
  result(options?: RunResultOptions): Promise<Output>;
  /** Ends the run. A step that executes now is told to stop within 15 seconds. */
  cancel(): Promise<WorkflowRunSummary>;
  /** Runs a failed or canceled run again from its first unfinished step. */
  retry(): Promise<WorkflowRunSummary>;
  /** Sends the event a `step.waitForEvent` waits for. A second event with the same `id` is ignored. */
  sendEvent(name: string, payload?: unknown, options?: { id?: string }): Promise<void>;
}

/** A workflow: start runs of it, and look at them. */
export interface Workflow<Input = undefined, Output = unknown> {
  readonly name: string;
  /**
   * Starts a run and returns at once.
   *
   * @example
   * ```ts
   * const run = await crawlSite.trigger({ url: 'https://example.com' }, { idempotencyKey: 'example.com' });
   * console.log(run.id);
   * ```
   */
  trigger(...args: InputArguments<Input, TriggerOptions>): Promise<WorkflowRun<Output>>;
  /**
   * Starts many runs, 100 per request. When a later request fails, the runs of the
   * earlier ones keep going: give the runs idempotency keys, and the call can be repeated.
   */
  triggerBatch(runs: readonly TriggerBatchItem<Input>[]): Promise<WorkflowRun<Output>[]>;
  /** A handle on a run you know the id of. Sends no request. */
  run(runId: string): WorkflowRun<Output>;
  /** Lists the workflow's runs, newest first. */
  listRuns(query?: Omit<ListWorkflowRunsQuery, 'workflow'>): Promise<WorkflowRunList>;
}

/** Where a workflow starts its runs, when it is not the environment it is deployed in. */
export interface WorkflowClientOptions extends WorkflowScopeOptions {
  /** A `GigadriveClient`. By default one that is configured from the environment. */
  client?: { readonly workflows: WorkflowsApi };
}
