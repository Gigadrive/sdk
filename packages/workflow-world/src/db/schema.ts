import type { Statement } from './client.js';

/**
 * `wf_events` for reading the events of one step, wait, hook or call. Without statistics SQLite takes the
 * primary key for as selective as this index, and reads the whole log of the run.
 */
export const EVENTS_BY_CORRELATION = 'wf_events INDEXED BY wf_events_by_correlation';

/**
 * The schema, as an ordered list of migrations. `wf_meta` records how many
 * have run and the oldest release that still works with the result. Append to
 * the list; never edit a migration that was released.
 *
 * Conventions:
 * - Tables start with `wf_`, so they can share a database with an app's own.
 * - Times are epoch milliseconds, except `wf_rate_limits.tat_us`.
 * - `doc` holds an entity or event as `encode()` wrote it and `data` its payload bytes (see
 *   `codec.ts`). The other columns are what rows are found, ordered and guarded by.
 * - `rev` is the id of the write that last changed the row. A write is guarded by the `rev` of every
 *   row it was decided on (see `storage/transaction.ts`).
 *
 * The console of Gigadrive Network reads these tables to show runs, also those an older release wrote:
 * - `wf_meta (compatible_version)`
 * - `wf_runs (run_id, workflow_name, status, created_at, doc)`, and of `doc`: `deploymentId`, `startedAt`,
 *   `completedAt`, `input`, `output`, `error`, `attributes`
 * - `wf_run_data (run_id, part, data)`
 * - `wf_events (run_id, seq, event_type, correlation_id, doc, data)`, and of `doc`: `createdAt` and
 *   `eventData` with `stepName`, `retryAfter`, `resumeAt`, `result`, `error`
 *
 * Keep them, and the `$date` and `$bytes` markers of `codec.ts`, as they are. A change that a reader of
 * the old layout would misunderstand has to raise {@link COMPATIBLE_VERSION}.
 */
const MIGRATIONS: string[][] = [
  [
    `CREATE TABLE IF NOT EXISTS wf_runs (
      run_id TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      workflow_name TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      -- The highest position in the run's event log.
      seq INTEGER NOT NULL,
      -- The in-band fence: how many positions the run's orchestrator wrote, its creation included.
      seq_in_band INTEGER NOT NULL,
      -- About how many bytes the log holds, so a read knows whether it needs to count.
      log_bytes INTEGER NOT NULL,
      -- 1 once the run's user data was deleted.
      purged INTEGER NOT NULL DEFAULT 0,
      doc TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS wf_runs_by_created ON wf_runs (created_at, run_id)`,
    `CREATE INDEX IF NOT EXISTS wf_runs_by_status ON wf_runs (status, created_at, run_id)`,
    `CREATE INDEX IF NOT EXISTS wf_runs_by_workflow ON wf_runs (workflow_name, created_at, run_id)`,

    // A run's payloads: part 0 is what it was created with, part 1 its outcome. Apart from the run's
    // row, because every event rewrites that row.
    `CREATE TABLE IF NOT EXISTS wf_run_data (
      run_id TEXT NOT NULL,
      part INTEGER NOT NULL,
      data BLOB NOT NULL,
      PRIMARY KEY (run_id, part)
    ) WITHOUT ROWID`,

    `CREATE TABLE IF NOT EXISTS wf_events (
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      correlation_id TEXT,
      -- Names the write that appended the event, so a write whose answer was lost can be found again.
      write_id TEXT NOT NULL,
      doc TEXT NOT NULL,
      data BLOB,
      PRIMARY KEY (run_id, seq)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS wf_events_by_correlation ON wf_events (run_id, correlation_id, seq)
      WHERE correlation_id IS NOT NULL`,

    // Only for runs below spec version 9, whose step and wait events are checked against the step or
    // wait they belong to. The state alone: payloads are read from the log.
    `CREATE TABLE IF NOT EXISTS wf_steps (
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      rev TEXT NOT NULL,
      doc TEXT NOT NULL,
      PRIMARY KEY (run_id, step_id)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS wf_waits (
      run_id TEXT NOT NULL,
      wait_id TEXT NOT NULL,
      rev TEXT NOT NULL,
      doc TEXT NOT NULL,
      PRIMARY KEY (run_id, wait_id)
    ) WITHOUT ROWID`,

    // Live hooks, and hooks kept past their run's end by token retention.
    `CREATE TABLE IF NOT EXISTS wf_hooks (
      hook_id TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      run_id TEXT NOT NULL,
      token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      retention_until INTEGER,
      doc TEXT NOT NULL,
      data BLOB
    )`,
    `CREATE INDEX IF NOT EXISTS wf_hooks_by_run ON wf_hooks (run_id, created_at, hook_id)`,
    `CREATE INDEX IF NOT EXISTS wf_hooks_by_created ON wf_hooks (created_at, hook_id)`,

    // Hooks that were disposed, which is permanent. A forced claim names the hook that took the token.
    `CREATE TABLE IF NOT EXISTS wf_hook_disposals (
      hook_id TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      run_id TEXT NOT NULL,
      claimed_by_run_id TEXT,
      claimed_by_hook_id TEXT
    )`,

    // Which hook owns a token. A token has one owner across all runs.
    `CREATE TABLE IF NOT EXISTS wf_hook_tokens (
      token TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      retention_until INTEGER
    )`,

    // The event each resume of a hook was recorded as, so a resume sent twice is recorded once.
    `CREATE TABLE IF NOT EXISTS wf_hook_resumes (
      run_id TEXT NOT NULL,
      resume_id TEXT NOT NULL,
      rev TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      payload_digest TEXT,
      PRIMARY KEY (run_id, resume_id)
    ) WITHOUT ROWID`,

    // Candidates refused by start({ hook }). The refusal is permanent.
    `CREATE TABLE IF NOT EXISTS wf_start_hook_rejections (
      run_id TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      token TEXT NOT NULL,
      conflicting_run_id TEXT NOT NULL
    )`,

    // experimental_rateLimit(): each key's next free slot, in epoch microseconds.
    `CREATE TABLE IF NOT EXISTS wf_rate_limits (
      key TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      tat_us INTEGER NOT NULL
    )`,

    // experimental_lock(): each key's open calls and counters. A row is never deleted, because its last
    // token keeps the key's fencing tokens increasing.
    `CREATE TABLE IF NOT EXISTS wf_locks (
      key TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      state TEXT NOT NULL
    )`,
    // Every lock call a run made, and how it ended, so the run's end finds the calls to give back.
    `CREATE TABLE IF NOT EXISTS wf_lock_calls (
      run_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      rev TEXT NOT NULL,
      key TEXT NOT NULL,
      concurrency INTEGER NOT NULL,
      lease_ttl_ms INTEGER NOT NULL,
      closed_reason TEXT,
      fencing_token INTEGER,
      closed_at_ms INTEGER,
      PRIMARY KEY (run_id, correlation_id)
    ) WITHOUT ROWID`,

    `CREATE TABLE IF NOT EXISTS wf_streams (
      name TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      chunks INTEGER NOT NULL,
      closed INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS wf_streams_by_run ON wf_streams (run_id, name)`,
    `CREATE TABLE IF NOT EXISTS wf_stream_chunks (
      name TEXT NOT NULL,
      idx INTEGER NOT NULL,
      write_id TEXT NOT NULL,
      data BLOB NOT NULL,
      PRIMARY KEY (name, idx)
    ) WITHOUT ROWID`,
  ],
];

/** The schema version this release reads and writes. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * The oldest schema version whose release still works on a database at {@link SCHEMA_VERSION}.
 *
 * Deployments of one environment share its database: while a release that brings a migration goes live,
 * the one before it finishes its runs, and a rollback starts it again. So a migration should only add what
 * an older release can ignore. Raise this only for one that an older release would do damage on.
 */
export const COMPATIBLE_VERSION = 1;

/** Reads what the database says about its schema. Fails with "no such table" on an empty one. */
export const READ_SCHEMA_VERSION: Statement = {
  sql: `SELECT version, compatible_version FROM wf_meta WHERE id = 1`,
  args: [],
};

/**
 * The statements that bring a database from schema `version` to {@link SCHEMA_VERSION}. They run in one
 * write transaction. Two processes that start on an empty database both send them, and the second
 * changes nothing.
 */
export function migrationFrom(version: number): Statement[] {
  const statements = [
    `CREATE TABLE IF NOT EXISTS wf_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      compatible_version INTEGER NOT NULL
    )`,
    ...MIGRATIONS.slice(version).flat(),
    `INSERT INTO wf_meta (id, version, compatible_version) VALUES (1, ${SCHEMA_VERSION}, ${COMPATIBLE_VERSION})
      ON CONFLICT (id) DO UPDATE SET version = max(version, excluded.version),
        compatible_version = max(compatible_version, excluded.compatible_version)`,
  ];
  return statements.map((sql) => ({ sql, args: [] }));
}
