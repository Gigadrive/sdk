import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDatabaseServer, type DatabaseServer } from './database-server.js';
import { SIGNING_SECRET, startQueueServer, type QueueServer } from './queue-server.js';

/** The variables the platform sets in a deployment that contains workflows. */
export const platformEnv = (database: string, queue: QueueServer): Record<string, string> => ({
  GIGADRIVE_API_BASE_URL: queue.url,
  GIGADRIVE_APPLICATION_ID: '00000000-0000-4000-8000-000000000001',
  GIGADRIVE_BEARER_TOKEN: 'test-token',
  GIGADRIVE_DATABASE_WORKFLOW_SDK_TOKEN: 'test-token',
  GIGADRIVE_DATABASE_WORKFLOW_SDK_URL: database,
  GIGADRIVE_DEPLOYMENT_ID: '00000000-0000-4000-8000-000000000002',
  GIGADRIVE_QUEUE_SIGNING_SECRET: SIGNING_SECRET,
});

export interface Platform {
  /** Absent when the test runs against a database server of its own (`WORKFLOW_WORLD_TEST_DATABASE_URL`). */
  database: DatabaseServer | undefined;
  queue: QueueServer;
  /** A file that exports the World under test, for `WORKFLOW_TARGET_WORLD`. */
  world: string;
  env: Record<string, string>;
  close(): Promise<void>;
}

/** Starts stand-ins for the platform's database and queues, and builds the World as one file. */
export async function startPlatform(): Promise<Platform> {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-world-'));
  const world = join(directory, 'world.cjs');
  const external = process.env.WORKFLOW_WORLD_TEST_DATABASE_URL;
  const [queue, database] = await Promise.all([
    startQueueServer(),
    external ? undefined : startDatabaseServer(),
    build({
      entryPoints: [fileURLToPath(new URL('./target-world.ts', import.meta.url))],
      outfile: world,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      logLevel: 'error',
    }),
  ]);
  return {
    database,
    queue,
    world,
    env: platformEnv(external ?? database?.url ?? '', queue),
    async close() {
      await Promise.all([queue.close(), database?.close()]);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
