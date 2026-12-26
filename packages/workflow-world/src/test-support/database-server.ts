import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';

/**
 * A libSQL server small enough to run inside a test: Hrana over HTTP, version 2, as `@libsql/client` speaks it,
 * on top of Node's own SQLite. With it the tests go through the client, the wire format and the transactions
 * that production uses, without a container.
 *
 * It keeps the limits of the platform's databases, so that a statement that would be refused there fails here.
 */

type HranaValue =
  | { type: 'null' }
  | { type: 'integer'; value: string }
  | { type: 'float'; value: number }
  | { type: 'text'; value: string }
  | { type: 'blob'; base64: string };

interface HranaStatement {
  sql?: string;
  sql_id?: number;
  args?: HranaValue[];
}

type Condition =
  | { type: 'ok' | 'error'; step: number }
  | { type: 'not'; cond: Condition }
  | { type: 'and' | 'or'; conds: Condition[] }
  | { type: 'is_autocommit' };

type StreamRequest =
  | { type: 'close' | 'close_sql' }
  | { type: 'store_sql'; sql_id: number; sql: string }
  | { type: 'execute'; stmt: HranaStatement }
  | { type: 'batch'; batch: { steps: { stmt: HranaStatement; condition?: Condition | null }[] } };

interface HranaError {
  message: string;
  code: string;
}

/** What happens to one request instead of a normal answer. */
export type Fault =
  /** The request never reaches the database. */
  | 'lost-request'
  /** The database runs it, and the answer never arrives. */
  | 'lost-answer'
  /** The database turns the request away without running it. */
  | { status: number; code: string };

export interface DatabaseServer {
  url: string;
  /** Requests answered so far. */
  requests: number;
  /** The headers of the last request. */
  headers: IncomingHttpHeaders;
  /** Decides what goes wrong. Called for each request that carries statements. */
  fault: ((request: { index: number; writes: boolean }) => Fault | undefined) | undefined;
  /** Runs SQL directly, past the server. */
  query(sql: string, ...args: SQLInputValue[]): Record<string, SQLOutputValue>[];
  close(): Promise<void>;
}

const MAX_VALUE_BYTES = 2_000_000;
const MAX_RESPONSE_BYTES = 10_000_000;

class SqlError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
  }
}

const toSqlite = (value: HranaValue): SQLInputValue => {
  switch (value.type) {
    case 'null':
      return null;
    case 'integer':
      return BigInt(value.value);
    case 'float':
      return value.value;
    case 'text':
      if (Buffer.byteLength(value.value) > MAX_VALUE_BYTES)
        throw new SqlError('string or blob too big', 'SQLITE_TOOBIG');
      return value.value;
    case 'blob': {
      const bytes = Buffer.from(value.base64, 'base64');
      if (bytes.length > MAX_VALUE_BYTES) throw new SqlError('string or blob too big', 'SQLITE_TOOBIG');
      return bytes;
    }
  }
};

const fromSqlite = (value: SQLOutputValue): HranaValue => {
  if (value === null) return { type: 'null' };
  if (typeof value === 'bigint') return { type: 'integer', value: String(value) };
  if (typeof value === 'number') return { type: 'float', value };
  if (typeof value === 'string') return { type: 'text', value };
  return { type: 'blob', base64: Buffer.from(value).toString('base64').replace(/=+$/, '') };
};

const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
};

/** Starts a database server on a free port. `file` keeps the data; without it, it is gone with the server. */
export async function startDatabaseServer(file = ':memory:'): Promise<DatabaseServer> {
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;');

  const execute = (stmt: HranaStatement, stored: Map<number, string>) => {
    const sql = stmt.sql ?? stored.get(stmt.sql_id ?? -1) ?? '';
    try {
      const prepared = db.prepare(sql);
      prepared.setReadBigInts(true);
      const args = (stmt.args ?? []).map(toSqlite);
      const cols = prepared.columns().map(({ name }) => ({ name }));
      if (cols.length === 0) {
        const { changes } = prepared.run(...args);
        return { cols, rows: [], affected_row_count: Number(changes), last_insert_rowid: null };
      }
      prepared.setReturnArrays(true);
      const rows = prepared.all(...args) as unknown as SQLOutputValue[][];
      return { cols, rows: rows.map((row) => row.map(fromSqlite)), affected_row_count: 0, last_insert_rowid: null };
    } catch (error) {
      if (error instanceof SqlError) throw error;
      const { message } = error as Error;
      throw new SqlError(message, /constraint failed/.test(message) ? 'SQLITE_CONSTRAINT' : 'SQLITE_ERROR');
    }
  };

  const runBatch = (steps: { stmt: HranaStatement; condition?: Condition | null }[], stored: Map<number, string>) => {
    const results: (ReturnType<typeof execute> | null)[] = [];
    const errors: (HranaError | null)[] = [];
    let bytes = 0;
    const holds = (condition: Condition): boolean => {
      switch (condition.type) {
        case 'ok':
          return results[condition.step] != null;
        case 'error':
          return errors[condition.step] != null;
        case 'not':
          return !holds(condition.cond);
        case 'and':
          return condition.conds.every(holds);
        case 'or':
          return condition.conds.some(holds);
        case 'is_autocommit':
          return !db.isTransaction;
      }
    };
    for (const { stmt, condition } of steps) {
      let result: ReturnType<typeof execute> | null = null;
      let failure: HranaError | null = null;
      if (!condition || holds(condition)) {
        try {
          const rows = execute(stmt, stored);
          // Like on the platform, the statement whose rows do not fit any more fails, and so the transaction.
          bytes += Buffer.byteLength(JSON.stringify(rows));
          if (bytes > MAX_RESPONSE_BYTES) throw new SqlError('The response is too large', 'RESPONSE_TOO_LARGE');
          result = rows;
        } catch (error) {
          failure = { message: (error as SqlError).message, code: (error as SqlError).code };
        }
      }
      results.push(result);
      errors.push(failure);
    }
    // A stream that is closed inside a transaction rolls it back.
    if (db.isTransaction) db.exec('ROLLBACK');
    return { step_results: results, step_errors: errors };
  };

  /** Runs one pipeline from start to end, so requests never interleave: the database has one writer. */
  const runPipeline = (requests: StreamRequest[]) => {
    const stored = new Map<number, string>();
    return requests.map((request) => {
      try {
        switch (request.type) {
          case 'close':
          case 'close_sql':
            return { type: 'ok', response: { type: request.type } };
          case 'store_sql':
            stored.set(request.sql_id, request.sql);
            return { type: 'ok', response: { type: 'store_sql' } };
          case 'execute':
            return { type: 'ok', response: { type: 'execute', result: execute(request.stmt, stored) } };
          case 'batch':
            return { type: 'ok', response: { type: 'batch', result: runBatch(request.batch.steps, stored) } };
        }
      } catch (error) {
        return { type: 'error', error: { message: (error as SqlError).message, code: (error as SqlError).code } };
      }
    });
  };

  const state = { index: 0 };
  const server: DatabaseServer = {
    url: '',
    requests: 0,
    headers: {},
    fault: undefined,
    query: (sql, ...args) => db.prepare(sql).all(...args),
    close: () =>
      new Promise((resolve) => {
        http.close(() => {
          if (db.isOpen) db.close();
          resolve();
        });
        http.closeAllConnections();
      }),
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'GET' && request.url === '/v2') return answer(200, {});
    if (request.method !== 'POST' || request.url !== '/v2/pipeline') return answer(404, { message: 'Not found' });

    const { requests } = JSON.parse(await readBody(request)) as { requests: StreamRequest[] };
    server.requests++;
    server.headers = request.headers;
    const writes = requests.some(
      (entry) =>
        entry.type === 'batch' && entry.batch.steps.some(({ stmt }) => /^BEGIN IMMEDIATE/i.test(stmt.sql ?? ''))
    );
    const fault = server.fault?.({ index: state.index++, writes });
    if (fault === 'lost-request') return request.socket.destroy();
    if (typeof fault === 'object') return answer(fault.status, { message: `Injected ${fault.code}`, code: fault.code });
    const body = JSON.stringify({ baton: null, base_url: null, results: runPipeline(requests) });
    if (fault === 'lost-answer') return request.socket.destroy();
    if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) {
      return answer(400, { message: 'Response is too large', code: 'RESPONSE_TOO_LARGE' });
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(body);
  };

  const http = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ message: String(error) }));
    });
  });
  // A test that ends while a connection is kept alive must not wait for it.
  http.unref();
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  server.url = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
  return server;
}
