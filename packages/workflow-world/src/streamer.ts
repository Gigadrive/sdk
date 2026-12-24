/**
 * `world.streams`: chunks in the database, numbered from 0 per stream.
 *
 * There is no way for the database to announce a chunk, so a live read looks again and again: often while
 * the stream is growing, and up to a second apart once it is quiet. A writer in the same process wakes it
 * at once.
 */

import type { ResultSet } from '@libsql/client/http';
import type { Streamer } from '@workflow/world';
import type { Database, Statement } from './db/client.js';
import { databaseError, failureKind, payloadTooLarge, RetryWindow } from './db/client.js';
import { textOf } from './db/codec.js';
import { assertSafeEntityId, randomId } from './ids.js';
import { signal, streamGrew, waitForSignal } from './signals.js';
import { groupBySize } from './storage/pages.js';
import { MAX_ROW_BYTES } from './storage/store.js';

/** How long a live read waits before it looks again: from the first after a chunk, to a quiet stream. */
const MIN_POLL_MS = 25;
const MAX_POLL_MS = 1000;
const POLL_BACKOFF = 1.5;

/** What one read of a stream returns at most. Answers of the database are limited to 10 MB. */
const MAX_READ_CHUNKS = 1000;
const MAX_READ_BYTES = 5_000_000;

const encoder = new TextEncoder();
const toBytes = (chunk: string | Uint8Array): Uint8Array => (typeof chunk === 'string' ? encoder.encode(chunk) : chunk);

/** The stream's row, created with its first write. A run whose data was deleted gets no new data. */
const createStream = (runId: string, name: string): Statement => ({
  sql: `INSERT INTO wf_streams (name, run_id, chunks, closed)
    VALUES (?, ?, 0, coalesce((SELECT purged FROM wf_runs WHERE run_id = ?), 0)) ON CONFLICT (name) DO NOTHING`,
  args: [name, runId, runId],
});

const readHead = (name: string): Statement => ({
  sql: 'SELECT chunks, closed FROM wf_streams WHERE name = ?',
  args: [name],
});

/** The chunks from `from` on, up to `limit` of them and as many as fit in one answer, but at least one. */
const readChunks = (name: string, from: number, limit: number): Statement => ({
  sql: `SELECT idx, data FROM wf_stream_chunks WHERE name = ? AND idx IN (
      SELECT idx FROM (
        SELECT idx, bytes, sum(bytes) OVER (ORDER BY idx) AS total FROM (
          SELECT idx, length(data) AS bytes FROM wf_stream_chunks WHERE name = ? AND idx >= ? ORDER BY idx LIMIT ?
        )
      ) WHERE total <= ${MAX_READ_BYTES} OR total = bytes
    ) ORDER BY idx`,
  args: [name, name, from, limit],
});

interface StreamState {
  chunks: { index: number; data: Uint8Array }[];
  /** How many chunks were written so far. */
  count: number;
  closed: boolean;
}

function parseState(head: ResultSet, chunks?: ResultSet): StreamState {
  const [row] = head.rows;
  return {
    chunks: (chunks?.rows ?? []).map(({ idx, data }) => ({
      index: Number(idx),
      data: new Uint8Array(data as ArrayBuffer),
    })),
    count: Number(row?.chunks ?? 0),
    closed: Number(row?.closed ?? 0) === 1,
  };
}

/** `world.streams`. */
export function createStreams(db: Database): Streamer['streams'] {
  async function readState(name: string, from: number, limit: number): Promise<StreamState> {
    const [head, chunks] = await db.read([readHead(name), readChunks(name, from, limit)]);
    return parseState(head, chunks);
  }

  /** Runs a write that can be repeated. `attempt` counts from 1. */
  async function writeUntilAnswered(statements: (attempt: number) => Statement[]): Promise<void> {
    const retries = new RetryWindow();
    for (let attempt = 1; ; attempt += 1) {
      try {
        await db.write(statements(attempt));
        return;
      } catch (error) {
        if (failureKind(error) === 'permanent') throw databaseError(error);
        await retries.next(error);
      }
    }
  }

  /** Appends chunks as one group, once, however often the write has to be sent. */
  async function append(runId: string, name: string, chunks: Uint8Array[]): Promise<void> {
    const operation = randomId();
    await writeUntilAnswered((attempt) => {
      const writeId = `${operation}.${attempt}`;
      // An attempt whose answer was lost may have been written.
      const isNew = `closed = 0 AND NOT EXISTS (
        SELECT 1 FROM wf_stream_chunks WHERE name = ? AND write_id GLOB ? AND write_id <> ?)`;
      const isNewArgs = [name, `${operation}.*`, writeId];
      const guard = attempt === 1 ? { sql: 'closed = 0', args: [] } : { sql: isNew, args: isNewArgs };
      return [
        createStream(runId, name),
        ...chunks.map((chunk, index) => ({
          sql: `INSERT INTO wf_stream_chunks (name, idx, write_id, data)
            SELECT name, chunks + ?, ?, ? FROM wf_streams WHERE name = ? AND ${guard.sql}`,
          args: [index, writeId, chunk, name, ...guard.args],
        })),
        {
          sql: `UPDATE wf_streams SET chunks = chunks + ? WHERE name = ? AND ${guard.sql}`,
          args: [chunks.length, name, ...guard.args],
        },
      ];
    });
    signal(streamGrew(name));
  }

  async function write(runId: string, name: string, chunks: (string | Uint8Array)[]): Promise<void> {
    assertSafeEntityId('runId', runId);
    const data = chunks.map(toBytes);
    for (const { byteLength } of data) {
      if (byteLength <= MAX_ROW_BYTES) continue;
      throw payloadTooLarge(
        `A chunk of the stream "${name}" is ${(byteLength / 1_000_000).toFixed(1)} MB, and the workflow database ` +
          `stores at most ${(MAX_ROW_BYTES / 1_000_000).toFixed(2)} MB per value. Write it in smaller chunks.`
      );
    }
    for (const group of groupBySize(data, ({ byteLength }) => byteLength)) await append(runId, name, group);
  }

  return {
    write: (runId, name, chunk) => write(runId, name, [chunk]),
    writeMulti: write,

    async close(runId, name) {
      assertSafeEntityId('runId', runId);
      await writeUntilAnswered(() => [
        createStream(runId, name),
        { sql: 'UPDATE wf_streams SET closed = 1 WHERE name = ?', args: [name] },
      ]);
      signal(streamGrew(name));
    },

    async get(_runId, name, startIndex = 0) {
      let next = startIndex;
      if (startIndex < 0) {
        const [head] = await db.read([readHead(name)]);
        next = Math.max(0, parseState(head).count + startIndex);
      }
      const cancelled = new AbortController();
      return new ReadableStream<Uint8Array>(
        {
          // Called when the consumer has taken what it was given, so nothing is read ahead of it.
          async pull(controller) {
            for (
              let delay = MIN_POLL_MS;
              !cancelled.signal.aborted;
              delay = Math.min(delay * POLL_BACKOFF, MAX_POLL_MS)
            ) {
              const { chunks, count, closed } = await readState(name, next, MAX_READ_CHUNKS);
              if (cancelled.signal.aborted) return;
              for (const { index, data } of chunks) {
                // A chunk without bytes counts, but a byte stream has no way to deliver it.
                if (data.byteLength > 0) controller.enqueue(data);
                next = index + 1;
              }
              if (closed && next >= count) return controller.close();
              if (chunks.some(({ data }) => data.byteLength > 0)) return;
              await waitForSignal(streamGrew(name), delay, cancelled.signal);
            }
          },
          cancel() {
            cancelled.abort();
          },
        },
        { highWaterMark: 0 }
      );
    },

    async list(runId) {
      assertSafeEntityId('runId', runId);
      const [result] = await db.read([
        { sql: 'SELECT name FROM wf_streams WHERE run_id = ? ORDER BY name', args: [runId] },
      ]);
      return result.rows.map(({ name }) => textOf(name));
    },

    async getChunks(_runId, name, options) {
      const limit = Math.min(Math.max(1, Math.trunc(options?.limit ?? 100)), MAX_READ_CHUNKS);
      const from = Number(options?.cursor ?? 0) || 0;
      const { chunks, count, closed } = await readState(name, from, limit);
      const next = (chunks.at(-1)?.index ?? from - 1) + 1;
      const hasMore = chunks.length > 0 && next < count;
      return { data: chunks, cursor: hasMore ? String(next) : null, hasMore, done: closed };
    },

    async getInfo(_runId, name) {
      const [head] = await db.read([readHead(name)]);
      const { count, closed } = parseState(head);
      return { tailIndex: count - 1, done: closed };
    },
  };
}
