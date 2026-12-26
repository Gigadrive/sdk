import { ConfigurationError } from '../errors';
import { durationToMilliseconds, durationToSeconds, type QueueDuration } from '../queues/encoding';
import type { WorkflowStartInput } from '../resources/workflows';
import { copyJson, serialize } from './json';
import { type StandardSchema, validateInput } from './schema';
import type {
  RetryDelay,
  TriggerOptions,
  WorkflowConcurrency,
  WorkflowContext,
  WorkflowOptions,
  WorkflowSchedule,
} from './types';

/** @internal A schedule as the platform registers it. */
export interface ScheduleManifest {
  name: string;
  cron: string;
  timezone?: string;
  input?: unknown;
}

/** @internal A workflow as the platform registers it. */
export interface WorkflowManifest {
  name: string;
  description?: string;
  timeoutSeconds?: number;
  maxAttempts: number;
  concurrency?: number;
  concurrencyPerKey?: number;
  rateLimit?: { count: number; periodSeconds: number };
  schedules: ScheduleManifest[];
}

/** @internal An exponential backoff in milliseconds; `min` equals `max` for a fixed pause. */
export interface Backoff {
  min: number;
  max: number;
}

/** @internal A workflow with its settings checked and resolved. */
export interface WorkflowDefinition {
  manifest: WorkflowManifest;
  backoff: Backoff;
  schema: StandardSchema | undefined;
  handler: (context: WorkflowContext<unknown>) => unknown;
  concurrencyKey: (input: unknown) => string | undefined;
}

const NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DEFAULT_MAX_ATTEMPTS = 3;
const YEAR_SECONDS = 31_536_000;

const checkInteger = (what: string, value: number | undefined, min: number, max: number) => {
  if (value === undefined || (Number.isInteger(value) && value >= min && value <= max)) return;
  throw new ConfigurationError(`${what} must be a whole number from ${String(min)} to ${String(max)}`);
};

const seconds = (what: string, value: QueueDuration, max: number) => {
  const resolved = durationToSeconds(value);
  checkInteger(`${what} in seconds`, resolved, 1, max);
  return resolved;
};

/** @internal */
export const toBackoff = (delay: RetryDelay | undefined, fallback: Backoff): Backoff => {
  if (delay === undefined) return fallback;
  if (typeof delay !== 'object') {
    const fixed = durationToMilliseconds(delay);
    return { min: fixed, max: fixed };
  }
  const min = delay.min === undefined ? fallback.min : durationToMilliseconds(delay.min);
  return { min, max: Math.max(min, delay.max === undefined ? fallback.max : durationToMilliseconds(delay.max)) };
};

/**
 * The pause after a failed attempt. It doubles with every attempt, and varies by a
 * fifth so that runs that failed together do not come back together.
 *
 * @internal
 */
export const backoffDelay = ({ min, max }: Backoff, attempt: number): number =>
  Math.min(max, min * 2 ** Math.min(attempt - 1, 30)) * (min === max ? 1 : 0.8 + Math.random() * 0.4);

/** @internal */
export const checkMaxAttempts = (what: string, value: number | undefined) => {
  checkInteger(`maxAttempts of ${what}`, value, 1, 100);
  return value ?? DEFAULT_MAX_ATTEMPTS;
};

const toSchedules = (label: string, schedule: WorkflowOptions['schedule']): ScheduleManifest[] => {
  if (schedule === undefined) return [];
  const list: readonly WorkflowSchedule[] =
    typeof schedule === 'string' ? [{ cron: schedule }] : 'cron' in schedule ? [schedule] : schedule;
  const names = new Set<string>();
  return list.map(({ cron, input, name, timezone }, index) => {
    const resolved = name ?? (index === 0 ? 'default' : `schedule-${String(index + 1)}`);
    if (!NAME_PATTERN.test(resolved)) {
      throw new ConfigurationError(`${label} has a schedule with the invalid name "${resolved}"`);
    }
    if (names.has(resolved)) throw new ConfigurationError(`${label} has two schedules named "${resolved}"`);
    names.add(resolved);
    const manifest: ScheduleManifest = { name: resolved, cron };
    if (timezone !== undefined) manifest.timezone = timezone;
    if (input !== undefined) manifest.input = serialize(`The input of schedule "${resolved}"`, input);
    return manifest;
  });
};

/** @internal Checks a workflow's settings, so a mistake fails the deployment and not the first run. */
export const defineWorkflow = (
  options: WorkflowOptions<never>,
  handler: WorkflowDefinition['handler']
): WorkflowDefinition => {
  const { name, description, timeout, rateLimit } = options;
  if (!NAME_PATTERN.test(name)) {
    throw new ConfigurationError(
      `Invalid workflow name "${name}". Use up to 128 letters, digits, "_", "." and "-", starting with a letter, digit or "_".`
    );
  }
  const label = `Workflow "${name}"`;
  // The options are typed with the workflow's own input; here it is just JSON.
  const concurrency = (
    typeof options.concurrency === 'number' ? { limit: options.concurrency } : (options.concurrency ?? {})
  ) as WorkflowConcurrency;
  checkInteger(`concurrency of ${label}`, concurrency.limit, 1, 1_000);
  checkInteger(`concurrency.perKey of ${label}`, concurrency.perKey, 1, 100);
  if (concurrency.perKey !== undefined && !concurrency.key) {
    throw new ConfigurationError(`${label} sets concurrency.perKey without concurrency.key`);
  }
  if (description !== undefined && description.length > 500) {
    throw new ConfigurationError(`The description of ${label} is longer than 500 characters`);
  }

  const manifest: WorkflowManifest = {
    name,
    maxAttempts: checkMaxAttempts(label, options.maxAttempts),
    schedules: toSchedules(label, options.schedule),
  };
  if (description !== undefined) manifest.description = description;
  if (timeout !== undefined) manifest.timeoutSeconds = seconds(`timeout of ${label}`, timeout, 28_800);
  if (concurrency.limit !== undefined) manifest.concurrency = concurrency.limit;
  if (concurrency.key) manifest.concurrencyPerKey = concurrency.perKey ?? 1;
  if (rateLimit) {
    checkInteger(`rateLimit.count of ${label}`, rateLimit.count, 1, 1_000_000);
    manifest.rateLimit = {
      count: rateLimit.count,
      periodSeconds: seconds(`rateLimit.period of ${label}`, rateLimit.period, 86_400),
    };
  }
  return {
    manifest,
    handler,
    schema: options.input,
    backoff: toBackoff(options.retryDelay, { min: 5_000, max: 300_000 }),
    concurrencyKey: (input) => concurrency.key?.(input),
  };
};

/** @internal The id of the deployment this code runs in. Its runs then execute the same code. */
const currentDeploymentId = (): string | undefined => {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.GIGADRIVE_DEPLOYMENT_ID || undefined;
};

/** @internal The request that starts a run: validated input, resolved times and keys. */
export const toStartInput = async (
  definition: WorkflowDefinition,
  input: unknown,
  options: TriggerOptions = {}
): Promise<WorkflowStartInput> => {
  const { name } = definition.manifest;
  // What is checked is what the run will read: the input as JSON keeps it, at the time of this call.
  const value = serialize(`The input of workflow "${name}"`, input);
  const start: WorkflowStartInput = {};
  // The run applies the schema itself, so it gets a copy from before the schema and the key had it in hand.
  if (value !== undefined) start.input = copyJson(value);
  const validated = await validateInput(name, definition.schema, value);
  const key = options.concurrencyKey ?? definition.concurrencyKey(validated);
  if (key) start.concurrencyKey = key;
  if (options.idempotencyKey !== undefined) start.idempotencyKey = options.idempotencyKey;
  const deploymentId = currentDeploymentId();
  if (deploymentId) start.deploymentId = deploymentId;
  if (options.at !== undefined) {
    start.startAt = toTime(options.at).toISOString();
  } else if (options.delay !== undefined) {
    const delaySeconds = durationToMilliseconds(options.delay) / 1000;
    if (delaySeconds > YEAR_SECONDS) throw new ConfigurationError('A run can start at most one year later');
    start.delaySeconds = delaySeconds;
  }
  return start;
};

/** @internal A schedule that is left out of the manifest, and why. */
export interface ScheduleProblem {
  workflow: string;
  schedule: string;
  message: string;
}

/** A schema can explain at length, and the platform reads at most 2 MB of workflows and problems. */
const PROBLEM_MESSAGE_MAX_LENGTH = 1_000;

/**
 * Describes a workflow to the platform, which asks when a deployment goes live. A
 * schedule that cannot start runs, with the input and the concurrency key it would start
 * them with, is a problem of its own: the workflow and its other schedules go ahead.
 *
 * @internal
 */
export const describeWorkflow = async (
  definition: WorkflowDefinition
): Promise<{ manifest: WorkflowManifest; problems: ScheduleProblem[] }> => {
  const { manifest } = definition;
  const schedules: ScheduleManifest[] = [];
  const problems: ScheduleProblem[] = [];
  for (const schedule of manifest.schedules) {
    try {
      await toStartInput(definition, schedule.input);
      schedules.push(schedule);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      problems.push({
        workflow: manifest.name,
        schedule: schedule.name,
        message: message.slice(0, PROBLEM_MESSAGE_MAX_LENGTH),
      });
    }
  }
  return { manifest: { ...manifest, schedules }, problems };
};

/** @internal */
export const toTime = (value: Date | string | number): Date => {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) throw new ConfigurationError(`Invalid time "${String(value)}"`);
  return time;
};

const DEFINITIONS = Symbol.for('gigadrive.workflows.definitions');

/**
 * Every workflow this process has defined, by name. Lives on `globalThis` because a
 * bundler may give each route its own copy of this module.
 *
 * @internal
 */
export const definitions = (): Map<string, WorkflowDefinition> => {
  const scope = globalThis as { [DEFINITIONS]?: Map<string, WorkflowDefinition> };
  return (scope[DEFINITIONS] ??= new Map());
};

/** @internal The definition behind a handle, kept off its public type. */
export const DEFINITION = Symbol.for('gigadrive.workflows.definition');

/** @internal */
export const definitionOf = (workflow: { readonly name: string }): WorkflowDefinition => {
  if (DEFINITION in workflow) return workflow[DEFINITION] as WorkflowDefinition;
  throw new ConfigurationError(`"${workflow.name}" was not created with workflow()`);
};
