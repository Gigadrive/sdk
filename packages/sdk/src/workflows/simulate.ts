import type { WorkflowErrorRecord, WorkflowRunRecord, WorkflowStepRecord } from '../resources/workflows';
import { definitionOf, toStartInput } from './definition';
import { serialize } from './json';
import { LocalWorkflows } from './local';
import type { Workflow } from './types';

/** Options for {@link simulateWorkflow}. */
export interface SimulationOptions {
  /** Events sent to the run before it starts. A `step.waitForEvent` without one times out. */
  events?: readonly { name: string; payload?: unknown }[];
}

/** How a simulated run ended. */
export interface SimulatedRun<Output> {
  status: 'completed' | 'failed' | 'canceled';
  /** What the workflow returned. Absent when it failed. */
  output?: Output;
  error: WorkflowErrorRecord | null;
  steps: WorkflowStepRecord[];
  /** Runs the workflow started. The ones it waited for with `step.invoke` ran as well; triggered ones are only recorded. */
  runs: WorkflowRunRecord[];
}

/**
 * Runs a workflow to its end in this process, for tests. Its steps really run, and
 * so do its retries, but sleeps, retry delays and timeouts take no time.
 *
 * @example
 * ```ts
 * const run = await simulateWorkflow(orderWorkflow, { orderId: '42' }, {
 *   events: [{ name: 'approved', payload: { by: 'jane' } }],
 * });
 * expect(run.output).toEqual({ status: 'shipped' });
 * ```
 */
export const simulateWorkflow = async <Input, Output>(
  workflow: Workflow<Input, Output>,
  ...args: undefined extends Input
    ? [input?: Input, options?: SimulationOptions]
    : [input: Input, options?: SimulationOptions]
): Promise<SimulatedRun<Output>> => {
  const [input, { events = [] } = {}] = args;
  const definition = definitionOf(workflow);
  const sent = events.map(({ name, payload }) => ({
    name,
    payload: serialize(`The payload of event "${name}"`, payload),
  }));
  const local = new LocalWorkflows({ simulated: true, definition });
  const { runId } = await local.start(definition.manifest.name, await toStartInput(definition, input));
  for (const event of sent) await local.sendEvent(runId, event);
  await local.settled(runId);

  const { status, output, error, steps } = await local.getRun(runId);
  const { items } = await local.listRuns({ limit: Infinity });
  const others = items.filter(({ id }) => id !== runId).reverse();
  const result: SimulatedRun<Output> = {
    status: status === 'completed' || status === 'failed' ? status : 'canceled',
    error,
    steps,
    runs: await Promise.all(others.map(({ id }) => local.getRun(id))),
  };
  // The declared output is the workflow's own claim about what it returned.
  if (output !== undefined) result.output = output as Output;
  return result;
};
