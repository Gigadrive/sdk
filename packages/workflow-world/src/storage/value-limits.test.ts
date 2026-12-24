import type { World } from '@workflow/world';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { count, logOf, send, slotsOf, startDatabase, startRun, type TestDatabase } from '../test-support/world.js';

let database: TestDatabase;
let world: World;

beforeAll(async () => {
  database = await startDatabase();
  world = database.world();
});
afterAll(() => database.close());

const bytes = (length: number): Uint8Array => new Uint8Array(randomBytes(length));

const stepCompleted = (id: string, result: Uint8Array) => ({
  eventType: 'step_completed',
  correlationId: id,
  eventData: { stepName: 's', result },
});

describe('large values', () => {
  it('stores a payload just below the limit', async () => {
    const runId = await startRun(world);
    const result = bytes(1_900_000);
    await send(world, runId, stepCompleted('step_1', result));
    const [, , event] = await logOf(world, runId);
    expect(Buffer.compare((event as unknown as { eventData: { result: Uint8Array } }).eventData.result, result)).toBe(
      0
    );
  });

  it('refuses a larger one with what to do about it, and writes nothing', async () => {
    const runId = await startRun(world);
    await expect(send(world, runId, stepCompleted('step_1', bytes(2_100_000)))).rejects.toMatchObject({
      name: 'WorkflowWorldError',
      // Not 5xx: the runtime would send the same value again and again.
      status: 413,
      code: 'payload-too-large',
      message: expect.stringMatching(/2\.1 MB.*at most 1\.95 MB.*file storage/) as string,
    });
    expect(slotsOf(await logOf(world, runId))).toEqual([1, 2]);
  });

  it('refuses the input of a run that is too large, and creates no run', async () => {
    await expect(startRun(world, { input: bytes(2_100_000) })).rejects.toMatchObject({ status: 413 });
  });

  it('keeps the input and the output of a run in separate values, so each can be large', async () => {
    const runId = await startRun(world, { input: bytes(1_800_000) });
    await send(world, runId, { eventType: 'run_completed', eventData: { output: bytes(1_800_000) } });
    const run = await world.runs.get(runId);
    expect([(run.input as Uint8Array).length, (run.output as Uint8Array).length]).toEqual([1_800_000, 1_800_000]);
  });

  it('refuses only the item of a batch that is too large', async () => {
    const runId = await startRun(world);
    const { results } = await world.events.createBatch!(
      runId,
      [
        stepCompleted('step_1', bytes(10)),
        stepCompleted('step_2', bytes(2_100_000)),
        stepCompleted('step_3', bytes(10)),
      ].map((event) => ({ event: { specVersion: 11, ...event } })) as Parameters<
        NonNullable<World['events']['createBatch']>
      >[1]
    );
    expect(results.map(({ status }) => status)).toEqual([200, 413, 200]);
    expect((await logOf(world, runId)).map((event) => event.correlationId)).toEqual([
      undefined,
      undefined,
      'step_1',
      'step_3',
    ]);
  });

  it('reads a log that is larger than one answer of the database, page by page', async () => {
    const runId = await startRun(world);
    for (const index of count(9)) {
      const eventData = { stepName: 's', input: bytes(1_500_000) };
      await send(world, runId, { eventType: 'step_created', correlationId: `step_${String(index)}`, eventData });
    }

    const first = await world.events.list({ runId });
    expect(first.hasMore).toBe(true);
    expect(first.data.length).toBeGreaterThan(2);
    expect(slotsOf(await logOf(world, runId))).toEqual(count(11).map((index) => index + 1));
    const { data } = await world.steps.list({ runId, pagination: { limit: 20 } });
    expect(data).toHaveLength(9);
    // Without the payloads it is small, and comes at once.
    const light = await world.events.list({ runId, resolveData: 'none' });
    expect(light).toMatchObject({ hasMore: false });
    expect(light.data).toHaveLength(11);
  });
});
