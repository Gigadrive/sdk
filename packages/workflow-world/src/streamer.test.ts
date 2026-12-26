import type { World } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { count, newRunId, send, startDatabase, startRun, type TestDatabase } from './test-support/world.js';

let database: TestDatabase;
/** Two instances: one writes, the other reads. */
let writer: World;
let reader: World;

beforeAll(async () => {
  database = await startDatabase();
  writer = database.world();
  reader = database.world();
});
afterAll(() => database.close());

const newStream = () => {
  const runId = newRunId();
  return { runId, name: `stream of ${runId}` };
};
const text = (chunk: Uint8Array | undefined): string => new TextDecoder().decode(chunk);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(text(chunk));
  return chunks;
}

describe('streams', () => {
  it('follows a stream that another instance writes, until it is closed', async () => {
    const { runId, name } = newStream();
    const chunks = readAll(await reader.streams.get(runId, name));
    for (const index of count(5)) {
      await writer.streams.write(runId, name, String(index));
      await pause(15);
    }
    await writer.streams.close(runId, name);
    expect(await chunks).toEqual(['0', '1', '2', '3', '4']);
  });

  it('goes on from any chunk, counted from the start or from the end', async () => {
    const { runId, name } = newStream();
    await writer.streams.writeMulti!(runId, name, ['a', 'b', 'c', 'd']);
    await writer.streams.close(runId, name);
    expect(await readAll(await reader.streams.get(runId, name, 2))).toEqual(['c', 'd']);
    expect(await readAll(await reader.streams.get(runId, name, -1))).toEqual(['d']);
    expect(await readAll(await reader.streams.get(runId, name, 9))).toEqual([]);
  });

  it('keeps the order of each of several writers', async () => {
    const { runId, name } = newStream();
    const writers = count(6).map(() => database.world());
    await Promise.all(
      writers.map(async (world, index) => {
        for (const step of count(8)) await world.streams.write(runId, name, `${String(index)}:${String(step)}`);
      })
    );
    const { data } = await reader.streams.getChunks(runId, name);
    expect(data.map(({ index }) => index)).toEqual(count(48));
    for (const index of count(6)) {
      const own = data.map((chunk) => text(chunk.data)).filter((chunk) => chunk.startsWith(`${String(index)}:`));
      expect(own).toEqual(count(8).map((step) => `${String(index)}:${String(step)}`));
    }
  });

  it('refuses a chunk that is too large, with what to do about it', async () => {
    const { runId, name } = newStream();
    await expect(writer.streams.write(runId, name, new Uint8Array(2_100_000))).rejects.toMatchObject({
      status: 413,
      message: expect.stringContaining('Write it in smaller chunks') as string,
    });
    expect(await reader.streams.getInfo(runId, name)).toEqual({ tailIndex: -1, done: false });
  });

  it('reads and writes more than one answer or request holds', async () => {
    const { runId, name } = newStream();
    await writer.streams.writeMulti!(
      runId,
      name,
      count(9).map((index) => new Uint8Array(1_500_000).fill(index))
    );
    await writer.streams.close(runId, name);
    const sizes: number[] = [];
    for await (const chunk of await reader.streams.get(runId, name)) sizes.push(chunk.byteLength);
    expect(sizes).toEqual(count(9).map(() => 1_500_000));
  });

  it('ends the streams of a run whose data is deleted', async () => {
    const runId = await startRun(writer);
    const name = `stream of ${runId}`;
    await writer.streams.write(runId, name, 'secret');
    await send(writer, runId, { eventType: 'run_completed', eventData: { output: new Uint8Array([1]) } });
    await writer.runs.deleteDataMany!({ runIds: [runId] });
    await writer.streams.write(runId, name, 'late');
    expect(await readAll(await reader.streams.get(runId, name))).toEqual([]);
  });
});

// Counts the requests that reach the server stand-in.
describe.skipIf(process.env.WORKFLOW_WORLD_TEST_DATABASE_URL)('a reader that waits', () => {
  it('asks less and less often, and not at all once it is cancelled', async () => {
    const { runId, name } = newStream();
    await writer.streams.write(runId, name, 'first');
    const stream = (await reader.streams.get(runId, name)).getReader();
    expect(text((await stream.read()).value)).toBe('first');

    const server = database.server!;
    const next = stream.read();
    const before = server.requests;
    await pause(1200);
    const asked = server.requests - before;
    expect(asked).toBeGreaterThan(2);
    expect(asked).toBeLessThan(20);

    await stream.cancel();
    expect(await next).toMatchObject({ done: true });
    const atCancel = server.requests;
    await pause(1100);
    expect(server.requests - atCancel).toBeLessThanOrEqual(1);
  });

  it('reads nothing ahead of its consumer', async () => {
    const { runId, name } = newStream();
    await writer.streams.writeMulti!(runId, name, ['a', 'b']);
    const before = database.server!.requests;
    const stream = await reader.streams.get(runId, name);
    await pause(50);
    expect(database.server!.requests).toBe(before);
    await stream.cancel();
  });
});
