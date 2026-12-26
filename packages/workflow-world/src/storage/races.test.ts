import { EntityConflictError, InBandSupersededError, RunExpiredError } from '@workflow/errors';
import {
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  type EventResult,
  type World,
} from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  count,
  logOf,
  newRunId,
  send,
  slotsOf,
  startDatabase,
  startRun,
  type TestDatabase,
} from '../test-support/world.js';

/** Several Worlds that share nothing but the database, as function instances do. */
const INSTANCES = 5;

let database: TestDatabase;
let worlds: World[];

beforeAll(async () => {
  database = await startDatabase();
  worlds = count(INSTANCES).map(() => database.world());
});
afterAll(() => database.close());

const instance = (index: number): World => worlds[index % INSTANCES]!;

/** Makes `writes` calls at once, spread over the instances. */
const race = <T>(writes: number, write: (world: World, index: number) => Promise<T>) =>
  Promise.allSettled(count(writes).map((index) => write(instance(index), index)));

const accepted = <T>(results: PromiseSettledResult<T>[]): T[] =>
  results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
const refused = (results: PromiseSettledResult<unknown>[]): unknown[] =>
  results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));

const attribute = (key: string) => ({
  eventType: 'attr_set',
  eventData: { changes: [{ key, value: '1' }], writer: { type: 'step', stepId: 's', attempt: 1 } },
});

describe('events written at once by several instances', () => {
  it('keeps every event at a position of its own, without a gap', async () => {
    const runId = await startRun(instance(0));
    const results = await race(40, (world, index) =>
      send(world, runId, {
        eventType: 'step_completed',
        correlationId: `step_${String(index)}`,
        eventData: { stepName: 's', result: new Uint8Array([index]) },
      })
    );
    expect(refused(results)).toEqual([]);

    const log = await logOf(instance(1), runId);
    expect(slotsOf(log)).toEqual(count(42).map((index) => index + 1));
    // What each writer was told about its event is what is in the log.
    const byId = new Map(log.map((event) => [event.eventId, event]));
    for (const { event } of accepted(results)) expect(byId.get(event!.eventId)).toEqual(event);
  });

  it('loses no change that builds on the run as it is', async () => {
    const runId = await startRun(instance(0));
    const results = await race(20, (world, index) => send(world, runId, attribute(`key${String(index)}`)));
    expect(refused(results)).toEqual([]);
    const { attributes } = await instance(3).runs.get(runId);
    expect(Object.keys(attributes ?? {})).toHaveLength(20);
  });

  it('keeps the events of a batch together and in order', async () => {
    const runId = await startRun(instance(0));
    const results = await race(12, (world, batch) =>
      world.events.createBatch!(
        runId,
        count(6).map((index) => ({
          event: {
            eventType: 'step_created',
            specVersion: 11,
            correlationId: `step_${String(batch)}_${String(index)}`,
            eventData: { stepName: 's', input: new Uint8Array([index]) },
          },
        })) as Parameters<NonNullable<World['events']['createBatch']>>[1]
      )
    );
    expect(refused(results)).toEqual([]);

    const log = await logOf(instance(2), runId);
    expect(slotsOf(log)).toEqual(count(74).map((index) => index + 1));
    const created = log.filter(({ eventType }) => eventType === 'step_created').map((event) => event.correlationId!);
    for (const batch of count(12)) {
      const first = created.indexOf(`step_${String(batch)}_0`);
      expect(created.slice(first, first + 6)).toEqual(
        count(6).map((index) => `step_${String(batch)}_${String(index)}`)
      );
    }
  });

  it('accepts one of the orchestrators that hold the same count', async () => {
    const runId = await startRun(instance(0));
    const { snapshot } = await instance(0).events.list({ runId });
    const results = await race(15, (world, index) =>
      send(world, runId, attribute(`key${String(index)}`), { inBand: true, expectedSeqInBand: snapshot!.seqInBand })
    );
    expect(accepted(results)).toHaveLength(1);
    expect(refused(results).every((error) => InBandSupersededError.is(error))).toBe(true);
    const after = await instance(1).events.list({ runId });
    expect(after.snapshot).toEqual({ seq: snapshot!.seq + 1, seqInBand: snapshot!.seqInBand + 1 });
  });

  it('creates a run once, whether its creation or its start arrives first', async () => {
    const runId = newRunId();
    const eventData = { deploymentId: 'test', workflowName: 'workflow', input: new Uint8Array([1]) };
    const results = await race(10, (world, index) =>
      send(world, runId, { eventType: index % 2 ? 'run_created' : 'run_started', eventData })
    );
    expect(refused(results).every((error) => EntityConflictError.is(error))).toBe(true);
    const log = await logOf(instance(0), runId);
    expect(log.map(({ eventType }) => eventType)).toEqual(['run_created', 'run_started']);
  });

  it('ends a run once', async () => {
    const runId = await startRun(instance(0));
    const results = await race(9, (world, index) =>
      send(
        world,
        runId,
        index % 2
          ? { eventType: 'run_completed', eventData: { output: new Uint8Array([2]) } }
          : { eventType: 'run_failed', eventData: { error: new Uint8Array([3]) } }
      )
    );
    expect(accepted(results)).toHaveLength(1);
    expect(refused(results).every((error) => EntityConflictError.is(error))).toBe(true);
    expect(
      (await logOf(instance(0), runId)).filter(({ eventType }) => /_(completed|failed)$/.test(eventType))
    ).toHaveLength(1);
  });

  it('gives a step to one of the deliveries that start it, on a run that leaves this to the World', async () => {
    const specVersion = SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM;
    const runId = await startRun(instance(0), { specVersion });
    const start = { eventType: 'step_started', specVersion, correlationId: 'step_1' };
    const results = await race(10, (world) =>
      send(world, runId, { ...start, eventData: { stepName: 's', input: new Uint8Array([1]) } })
    );
    expect(accepted(results)).toHaveLength(1);
    expect(refused(results).every((error) => EntityConflictError.is(error))).toBe(true);
    expect(await instance(4).steps.get(runId, 'step_1')).toMatchObject({ status: 'running', attempt: 1 });

    // Nor does a start that arrives late count as another attempt once the run is over.
    await send(instance(1), runId, { eventType: 'run_cancelled', specVersion });
    await expect(send(instance(2), runId, start)).rejects.toSatisfy((error) => RunExpiredError.is(error));
    expect(await instance(3).steps.get(runId, 'step_1')).toMatchObject({ status: 'running', attempt: 1 });
  });
});

describe('hooks', () => {
  it('gives a token to one of the runs that ask for it, and names it to the others', async () => {
    const runIds = await Promise.all(count(8).map((index) => startRun(instance(index))));
    const results = accepted(
      await race(8, (world, index) =>
        send(world, runIds[index]!, {
          eventType: 'hook_created',
          correlationId: `hook_${String(index)}`,
          eventData: { token: 'contended' },
        })
      )
    );
    expect(results).toHaveLength(8);
    const owner = (await instance(0).hooks.getByToken('contended')).runId;
    expect(results.filter(({ event }) => event!.eventType === 'hook_created')).toHaveLength(1);
    for (const { event } of results) {
      if (event!.runId === owner) expect(event!.eventType).toBe('hook_created');
      else expect(event).toMatchObject({ eventType: 'hook_conflict', eventData: { conflictingRunId: owner } });
    }
  });

  it('records a resume once, however many deliveries bring it', async () => {
    const runId = await startRun(instance(0));
    await send(instance(0), runId, {
      eventType: 'hook_created',
      correlationId: 'hook_r',
      eventData: { token: 'resumed' },
    });
    const received = {
      eventType: 'hook_received',
      correlationId: 'hook_r',
      eventData: { token: 'resumed', payload: new Uint8Array([7]) },
    };
    const results = await race(10, (world) => send(world, runId, received, { resumeId: 'resume_1' }));
    expect(refused(results)).toEqual([]);
    expect(new Set(accepted(results).map(({ event }) => event!.eventId)).size).toBe(1);
    expect((await logOf(instance(0), runId)).filter(({ eventType }) => eventType === 'hook_received')).toHaveLength(1);
  });
});

describe('locks and rate limits', () => {
  /** Writes as the run's only orchestrator does: with the count its log has now. */
  const inBand = async (world: World, runId: string, event: Record<string, unknown>): Promise<EventResult> => {
    const { snapshot } = await world.events.list({ runId, pagination: { limit: 1 } });
    return send(world, runId, event, { inBand: true, expectedSeqInBand: snapshot!.seqInBand });
  };

  it('never has two holders of a lock, and passes it on', async () => {
    const runIds = await Promise.all(count(6).map((index) => startRun(instance(index))));
    const lock = { key: 'printer', concurrency: 1, leaseTtlMs: 60_000 };
    const asked = accepted(
      await race(6, (world, index) =>
        inBand(world, runIds[index]!, { eventType: 'lock_created', correlationId: 'lock_1', eventData: lock })
      )
    );
    expect(asked).toHaveLength(6);
    let holders = asked.filter(({ event }) => event!.eventType === 'lock_acquired');
    expect(holders).toHaveLength(1);

    const held: string[] = [];
    while (holders.length > 0) {
      const { runId, eventData } = holders[0]!.event as unknown as {
        runId: string;
        eventData: { fencingToken: number };
      };
      held.push(runId);
      const released = await inBand(instance(held.length), runId, {
        eventType: 'lock_released',
        correlationId: 'lock_1',
        eventData: { fencingToken: eventData.fencingToken },
      });
      const next = released.lockHandoffs ?? [];
      expect(next.length).toBeLessThanOrEqual(1);
      holders = await Promise.all(
        next.map(async (handoff) => {
          const log = await logOf(instance(0), handoff.runId);
          const createdSlot = slotsOf(log.filter(({ eventType }) => eventType === 'lock_created'))[0];
          return inBand(instance(0), handoff.runId, {
            eventType: 'lock_acquired',
            correlationId: 'lock_1',
            eventData: { createdSlot, key: 'printer' },
          });
        })
      );
    }
    expect(new Set(held)).toEqual(new Set(runIds));
  });

  it('reserves one slot for a call that is in a batch twice', async () => {
    const [world, runId] = [instance(0), await startRun(instance(0))];
    const { snapshot } = await world.events.list({ runId });
    const call = {
      event: {
        eventType: 'rate_created',
        specVersion: SPEC_VERSION_LOCKS,
        correlationId: 'rate_1',
        eventData: { key: `twice ${runId}`, limit: 1, periodMs: 1000, expiresAt: new Date(Date.now() + 60_000) },
      },
    } as Parameters<NonNullable<World['events']['createBatch']>>[1][number];
    const { results } = await world.events.createBatch!(runId, [call, call], {
      inBand: true,
      expectedSeqInBand: snapshot!.seqInBand,
    });
    expect(results.map(({ status }) => status)).toEqual([200, 409]);
    expect((await logOf(world, runId)).filter(({ correlationId }) => correlationId === 'rate_1')).toHaveLength(1);
  });

  it('gives every call its own slot of a rate limit', async () => {
    const runIds = await Promise.all(count(8).map((index) => startRun(instance(index))));
    const results = accepted(
      await race(8, (world, index) =>
        inBand(world, runIds[index]!, {
          eventType: 'rate_created',
          correlationId: 'rate_1',
          eventData: { key: 'api', limit: 1, periodMs: 1000, expiresAt: new Date(Date.now() + 60_000) },
        })
      )
    );
    expect(results).toHaveLength(8);
    const slots = results.map(({ event }) => {
      const { acquireAt } = (event as unknown as { eventData: { acquireAt: Date } }).eventData;
      return new Date(acquireAt).getTime();
    });
    slots.sort((a, b) => a - b);
    for (const [index, slot] of slots.slice(1).entries()) expect(slot - slots[index]!).toBeGreaterThanOrEqual(1000);
  });
});
