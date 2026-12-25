import { createClient } from '@libsql/client/http';
import { EntityConflictError } from '@workflow/errors';
import type { World } from '@workflow/world';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Fault } from '../test-support/database-server.js';
import {
  count,
  logOf,
  newRunId,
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
afterEach(() => {
  if (database.server) database.server.fault = undefined;
});
afterAll(() => database.close());

/** Lets the next `times` writes go wrong. */
const failWrites = (fault: Fault, times = 1): void => {
  let left = times;
  database.server!.fault = ({ writes }) => (writes && left-- > 0 ? fault : undefined);
};

const stepCompleted = (id: string) => ({
  eventType: 'step_completed',
  correlationId: id,
  eventData: { stepName: 's', result: new TextEncoder().encode(id) },
});

const FAULTS: [string, Fault][] = [
  ['the request is lost', 'lost-request'],
  ['the write is committed and its answer is lost', 'lost-answer'],
  ['the platform limits requests', { status: 429, code: 'RATE_LIMITED' }],
  ['another writer holds the database', { status: 503, code: 'SQLITE_BUSY' }],
  ['the database is moving to another server', { status: 503, code: 'SHARD_UNAVAILABLE' }],
  ['the server fails in a way nobody has seen before', { status: 500, code: 'SOMETHING_NEW' }],
];

// The faults are injected by the server stand-in.
describe.skipIf(process.env.WORKFLOW_WORLD_TEST_DATABASE_URL).each(FAULTS)('when %s', (_name, fault) => {
  it('records an event once, and answers with it', async () => {
    const runId = await startRun(world);
    failWrites(fault, 2);
    const { event } = await send(world, runId, stepCompleted('step_1'));
    const log = await logOf(world, runId);
    expect(slotsOf(log)).toEqual([1, 2, 3]);
    expect(log[2]).toEqual(event);
  });

  it('answers an orchestrator as if nothing had happened', async () => {
    const runId = await startRun(world);
    const { snapshot, cursor } = await world.events.list({ runId });
    failWrites(fault);
    const answer = await send(world, runId, stepCompleted('step_1'), {
      inBand: true,
      expectedSeqInBand: snapshot!.seqInBand,
      sinceCursor: cursor!,
    });
    expect(answer.allocated).toBe(1);
    expect(answer.events?.map(({ eventId }) => eventId)).toEqual([answer.event!.eventId]);
    expect((await world.events.list({ runId })).snapshot).toEqual({
      seq: snapshot!.seq + 1,
      seqInBand: snapshot!.seqInBand + 1,
    });
  });

  it('writes a batch once', async () => {
    const runId = await startRun(world);
    failWrites(fault);
    const batch = ['step_1', 'step_2', 'step_3'].map((id) => ({ event: { specVersion: 11, ...stepCompleted(id) } }));
    const { results } = await world.events.createBatch!(
      runId,
      batch as Parameters<NonNullable<World['events']['createBatch']>>[1]
    );
    expect(results.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(slotsOf(await logOf(world, runId))).toEqual([1, 2, 3, 4, 5]);
  });

  it('creates a run, without taking its own creation for that of somebody else', async () => {
    const runId = newRunId();
    failWrites(fault);
    const { run } = await send(world, runId, {
      eventType: 'run_created',
      eventData: { deploymentId: 'test', workflowName: 'workflow', input: new Uint8Array([1]) },
    });
    expect(run).toMatchObject({ runId, status: 'pending' });
    expect(slotsOf(await logOf(world, runId))).toEqual([1]);
  });

  it('gives a hook its token, without taking itself for a conflict', async () => {
    const runId = await startRun(world);
    const token = `token of ${runId}`;
    failWrites(fault);
    const { event } = await send(world, runId, {
      eventType: 'hook_created',
      correlationId: `hook_${runId}`,
      eventData: { token },
    });
    expect(event!.eventType).toBe('hook_created');
    expect((await world.hooks.getByToken(token)).runId).toBe(runId);
  });

  it('writes the chunks of a stream once', async () => {
    const runId = newRunId();
    const name = `stream of ${runId}`;
    failWrites(fault);
    await world.streams.writeMulti!(runId, name, ['a', 'b']);
    await world.streams.write(runId, name, 'c');
    const { data } = await world.streams.getChunks(runId, name);
    expect(data.map((chunk) => new TextDecoder().decode(chunk.data))).toEqual(['a', 'b', 'c']);
  });

  it('repeats a read', async () => {
    const runId = await startRun(world);
    let failed = false;
    database.server!.fault = () => (failed ? undefined : ((failed = true), fault));
    expect((await world.runs.get(runId)).status).toBe('running');
    expect(failed).toBe(true);
  });
});

describe.skipIf(process.env.WORKFLOW_WORLD_TEST_DATABASE_URL)('under faults of every kind', () => {
  it('records what each of several instances wrote exactly once', async () => {
    const worlds = count(4).map(() => database.world());
    const runId = await startRun(world);
    let request = 0;
    // Every third request fails, each time in another way.
    database.server!.fault = () => (++request % 3 === 0 ? FAULTS[(request / 3) % FAULTS.length]![1] : undefined);
    await Promise.all(
      worlds.map(async (instance, writer) => {
        for (const index of count(10)) {
          await send(instance, runId, stepCompleted(`step_${String(writer)}_${String(index)}`));
        }
      })
    );
    database.server!.fault = undefined;

    const log = await logOf(world, runId);
    expect(slotsOf(log)).toEqual(count(42).map((index) => index + 1));
    const written = log.slice(2).map((event) => event.correlationId!);
    expect(new Set(written).size).toBe(40);
    for (const writer of count(4)) {
      const own = written.filter((id) => id.startsWith(`step_${String(writer)}_`));
      expect(own).toEqual(count(10).map((index) => `step_${String(writer)}_${String(index)}`));
    }
  });

  /** A World whose next write lands between the search for it and the rows the next attempt is decided from. */
  const startSlowWorld = (landed: () => Promise<unknown> = async () => {}) => {
    const client = createClient({ url: database.url });
    let slow = false;
    let late: (() => Promise<unknown>) | undefined;
    let looks = 0;
    const world = createWorld({
      queue: recordingQueue(),
      database: {
        client: {
          close: () => client.close(),
          async batch(statements, mode) {
            // The write is on its way for longer than anybody waits for its answer.
            if (mode === 'write' && slow) {
              slow = false;
              late = () => client.batch(statements, mode);
              throw new TypeError('fetch failed');
            }
            if (late && ++looks === 2) {
              await late();
              await landed();
            }
            return client.batch(statements, mode);
          },
        },
      },
    });
    return { world, slowDown: () => void (slow = true), looks: () => looks, close: () => client.close() };
  };

  it('knows its own write that lands only after it was looked for', async () => {
    const slow = startSlowWorld();
    slow.slowDown();
    const runId = newRunId();
    const { run } = await send(slow.world, runId, {
      eventType: 'run_created',
      eventData: { deploymentId: 'test', workflowName: 'workflow', input: new Uint8Array([1]) },
    });
    expect(run).toMatchObject({ runId, status: 'pending' });
    expect(slow.looks()).toBeGreaterThan(2);
    expect(slotsOf(await logOf(world, runId))).toEqual([1]);
    slow.close();
  });

  it('does not take a run for running that ended while its own write was on its way', async () => {
    const stepCreated = (id: string) => ({
      eventType: 'step_created',
      correlationId: id,
      eventData: { stepName: 's', input: new Uint8Array([1]) },
    });
    const slow = startSlowWorld(() =>
      send(world, runId, { eventType: 'run_completed', eventData: { output: new Uint8Array([1]) } })
    );
    const runId = await startRun(slow.world);
    slow.slowDown();
    await send(slow.world, runId, stepCreated('step_1'));
    await expect(send(slow.world, runId, stepCreated('step_2'))).rejects.toThrow(EntityConflictError);
    expect((await logOf(world, runId)).slice(2).map(({ eventType }) => eventType)).toEqual([
      'step_created',
      'run_completed',
    ]);
    slow.close();
  });

  it('reports a failure that will not pass at once, as one the queue tries again later', async () => {
    const runId = await startRun(world);
    failWrites({ status: 401, code: 'AUTH' }, 100);
    const started = Date.now();
    await expect(send(world, runId, stepCompleted('step_1'))).rejects.toMatchObject({
      name: 'WorkflowWorldError',
      status: 503,
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('hooks.list', () => {
  const createHooks = async (metadata: Uint8Array) => {
    const runId = await startRun(world);
    const ids = count(3).map((index) => `hook_${String(index)}_${runId}`);
    for (const id of ids) {
      await send(world, runId, { eventType: 'hook_created', correlationId: id, eventData: { token: id, metadata } });
    }
    return { runId, ids };
  };

  it('tells empty metadata from none', async () => {
    const { runId, ids } = await createHooks(new Uint8Array(0));
    const { data } = await world.hooks.list({ runId });
    expect(data.map(({ metadata }) => metadata)).toEqual(ids.map(() => new Uint8Array(0)));
    expect((await world.hooks.get(ids[0]!)).metadata).toEqual(new Uint8Array(0));
  });

  // Changes the database between two requests of one call.
  it.skipIf(process.env.WORKFLOW_WORLD_TEST_DATABASE_URL)(
    'leaves out a hook that goes away while it reads, and goes on behind it',
    async () => {
      const { runId, ids } = await createHooks(new Uint8Array([1]));
      const { server } = database;
      let requests = 0;
      server!.fault = () => {
        requests += 1;
        if (requests === 2) server!.query('DELETE FROM wf_hooks WHERE hook_id = ?', ids[1]!);
        return undefined;
      };
      const first = await world.hooks.list({ runId, pagination: { limit: 2 } });
      server!.fault = undefined;
      expect(first.data.map(({ hookId, metadata }) => [hookId, metadata])).toEqual([[ids[0], new Uint8Array([1])]]);
      expect(first.hasMore).toBe(true);
      const second = await world.hooks.list({ runId, pagination: { limit: 2, cursor: first.cursor! } });
      expect(second.data.map(({ hookId }) => hookId)).toEqual([ids[2]]);
    }
  );
});
