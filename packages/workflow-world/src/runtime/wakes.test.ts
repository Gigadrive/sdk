import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startApp, type App } from '../test-support/app.js';
import { startPlatform, type Platform } from '../test-support/platform.js';

let platform: Platform;
let app: App;

beforeAll(async () => {
  platform = await startPlatform();
  app = await startApp(platform.world, platform.env);
});
afterEach(() => {
  platform.queue.intercept = undefined;
});
afterAll(async () => {
  await app.kill();
  await platform.close();
});

const deliveriesOf = (runId: string) => platform.queue.deliveries.filter(({ body }) => body.includes(runId));

describe('the wakes of a run', { timeout: 30_000 }, () => {
  it('runs a workflow that sleeps twice, although its timer takes one more request', async () => {
    const { runId } = await app.invoke('workflows/inline-execution.ts', 'sleepWorkflow', []);
    expect(await app.outputOf(runId)).toBe(3);

    await vi.waitFor(() => expect(deliveriesOf(runId)).toHaveLength(3), { timeout: 10_000 });
    const [start, timer, wake] = deliveriesOf(runId);
    expect(start).toMatchObject({ groupKey: runId, status: 200 });
    // The timer was not in the run's group, where it would have held up every other wake, and it did not run
    // the workflow either, because something in the group might be running it: it only joined the group.
    expect(timer).toMatchObject({ groupKey: undefined, status: 200 });
    expect(wake).toMatchObject({ groupKey: runId, status: 200 });
    expect(wake!.messageId).not.toBe(timer!.messageId);
  });

  it('delivers every wake of a run in its ordering group', async () => {
    const token = 'wakes-in-order';
    const { runId } = await app.invoke('workflows/hooks.ts', 'collectWithHook', [token, 'x']);
    await vi.waitFor(() => app.resumeHook(token, { data: '0' }), { interval: 100, timeout: 10_000 });
    await Promise.all([1, 2, 3, 4, 5].map((data) => app.resumeHook(token, { data: String(data) })));
    await app.resumeHook(token, { data: 'last', done: true });

    const { collected } = (await app.outputOf(runId)) as { collected: { data: string }[] };
    expect(collected.map(({ data }) => data).sort()).toEqual(['0', '1', '2', '3', '4', '5', 'last']);
    expect(new Set(deliveriesOf(runId).map(({ groupKey }) => groupKey))).toEqual(new Set([runId]));
    expect(platform.queue.deadLetters).toEqual([]);
  });

  it('runs no step again when the answer to a delivery is lost', async () => {
    let lost = 0;
    platform.queue.intercept = ({ attempt }) => (attempt === 1 && ++lost ? 'lost-answer' : undefined);
    const { runId } = await app.invoke('workflows/inline-execution.ts', 'sequentialStepsWorkflow', [10]);
    expect(await app.outputOf(runId)).toBe(20);

    // The queue sends the message again to a run that is over.
    await vi.waitFor(() => expect(deliveriesOf(runId).at(-1)).toMatchObject({ attempt: 2, status: 200 }), {
      timeout: 10_000,
    });
    expect(lost).toBeGreaterThan(0);
    const types = (await app.getEvents(runId)).map(({ eventType }) => eventType);
    expect(types.filter((type) => type === 'step_completed')).toHaveLength(3);
    expect(types.filter((type) => type === 'run_completed')).toHaveLength(1);
  });
});
