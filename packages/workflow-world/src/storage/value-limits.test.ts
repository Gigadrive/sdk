import { createClient } from '@libsql/client/http';
import type { CreateEventParams, World } from '@workflow/world';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  count,
  logOf,
  recordingQueue,
  send,
  slotsOf,
  startDatabase,
  startRun,
  type TestDatabase,
} from '../test-support/world.js';
import { createWorld } from '../world.js';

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

  it('writes a batch whose steps are more than one answer of the database holds', async () => {
    const runId = await startRun(world, { specVersion: 8 });
    const steps = count(7).map((index) => ({
      event: {
        eventType: 'step_created',
        specVersion: 8,
        correlationId: `step_${String(index)}`,
        eventData: { stepName: 's', input: bytes(1_500_000) },
      },
    }));
    const { results } = await world.events.createBatch!(
      runId,
      steps as Parameters<NonNullable<World['events']['createBatch']>>[1]
    );
    expect(results.map(({ status, step }) => [status, step?.stepId, step?.status])).toEqual(
      steps.map(({ event }) => [200, event.correlationId, 'pending'])
    );
    const { data } = await world.steps.list({ runId, pagination: { sortOrder: 'asc' } });
    expect(data.map(({ input }) => (input as Uint8Array).length)).toEqual(steps.map(() => 1_500_000));
  });

  it('reads a step whose attempts left more than one answer of the database holds', async () => {
    const runId = await startRun(world);
    const step = (eventType: string, eventData?: object) =>
      send(world, runId, { eventType, correlationId: 'step_1', eventData: { stepName: 's', ...eventData } });
    const [input, result] = [bytes(1_500_000), bytes(1_500_000)];
    const errors = count(7).map(() => bytes(1_500_000));
    await step('step_created', { input });
    for (const error of errors) {
      await step('step_started');
      await step('step_retrying', { error, retryAfter: new Date() });
    }
    const isSame = (value: unknown, expected: Uint8Array) => Buffer.compare(value as Uint8Array, expected) === 0;
    const waiting = await world.steps.get(runId, 'step_1');
    expect(waiting).toMatchObject({ status: 'pending', attempt: 7 });
    expect([isSame(waiting.input, input), isSame(waiting.error, errors[6]!)]).toEqual([true, true]);

    await step('step_started');
    await step('step_completed', { result });
    // What comes after the outcome does not count.
    await step('step_retrying', { error: bytes(1_500_000), retryAfter: new Date() });
    const done = await world.steps.get(runId, 'step_1');
    expect(done).toMatchObject({ status: 'completed', attempt: 8 });
    expect([isSame(done.input, input), isSame(done.output, result), isSame(done.error, errors[6]!)]).toEqual([
      true,
      true,
      true,
    ]);
    const light = await world.steps.get(runId, 'step_1', { resolveData: 'none' });
    expect(light).toMatchObject({ status: 'completed', input: undefined, output: undefined });
    expect(isSame(light.error, errors[6]!)).toBe(true);
  });

  it('lists hooks whose metadata is more than one answer of the database holds', async () => {
    const runId = await startRun(world);
    for (const index of count(6)) {
      const id = `hook_${String(index)}_${runId}`;
      const eventData = { token: id, metadata: bytes(1_800_000) };
      await send(world, runId, { eventType: 'hook_created', correlationId: id, eventData });
    }
    const { data } = await world.hooks.list({ runId });
    expect(data.map(({ metadata }) => (metadata as Uint8Array).length)).toEqual(count(6).map(() => 1_800_000));
    const light = await world.hooks.list({ runId, resolveData: 'none' });
    expect(light.data.map(({ metadata }) => metadata)).toEqual(count(6).map(() => undefined));
  });

  it('finishes a step whose values and log are more than one answer of the database holds', async () => {
    const runId = await startRun(world, { specVersion: 8 });
    const step = (eventType: string, eventData?: object, params?: CreateEventParams) =>
      send(
        world,
        runId,
        { eventType, specVersion: 8, correlationId: 'step_1', eventData: { stepName: 's', ...eventData } },
        params
      );
    const [input, error, result] = count(3).map(() => bytes(1_900_000));
    await step('step_created', { input });
    await step('step_started');
    await step('step_retrying', { error, retryAfter: new Date() });
    await step('step_started');
    const answer = await step('step_completed', { result }, { sinceCursor: '' });
    expect(answer.step).toMatchObject({ status: 'completed', attempt: 2 });
    const { step: done } = answer;
    expect([done!.input, done!.error, done!.output].map((value) => (value as Uint8Array).length)).toEqual(
      count(3).map(() => 1_900_000)
    );
    expect(answer.event).toMatchObject({ eventType: 'step_completed' });
    expect(answer.events![0]).toMatchObject({ eventType: 'run_created' });
    const log = await logOf(world, runId);
    expect(log.filter(({ eventType }) => eventType === 'step_completed')).toHaveLength(1);
  });

  it('answers with the steps as the write left them, also when one is written to again before that is read', async () => {
    const runId = await startRun(world, { specVersion: 8 });
    const ids = count(7).map((index) => `step_${String(index)}`);
    const event = (eventType: string, correlationId: string, eventData?: object) => ({
      eventType,
      specVersion: 8,
      correlationId,
      eventData: { stepName: 's', ...eventData },
    });
    for (const id of ids) {
      await send(world, runId, event('step_created', id, { input: bytes(1) }));
      await send(world, runId, event('step_started', id));
    }

    const client = createClient({ url: database.url });
    let isApart = false;
    let isWritten = false;
    let attemptOfOther: number | undefined;
    const slow = createWorld({
      queue: recordingQueue(),
      database: {
        client: {
          close: () => client.close(),
          async batch(statements, mode) {
            if (isWritten && attemptOfOther === undefined) {
              attemptOfOther = (await send(world, runId, event('step_started', ids[0]!))).step?.attempt;
            }
            try {
              const results = await client.batch(statements, mode);
              // The write that was sent again without its answer.
              isWritten = isApart && mode === 'write';
              return results;
            } catch (error) {
              isApart = (error as { code?: string }).code === 'RESPONSE_TOO_LARGE';
              throw error;
            }
          },
        },
      },
    });
    const { results } = await slow.events.createBatch!(
      runId,
      ids.map((id) => ({
        event: event('step_retrying', id, { error: bytes(1_500_000), retryAfter: new Date() }),
      })) as Parameters<NonNullable<World['events']['createBatch']>>[1]
    );
    expect(attemptOfOther).toBe(2);
    expect(results.map(({ step }) => [step?.stepId, step?.status, step?.attempt])).toEqual(
      ids.map((id) => [id, 'pending', 1])
    );
    client.close();
  });

  it('writes a batch of failures once, and answers with all of them', async () => {
    const runId = await startRun(world, { specVersion: 8 });
    const ids = count(7).map((index) => `step_${String(index)}`);
    for (const correlationId of ids) {
      for (const eventType of ['step_created', 'step_started']) {
        const eventData = { stepName: 's', ...(eventType === 'step_created' && { input: bytes(1) }) };
        await send(world, runId, { eventType, specVersion: 8, correlationId, eventData });
      }
    }
    const { results } = await world.events.createBatch!(
      runId,
      ids.map((correlationId) => ({
        event: {
          eventType: 'step_failed',
          specVersion: 8,
          correlationId,
          eventData: { stepName: 's', error: bytes(1_500_000) },
        },
      })) as Parameters<NonNullable<World['events']['createBatch']>>[1]
    );
    expect(results.map(({ step }) => [step?.stepId, step?.status, (step?.error as Uint8Array).length])).toEqual(
      ids.map((id) => [id, 'failed', 1_500_000])
    );
    expect((await logOf(world, runId)).filter(({ eventType }) => eventType === 'step_failed')).toHaveLength(7);
  });

  it('lists and resumes hooks with large metadata that is not binary', async () => {
    const runId = await startRun(world);
    const ids = count(6).map((index) => `hook_${String(index)}_${runId}`);
    const metadata = { text: '"'.repeat(900_000) };
    for (const id of ids) {
      await send(world, runId, { eventType: 'hook_created', correlationId: id, eventData: { token: id, metadata } });
    }
    const { data } = await world.hooks.list({ runId });
    expect(data.map(({ hookId }) => hookId)).toEqual(ids);
    expect(data.every((hook) => (hook.metadata as typeof metadata).text === metadata.text)).toBe(true);
    const light = await world.hooks.list({ runId, resolveData: 'none' });
    expect(light.data.map(({ hookId, metadata }) => [hookId, metadata])).toEqual(ids.map((id) => [id, undefined]));

    const { results } = await world.events.createBatch!(
      runId,
      ids.map((id) => ({
        event: {
          eventType: 'hook_received',
          specVersion: 11,
          correlationId: id,
          eventData: { token: id, payload: bytes(1) },
        },
      })) as Parameters<NonNullable<World['events']['createBatch']>>[1]
    );
    expect(results.map(({ status }) => status)).toEqual(ids.map(() => 200));
    expect(((await world.hooks.get(ids[0]!)).metadata as typeof metadata).text).toBe(metadata.text);
  });

  it('resumes a hook whose metadata is nested deeper than the database parses', async () => {
    const runId = await startRun(world);
    const token = `hook_${runId}`;
    let metadata: unknown = 'innermost';
    for (let level = 0; level < 1100; level += 1) metadata = [metadata];
    await send(world, runId, {
      eventType: 'hook_created',
      correlationId: token,
      eventData: { token, metadata },
    });
    await send(world, runId, {
      eventType: 'hook_received',
      correlationId: token,
      eventData: { token, payload: bytes(1) },
    });
    expect((await logOf(world, runId)).at(-1)).toMatchObject({ eventType: 'hook_received', correlationId: token });
  });

  it('ends a run with large values, and answers with the log it was written to', async () => {
    const runId = await startRun(world, { input: bytes(1_900_000) });
    for (const index of count(3)) await send(world, runId, stepCompleted(`step_${String(index)}`, bytes(1_500_000)));
    const event = { eventType: 'run_completed', eventData: { output: bytes(1_900_000) } };
    const { run, events } = await send(world, runId, event, { sinceCursor: '' });
    expect([(run!.input as Uint8Array).length, (run!.output as Uint8Array).length]).toEqual([1_900_000, 1_900_000]);
    expect(events!.length).toBeGreaterThan(0);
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
