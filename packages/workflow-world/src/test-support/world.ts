import {
  eventIdToSlot,
  SPEC_VERSION_LOCKS,
  type CreateEventParams,
  type Event,
  type EventResult,
  type MessageId,
  type Queue,
  type QueueOptions,
  type QueuePayload,
  type World,
} from '@workflow/world';
import { ulid } from 'ulid';
import { createWorld } from '../world.js';
import { startDatabaseServer, type DatabaseServer } from './database-server.js';

/** A queue that only remembers what was sent. */
export interface RecordingQueue extends Queue {
  sent: { queueName: string; message: QueuePayload; opts: QueueOptions | undefined }[];
}

export function recordingQueue(): RecordingQueue {
  const sent: RecordingQueue['sent'] = [];
  return {
    sent,
    queueAuthMode: 'skip',
    getDeploymentId: () => Promise.resolve('test'),
    queue(queueName, message, opts) {
      sent.push({ queueName, message, opts });
      return Promise.resolve({ messageId: `msg_${String(sent.length)}` as MessageId });
    },
    createQueueHandler: () => () => Promise.resolve(new Response()),
  };
}

export interface TestDatabase {
  /** Absent when the test runs against a database server of its own (`WORKFLOW_WORLD_TEST_DATABASE_URL`). */
  server: DatabaseServer | undefined;
  url: string;
  /** Another World on the same data, with a connection and a memory of its own, as another process has. */
  world(): World;
  close(): Promise<void>;
}

/** Starts a database for a test file. */
export async function startDatabase(): Promise<TestDatabase> {
  const external = process.env.WORKFLOW_WORLD_TEST_DATABASE_URL;
  const server = external ? undefined : await startDatabaseServer();
  const url = external ?? server?.url ?? '';
  const worlds: World[] = [];
  return {
    server,
    url,
    world() {
      const world = createWorld({ database: { url }, queue: recordingQueue() });
      worlds.push(world);
      return world;
    },
    async close() {
      await Promise.all(worlds.map(async (world) => world.close?.()));
      await server?.close();
    },
  };
}

export const newRunId = (): string => `wrun_${ulid()}`;

interface AnyEvents {
  create(runId: string, event: object, params?: CreateEventParams): Promise<EventResult>;
}

/** Sends any request, without the overloads that tie the answer to the event's type. */
export const send = (world: World, runId: string, event: object, params?: CreateEventParams): Promise<EventResult> =>
  (world.events as AnyEvents).create(runId, { specVersion: SPEC_VERSION_LOCKS, ...event }, params);

export interface NewRun {
  runId?: string;
  specVersion?: number;
  input?: Uint8Array;
  attributes?: Record<string, string>;
}

/** Creates a run that has started. */
export async function startRun(world: World, options: NewRun = {}): Promise<string> {
  const { runId = newRunId(), specVersion = SPEC_VERSION_LOCKS, input = new Uint8Array([1]), attributes } = options;
  await send(world, runId, {
    eventType: 'run_created',
    specVersion,
    eventData: {
      deploymentId: 'test',
      workflowName: 'workflow',
      input,
      ...(attributes && { attributes, allowReservedAttributes: true }),
    },
  });
  await send(world, runId, { eventType: 'run_started', specVersion });
  return runId;
}

/** A run's whole log, read page by page. */
export async function logOf(world: World, runId: string): Promise<Event[]> {
  const events: Event[] = [];
  for (let cursor: string | undefined; ;) {
    const page = await world.events.list({ runId, pagination: { sortOrder: 'asc', limit: 1000, cursor } });
    events.push(...page.data);
    if (!page.hasMore || !page.cursor) return events;
    cursor = page.cursor;
  }
}

/** The positions of events in their run's log. A log is dense: they count from 1 without a gap. */
export const slotsOf = (events: Event[]): number[] => events.map(({ eventId }) => eventIdToSlot(eventId)!);

export const count = (length: number): number[] => Array.from({ length }, (_, index) => index);
