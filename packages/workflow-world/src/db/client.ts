import { createClient, type LibsqlError } from '@libsql/client/http';
import { ThrottleError, WorkflowWorldError } from '@workflow/errors';
import { migrationFrom, READ_SCHEMA_VERSION, SCHEMA_VERSION } from './schema.js';

// The types below are those of `@libsql/client`, as far as they are used. They are written down here because
// they are part of this package's own declarations, and an app does not need that package.

/** A value as the database returns it. */
export type Value = null | string | number | bigint | ArrayBuffer;
/** A value as a statement takes it. */
export type InValue = Value | boolean | Uint8Array | Date;

/** What one statement returned. */
export interface ResultSet {
  rows: Record<string, Value>[];
}

/** One SQL statement and its arguments. */
export interface Statement {
  sql: string;
  args: InValue[];
}

/** The part of a libSQL client (`createClient` of `@libsql/client`) that is used here. */
export interface DatabaseClient {
  batch(statements: Statement[], mode: 'read' | 'write'): Promise<ResultSet[]>;
  close(): void;
}

/** Where the workflow data is stored. */
export interface DatabaseOptions {
  /** A libSQL client to use instead of connecting to `url`. It is not closed with the World. */
  client?: DatabaseClient;
  /** The database's `https:` or `libsql:` URL. */
  url?: string;
  /** The token for `url`. */
  authToken?: string;
}

/** Set by the platform for the database it creates for workflows. */
export const URL_VARIABLE = 'GIGADRIVE_DATABASE_WORKFLOW_SDK_URL';
export const TOKEN_VARIABLE = 'GIGADRIVE_DATABASE_WORKFLOW_SDK_TOKEN';

/** After this long a request is given up. The platform stops a single statement after the same time. */
const REQUEST_TIMEOUT_MS = 30_000;
/** For how long an operation is sent again while the database does not answer it. */
const RETRY_WINDOW_MS = 20_000;
const RETRY_BASE_DELAY_MS = 25;
const RETRY_MAX_DELAY_MS = 2_000;

/**
 * What a failed request says about the database:
 *
 * - `conflict`: a guard refused the write. Nothing was written.
 * - `busy`: the database or the platform turned the request away. Nothing was run.
 * - `unknown`: there was no usable answer. A write may have been committed.
 * - `permanent`: the same request fails again.
 */
export type FailureKind = 'conflict' | 'busy' | 'unknown' | 'permanent';

/** Codes with which a request is turned away before any statement ran. */
const BUSY_CODES = /^(SQLITE_BUSY|SQLITE_LOCKED|RATE_LIMITED)/;
/** Codes after which the outcome of a write is open. */
const UNKNOWN_CODES = new Set([
  'SHARD_UNAVAILABLE',
  'SHARD_MISROUTED',
  'STATEMENT_TIMEOUT',
  'STREAM_EXPIRED',
  'INTERNAL_ERROR',
  'HRANA_PROTO_ERROR',
  'HRANA_CLOSED_ERROR',
  'TRANSACTION_CLOSED',
]);

/**
 * Whether the libSQL client made this error. Told by its name, because a client that an app passes in comes
 * from the app's own copy of the library, whose classes are not the ones bundled here.
 */
const isLibsqlError = (error: unknown): error is LibsqlError =>
  error instanceof Error && error.name.startsWith('Libsql') && typeof (error as { code?: unknown }).code === 'string';

const statusOf = (error: LibsqlError): number | undefined => {
  const status = (error.cause as { status?: unknown } | undefined)?.status;
  return typeof status === 'number' ? status : undefined;
};

/**
 * Whether the rows a request asked for are more than one answer holds. A write is then rolled back, or its
 * answer is lost.
 */
export const isOversized = (error: unknown): boolean => isLibsqlError(error) && error.code === 'RESPONSE_TOO_LARGE';

/** Sorts a failed database request into a {@link FailureKind}. */
export function failureKind(error: unknown): FailureKind {
  // From opening the database: it is not configured, or everything that helps was tried already.
  if (error instanceof WorkflowWorldError) return 'permanent';
  // Anything but a libSQL error comes from the network: `fetch failed`, a reset, a timeout.
  if (!isLibsqlError(error)) return 'unknown';
  // Every write starts with a guard that parses text that is not JSON when it does not hold.
  if (/malformed JSON/i.test(error.message)) return 'conflict';
  if (BUSY_CODES.test(error.code)) return 'busy';
  if (UNKNOWN_CODES.has(error.code)) return 'unknown';
  if (error.code === 'SERVER_ERROR') {
    const status = statusOf(error);
    if (status === 429) return 'busy';
    return status !== undefined && status >= 400 && status < 500 ? 'permanent' : 'unknown';
  }
  return 'permanent';
}

/**
 * The error the Workflow SDK gets for a database failure. It is one the runtime redelivers the queue
 * message for, because what went wrong is never the workflow's fault and a later attempt can succeed.
 */
export function databaseError(error: unknown): Error {
  if (error instanceof WorkflowWorldError) return error;
  const code = isLibsqlError(error) ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'RATE_LIMITED') {
    return new ThrottleError(`The workflow database is getting too many requests: ${message}`, { retryAfter: 1 });
  }
  if (code === 'SQLITE_TOOBIG') return payloadTooLarge(message, error);
  if (failureKind(error) === 'conflict') {
    return new WorkflowWorldError('Too many writers were changing the same workflow data at once', {
      status: 503,
      code: 'TRANSPORT',
    });
  }
  return new WorkflowWorldError(`The workflow database request failed${code ? ` (${code})` : ''}: ${message}`, {
    status: 503,
    code: 'TRANSPORT',
    cause: error,
  });
}

/** Refuses a value that does not fit in a database row. The runtime does not repeat the write. */
export function payloadTooLarge(message: string, cause?: unknown): WorkflowWorldError {
  return new WorkflowWorldError(message, { status: 413, code: 'payload-too-large', cause });
}

/** The delay before attempt `attempt + 1`: doubling, with half of it random so writers do not meet again. */
export function retryDelayMs(attempt: number): number {
  const ceiling = Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS);
  return ceiling / 2 + Math.random() * (ceiling / 2);
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Bounds how long one operation is repeated. */
export class RetryWindow {
  readonly #deadline = Date.now() + RETRY_WINDOW_MS;
  #attempt = 0;

  /** Waits before the next attempt, or throws `error` as the runtime should see it once time is up. */
  async next(error: unknown): Promise<void> {
    const delay = retryDelayMs(this.#attempt++);
    if (Date.now() + delay > this.#deadline) throw databaseError(error);
    await sleep(delay);
  }
}

const readEnv = (name: string): string | undefined => {
  const value = process.env[name];
  return value === '' ? undefined : value;
};

/**
 * Makes sure that a failed request can be told apart from a failed statement. The client reports the code in
 * the answer, or else the HTTP status, but never both, and reads either only from a body whose type has no
 * charset. So a code nobody knows here is hidden from it when the status says that the server failed.
 */
const withUsableError = async (response: Response): Promise<Response> => {
  const type = response.headers.get('content-type') ?? '';
  if (response.ok || !/^(application\/json|text\/plain)\b/.test(type)) return response;
  const body = await response.text();
  const code = /"code"\s*:\s*"([^"]*)"/.exec(body)?.[1] ?? '';
  const isKnown = BUSY_CODES.test(code) || UNKNOWN_CODES.has(code);
  const isJson = type.startsWith('application/json') && (response.status < 500 || isKnown);
  return new Response(body, {
    status: response.status,
    headers: { 'content-type': isJson ? 'application/json' : 'text/plain' },
  });
};

/**
 * `fetch` that gives up on a request the database never answers. It asks for plain answers, because `fetch`
 * offers Brotli by default and a libSQL server takes seconds to compress a few megabytes with it.
 */
const fetchDatabase = async (request: Request): Promise<Response> => {
  request.headers.set('accept-encoding', 'identity');
  return withUsableError(await fetch(request, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }));
};

function connect(options: DatabaseOptions): DatabaseClient {
  if (options.client) return options.client;
  const url = options.url ?? readEnv(URL_VARIABLE);
  if (url === undefined) {
    throw new WorkflowWorldError(
      `No database for workflows is configured: ${URL_VARIABLE} is not set. On Gigadrive Network it is set for every ` +
        `deployment that contains workflows, so deploy again if this one was built before workflows were added. ` +
        `Elsewhere, set ${URL_VARIABLE} and ${TOKEN_VARIABLE}, or pass a client to createWorld().`,
      { status: 500, code: 'database-not-configured' }
    );
  }
  return createClient({
    url,
    authToken: options.authToken ?? (options.url === undefined ? readEnv(TOKEN_VARIABLE) : undefined),
    fetch: fetchDatabase,
  });
}

/**
 * The database a World stores everything in.
 *
 * Nothing happens before the first read or write: a build creates the World without a database.
 */
export class Database {
  readonly #options: DatabaseOptions;
  #client: DatabaseClient | undefined;
  #ready: Promise<DatabaseClient> | undefined;

  constructor(options: DatabaseOptions) {
    this.#options = options;
  }

  /**
   * Runs statements in one read-only transaction, so all of them see the same state. Sent again while
   * the database does not answer.
   */
  async read(statements: Statement[]): Promise<ResultSet[]> {
    const client = await this.#open();
    const retries = new RetryWindow();
    for (;;) {
      try {
        return await client.batch(statements, 'read');
      } catch (error) {
        if (failureKind(error) === 'permanent') throw databaseError(error);
        await retries.next(error);
      }
    }
  }

  /**
   * Like {@link read}, but when one answer cannot hold all the rows, the statements run in several requests
   * and may see different states.
   */
  async readInParts(statements: Statement[]): Promise<ResultSet[]> {
    try {
      return await this.read(statements);
    } catch (error) {
      if (statements.length < 2 || !isOversized((error as Error).cause)) throw error;
      const half = Math.ceil(statements.length / 2);
      const first = await this.readInParts(statements.slice(0, half));
      return [...first, ...(await this.readInParts(statements.slice(half)))];
    }
  }

  /**
   * Runs statements in one write transaction: all of them, or none. Sent once. The caller decides with
   * {@link failureKind} what a failure means for its write.
   */
  async write(statements: Statement[]): Promise<ResultSet[]> {
    const client = await this.#open();
    return client.batch(statements, 'write');
  }

  /** Closes the connection, unless the caller of `createWorld` passed it in. */
  close(): void {
    if (this.#client && !this.#options.client) this.#client.close();
    this.#client = undefined;
    this.#ready = undefined;
  }

  /** Connects and brings the schema up to date, once. A failure is not kept, so the next call tries again. */
  async #open(): Promise<DatabaseClient> {
    this.#client ??= connect(this.#options);
    const client = this.#client;
    this.#ready ??= migrate(client).then(() => client);
    const ready = this.#ready;
    try {
      return await ready;
    } catch (error) {
      if (this.#ready === ready) this.#ready = undefined;
      throw error;
    }
  }
}

async function readSchema(client: DatabaseClient): Promise<{ version: number; compatible: number }> {
  try {
    const [result] = await client.batch([READ_SCHEMA_VERSION], 'read');
    const row = result?.rows[0];
    return { version: Number(row?.version ?? 0), compatible: Number(row?.compatible_version ?? 0) };
  } catch (error) {
    if (isLibsqlError(error) && /no such table/i.test(error.message)) return { version: 0, compatible: 0 };
    throw error;
  }
}

async function migrate(client: DatabaseClient): Promise<void> {
  const retries = new RetryWindow();
  for (;;) {
    try {
      const { version, compatible } = await readSchema(client);
      // A newer schema is fine as long as the release that brought it says so.
      if (compatible > SCHEMA_VERSION) {
        throw new WorkflowWorldError(
          `The workflow database was written by a newer version of @gigadrive/workflow-world (schema ${version}, ` +
            `this version knows schema ${SCHEMA_VERSION}, and at least ${compatible} is needed). Update @gigadrive/workflow-world.`,
          { status: 500, code: 'schema-too-new' }
        );
      }
      // Creating what is there already changes nothing, so this may be sent twice, and by several processes.
      if (version < SCHEMA_VERSION) await client.batch(migrationFrom(version), 'write');
      return;
    } catch (error) {
      if (error instanceof WorkflowWorldError) throw error;
      if (failureKind(error) === 'permanent') throw databaseError(error);
      await retries.next(error);
    }
  }
}
