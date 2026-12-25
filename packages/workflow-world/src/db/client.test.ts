import type { Client } from '@libsql/client';
import { WorkflowRunNotFoundError } from '@workflow/errors';
import type { World } from '@workflow/world';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { startDatabaseServer, type DatabaseServer } from '../test-support/database-server.js';
import { count, logOf, recordingQueue, slotsOf, startRun } from '../test-support/world.js';
import { createWorld } from '../world.js';
import type { DatabaseClient } from './client.js';
import { COMPATIBLE_VERSION, SCHEMA_VERSION } from './schema.js';

const servers: DatabaseServer[] = [];
const startServer = async (file?: string): Promise<DatabaseServer> => {
  const server = await startDatabaseServer(file);
  servers.push(server);
  return server;
};
const worldOn = ({ url }: DatabaseServer): World => createWorld({ database: { url }, queue: recordingQueue() });

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('the workflow database', () => {
  it('can be a client of the app', () => {
    expectTypeOf<Client>().toExtend<DatabaseClient>();
  });

  it('is set up once by many instances that start at the same time on an empty one', async () => {
    const server = await startServer();
    const worlds = count(12).map(() => worldOn(server));
    const runIds = await Promise.all(worlds.map((world) => startRun(world)));
    for (const [index, runId] of runIds.entries()) {
      expect(slotsOf(await logOf(worlds[(index + 1) % 12]!, runId))).toEqual([1, 2]);
    }
    expect(server.query('SELECT version, compatible_version FROM wf_meta')).toEqual([
      { version: SCHEMA_VERSION, compatible_version: COMPATIBLE_VERSION },
    ]);
  });

  it('is checked once per instance, however many calls arrive first', async () => {
    const server = await startServer();
    const runId = await startRun(worldOn(server));
    const world = worldOn(server);
    const before = server.requests;
    await Promise.all(count(10).map(() => world.runs.get(runId)));
    expect(server.requests - before).toBe(11);
  });

  it('is set up although the first attempt fails', async () => {
    const server = await startServer();
    let requests = 0;
    server.fault = () =>
      ++requests <= 3 ? (['lost-request', 'lost-answer', 'lost-answer'] as const)[requests - 1] : undefined;
    const world = worldOn(server);
    const runId = await startRun(world);
    expect((await world.runs.get(runId)).status).toBe('running');
  });

  it('still serves the release before a migration, which runs next to the new one and after a rollback', async () => {
    const server = await startServer();
    const runId = await startRun(worldOn(server));
    server.query('UPDATE wf_meta SET version = 1000');
    const older = worldOn(server);
    expect((await older.runs.get(runId)).runId).toBe(runId);
    await startRun(older);
    expect(server.query('SELECT version FROM wf_meta')).toEqual([{ version: 1000 }]);
  });

  it('is not touched when only a newer version of this package can work with it', async () => {
    const server = await startServer();
    await startRun(worldOn(server));
    server.query('UPDATE wf_meta SET version = 1000, compatible_version = 1000');
    await expect(worldOn(server).runs.list()).rejects.toThrow(/newer version.*Update @gigadrive\/workflow-world/);
  });

  it('is asked for plain answers, because a libSQL server compresses large ones for seconds', async () => {
    const server = await startServer();
    await startRun(worldOn(server));
    expect(server.headers['accept-encoding']).toBe('identity');
  });

  it('keeps everything when all instances are gone', async () => {
    const first = await startServer();
    const world = worldOn(first);
    const runId = await startRun(world, { input: new Uint8Array([1, 2, 3]) });
    await world.close?.();
    expect((await worldOn(first).runs.get(runId)).input).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe('a client of the app', () => {
  // `require` gives another copy of the library than this package's `import`, as in an app.
  const library = createRequire(import.meta.url)('@libsql/client') as typeof import('@libsql/client');

  it.each(['http', 'file'])('is used as it is over %s, also when its writers collide', async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), 'workflow-world-'));
    try {
      const url = kind === 'http' ? (await startServer()).url : `file:${join(directory, 'workflow.db')}`;
      const clients = count(4).map(() => library.createClient({ url }));
      const worlds = clients.map((client) => createWorld({ database: { client }, queue: recordingQueue() }));
      const runId = await startRun(worlds[0]!);
      await Promise.all(
        count(12).map((index) =>
          worlds[index % 4]!.events.create(runId, {
            eventType: 'step_created',
            specVersion: worlds[0]!.specVersion!,
            correlationId: `step_${index}`,
            eventData: { stepName: 'step', input: new Uint8Array([index]) },
          })
        )
      );
      expect(slotsOf(await logOf(worlds[1]!, runId))).toEqual(count(14).map((index) => index + 1));
      const missing = worlds[0]!.runs.get('wrun_01ARZ3NDEKTSV4RRFFQ69G5FAV');
      await expect(missing).rejects.toSatisfy((error) => WorkflowRunNotFoundError.is(error));
      for (const client of clients) client.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('without credentials', () => {
  it('creates a World, and says what is missing on the first call that needs it', async () => {
    vi.stubEnv('GIGADRIVE_DATABASE_WORKFLOW_SDK_URL', '');
    vi.stubEnv('GIGADRIVE_DATABASE_WORKFLOW_SDK_TOKEN', '');
    const world = createWorld();
    const missing = /GIGADRIVE_DATABASE_WORKFLOW_SDK_URL is not set.*deploy again.*createWorld\(\)/;
    await expect(world.runs.list()).rejects.toThrow(missing);
    await expect(startRun(world)).rejects.toThrow(missing);
    await expect(world.streams.write('wrun_1', 'stream', 'a')).rejects.toThrow(missing);
  });

  it('finds them when they are set later', async () => {
    vi.stubEnv('GIGADRIVE_DATABASE_WORKFLOW_SDK_URL', '');
    const world = createWorld();
    await expect(world.runs.list()).rejects.toThrow(/is not set/);
    const { url } = await startServer();
    vi.stubEnv('GIGADRIVE_DATABASE_WORKFLOW_SDK_URL', url);
    expect((await world.runs.list()).data).toEqual([]);
  });
});
