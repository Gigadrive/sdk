import { ConfigurationError, GigadriveError } from '../errors';
import { durationToMilliseconds } from '../queues/encoding';
import type { WorkflowsApi, WorkflowScopeOptions, WorkflowStartResult } from '../resources/workflows';
import { defaultWorkflowsApi } from './backend';
import { defineWorkflow, DEFINITION, definitions, toStartInput, type WorkflowDefinition } from './definition';
import { WorkflowRunFailedError } from './errors';
import { type Jsonify, serialize } from './json';
import type { SchemaInput, SchemaOutput, StandardSchema } from './schema';
import type {
  RunResultOptions,
  TriggerOptions,
  Workflow,
  WorkflowClientOptions,
  WorkflowContext,
  WorkflowOptions,
  WorkflowRun,
} from './types';

/** Pauses between two looks at a run that is not over, the last one repeating. */
const RESULT_POLL_MS = [250, 500, 1_000, 2_000, 5_000];

/**
 * How long before its deadline a wait looks again in any case, so that a slow answer is there in time. For a
 * short wait it is half of the whole. After a fast answer it goes on looking, each time after half of what is
 * left, until that is less than `SHORTEST_LOOK_MS`.
 */
const LATE_LOOK_MS = 250;
const SHORTEST_LOOK_MS = 20;

/** The longest time a timer can be set for, about 25 days. */
const TIMER_MAX_MS = 2 ** 31 - 1;

const abortReason = (signal: AbortSignal | undefined): Error =>
  signal?.reason instanceof Error ? signal.reason : new GigadriveError('Aborted');

const pause = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });

/**
 * Makes a request, but does not wait for its answer past `giveUpAt` or the signal's abort: it may hang for longer.
 * The request is canceled then.
 */
const ask = async <T>(
  request: (signal: AbortSignal) => Promise<T>,
  giveUpAt: number,
  tooLate: () => Error,
  signal: AbortSignal | undefined
): Promise<T> => {
  if (signal?.aborted) throw abortReason(signal);
  const controller = new AbortController();
  let stop!: (error: Error) => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = (error) => {
      reject(error);
      controller.abort(error);
    };
  });
  const abort = () => stop(abortReason(signal));
  signal?.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watch = () => {
    const left = Math.max(0, giveUpAt - Date.now());
    timer = left > TIMER_MAX_MS ? setTimeout(watch, TIMER_MAX_MS) : setTimeout(() => stop(tooLate()), left);
  };
  watch();
  try {
    return await Promise.race([request(controller.signal), stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
};

const toRun = <Output>(
  api: () => WorkflowsApi,
  scope: WorkflowScopeOptions,
  { runId, created }: WorkflowStartResult
): WorkflowRun<Output> => ({
  id: runId,
  created,
  get: () => api().getRun(runId, scope),
  async result({ timeout, signal }: RunResultOptions = {}) {
    const wait = timeout === undefined ? Infinity : durationToMilliseconds(timeout);
    const giveUpAt = Date.now() + wait;
    const lateLookAt = giveUpAt - Math.min(LATE_LOOK_MS, wait / 2);
    let state = 'not known to be over';
    const tooLate = () => new GigadriveError(`Run ${runId} is ${state} after ${String(timeout)}. It goes on.`);
    for (let look = 0; ; look += 1) {
      const run = await ask(
        (inFlight) => api().getRun(runId, { ...scope, signal: inFlight }),
        giveUpAt,
        tooLate,
        signal
      );
      // The declared output is the workflow's own claim about what it returned.
      if (run.status === 'completed') return run.output as Output;
      if (run.status === 'failed' || run.status === 'canceled') {
        throw new WorkflowRunFailedError(runId, run.status, run.error);
      }
      state = `still ${run.status}`;
      const delay = RESULT_POLL_MS[Math.min(look, RESULT_POLL_MS.length - 1)] ?? 0;
      const now = Date.now();
      const left = giveUpAt - now;
      if (left < SHORTEST_LOOK_MS) throw tooLate();
      await pause(Math.min(delay, now < lateLookAt ? lateLookAt - now : left / 2), signal);
    }
  },
  cancel: () => api().cancelRun(runId, scope),
  retry: () => api().retryRun(runId, scope),
  async sendEvent(name, payload, options) {
    const event: Parameters<WorkflowsApi['sendEvent']>[1] = { name };
    const value = serialize(`The payload of event "${name}"`, payload);
    if (value !== undefined) event.payload = value;
    if (options?.id !== undefined) event.id = options.id;
    await api().sendEvent(runId, event, scope);
  },
});

/** @internal A handle as `workflow()` returns it, with the definition that only this package reads. */
export type DefinedWorkflow<Input, Output> = Workflow<Input, Output> & { readonly [DEFINITION]: WorkflowDefinition };

/**
 * Defines a background workflow: a function that runs on Gigadrive Network for as
 * long as it needs to, survives crashes and deployments, and picks up where it left
 * off.
 *
 * Put every piece of work into a step. A step that finished is not run again when the
 * workflow resumes; the code between the steps is, so it should only decide what to
 * do next.
 *
 * Serve your workflows with {@link serve}, and start runs with `trigger()` from
 * anywhere in your application.
 *
 * @example
 * ```ts
 * import { workflow } from '@gigadrive/sdk/workflows';
 * import { z } from 'zod';
 *
 * export const crawlSite = workflow(
 *   {
 *     name: 'crawl-site',
 *     input: z.object({ url: z.string().url() }),
 *     concurrency: { limit: 20, key: ({ url }) => new URL(url).hostname, perKey: 2 },
 *   },
 *   async ({ input, step }) => {
 *     const links = await step.run('find links', () => findLinks(input.url));
 *     for (const link of links) {
 *       await step.run('store page', { maxAttempts: 5 }, () => storePage(link));
 *       await step.sleep('be polite', '10s');
 *     }
 *     return { pages: links.length };
 *   }
 * );
 *
 * const run = await crawlSite.trigger({ url: 'https://example.com' });
 * ```
 */
export function workflow<Schema extends StandardSchema, Output>(
  options: Omit<WorkflowOptions<SchemaInput<Schema>>, 'input' | 'concurrency'> &
    Pick<WorkflowOptions<SchemaOutput<Schema>>, 'concurrency'> &
    WorkflowClientOptions & { input: Schema },
  handler: (context: WorkflowContext<SchemaOutput<Schema>>) => Output | Promise<Output>
): Workflow<SchemaInput<Schema>, Jsonify<Output>>;
export function workflow<Input = undefined, Output = unknown>(
  options: Omit<WorkflowOptions<Input>, 'input'> & WorkflowClientOptions & { input?: undefined },
  handler: (context: WorkflowContext<Input>) => Output | Promise<Output>
): Workflow<Input, Jsonify<Output>>;
export function workflow(
  { client, applicationId, environment, ...options }: WorkflowClientOptions & { name: string },
  handler: (context: WorkflowContext<never>) => unknown
): unknown {
  // The overloads tie the input's type to the schema; from here on it is just JSON.
  const definition = defineWorkflow(options, handler as WorkflowDefinition['handler']);
  const { name } = definition.manifest;
  definitions().set(name, definition);
  const api = () => client?.workflows ?? defaultWorkflowsApi();
  const scope: WorkflowScopeOptions = { applicationId, environment };
  const defined: DefinedWorkflow<unknown, unknown> = {
    [DEFINITION]: definition,
    name,
    async trigger(input?: unknown, trigger?: TriggerOptions) {
      return toRun(api, scope, await api().start(name, await toStartInput(definition, input, trigger), scope));
    },
    async triggerBatch(runs) {
      const starts = await Promise.all(runs.map(({ input, ...trigger }) => toStartInput(definition, input, trigger)));
      return (await api().startBatch(name, starts, scope)).map((started) => toRun(api, scope, started));
    },
    run(runId) {
      if (!runId) throw new ConfigurationError('A run id is required');
      return toRun(api, scope, { runId, created: false });
    },
    listRuns: (query) => api().listRuns({ ...query, workflow: name }, scope),
  };
  return defined;
}
