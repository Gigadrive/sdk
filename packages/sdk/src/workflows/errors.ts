import { type ApiError, GigadriveError } from '../errors';
import { NonRetryableError, RetryLaterError } from '../queues/errors';
import type { WorkflowErrorRecord } from '../resources/workflows';

/** Rebuilds a stored error, so `cause` reads like the one that was thrown. */
const toCause = (record: WorkflowErrorRecord): Error => {
  const cause = new Error(record.message);
  cause.name = record.name;
  if (record.stack === undefined) delete cause.stack;
  else cause.stack = record.stack;
  return cause;
};

/**
 * Thrown by a step that failed for good: its attempts are used up, it threw a
 * {@link NonRetryableError}, or the workflow it invoked failed.
 *
 * Catch it to go on without the step. Left uncaught, it fails the run.
 *
 * @example
 * ```ts
 * try {
 *   await step.run('notify', () => notify(input.email));
 * } catch (error) {
 *   if (error instanceof StepFailedError) await step.run('fallback', () => queueLetter(input.address));
 *   else throw error;
 * }
 * ```
 */
export class StepFailedError extends GigadriveError {
  /** The step's id: its name, with `#2` and so on when the name repeats. */
  readonly stepId: string;
  /** The error of the last attempt. Its class is lost, its `name`, `message` and `stack` are not. */
  override readonly cause: Error;

  constructor(stepId: string, error: WorkflowErrorRecord) {
    super(`Step "${stepId}" failed: ${error.message}`);
    this.name = 'StepFailedError';
    this.stepId = stepId;
    this.cause = toCause(error);
  }
}

/** Recorded when a step runs longer than its `timeout`, or longer than the Function may. */
export class StepTimeoutError extends GigadriveError {
  constructor(message: string) {
    super(message);
    this.name = 'StepTimeoutError';
  }
}

/** Thrown when a run or a step gets a value that JSON cannot carry, or one that is too large. */
export class WorkflowPayloadError extends NonRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowPayloadError';
  }
}

/** Thrown when a workflow's input does not match its `input` schema. */
export class WorkflowInputError extends NonRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowInputError';
  }
}

/** Thrown by `result()` when the run failed or was canceled. */
export class WorkflowRunFailedError extends GigadriveError {
  readonly runId: string;
  readonly status: 'failed' | 'canceled';
  /** The error the run failed with; absent for a canceled run. */
  override readonly cause: Error | undefined;

  constructor(runId: string, status: 'failed' | 'canceled', error: WorkflowErrorRecord | null) {
    super(error ? `Run ${runId} failed: ${error.message}` : `Run ${runId} was canceled`);
    this.name = 'WorkflowRunFailedError';
    this.runId = runId;
    this.status = status;
    this.cause = error ? toCause(error) : undefined;
  }
}

/**
 * The checks below also accept errors of another copy of the SDK. Each entry point
 * of the package contains its own classes, so a `RetryLaterError` imported from
 * `@gigadrive/sdk` is no `instanceof` the one here.
 */
const isNamed = (error: unknown, name: string): error is Error => error instanceof Error && error.name === name;

/** @internal */
export const isApiError = (error: unknown): error is ApiError =>
  isNamed(error, 'ApiError') && 'status' in error && typeof error.status === 'number';

/** @internal */
export const isNonRetryable = (error: unknown): error is Error =>
  error instanceof NonRetryableError || isNamed(error, 'NonRetryableError');

/** @internal The delay a `RetryLaterError` asks for, or null for any other error. */
export const retryLaterSeconds = (error: unknown): number | null =>
  error instanceof RetryLaterError ||
  (isNamed(error, 'RetryLaterError') && 'delaySeconds' in error && typeof error.delaySeconds === 'number')
    ? Number(error.delaySeconds)
    : null;

const MESSAGE_MAX = 4_000;
const STACK_MAX = 8_000;

/** @internal What is stored of an error. */
export const toErrorRecord = (error: unknown): WorkflowErrorRecord => {
  // A failed step inside a failed run: the error behind it says more than the wrapper.
  const source = error instanceof StepFailedError ? error.cause : error;
  if (!(source instanceof Error)) return { name: 'Error', message: String(source).slice(0, MESSAGE_MAX) };
  const message = error instanceof Error ? error.message : source.message;
  const record: WorkflowErrorRecord = { name: source.name || 'Error', message: message.slice(0, MESSAGE_MAX) };
  if (source.stack) record.stack = source.stack.slice(0, STACK_MAX);
  return record;
};
