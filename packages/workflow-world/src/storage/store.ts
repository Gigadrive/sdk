// Parts of this file are derived from the Local World of the Workflow SDK (`@workflow/world-local`),
// Copyright Vercel, Inc., licensed under the Apache License 2.0. Changed to work on rows that are read
// and written over HTTP in guarded transactions. See NOTICE.

/**
 * The rows `events.create` decides from, and how each of them is written: the vocabulary the rules in
 * `create.ts`, `hooks.ts` and `limits.ts` are written in.
 */

import type {
  Event,
  Hook,
  LockClosedCall,
  LockClosedReason,
  LockKeyState,
  Step,
  Wait,
  WorkflowRun,
} from '@workflow/world';
import {
  emptyLockKeyState,
  getEventDataRefFields,
  isTerminalWorkflowRunStatus,
  readRunRetention,
  slotToEventId,
} from '@workflow/world';
import { payloadTooLarge, type InValue, type ResultSet, type Statement } from '../db/client.js';
import { decode, encode, textOf, type Encoded, type StoredData } from '../db/codec.js';
import { EVENTS_BY_CORRELATION } from '../db/schema.js';
import { without } from '../objects.js';
import { rowRead, type Loaded, type Read, type Transaction } from './transaction.js';

type Row = ResultSet['rows'][number];

/**
 * The most bytes one row holds. The database refuses rows over 2 MB, and the difference is for the
 * other columns.
 */
export const MAX_ROW_BYTES = 1_950_000;

/** The payloads a run ends with. Everything else on a run is there from its creation. */
const RUN_OUTCOME_FIELDS = new Set(['output', 'error']);
export const RUN_CREATION_PART = 0;
export const RUN_OUTCOME_PART = 1;

const NO_DATA: StoredData = new Map();

/** A run without its payloads, and the counters of its log. */
export interface RunRow {
  run: WorkflowRun;
  /** The highest position in the run's log. */
  seq: number;
  /** How many of the log's positions the run's orchestrator wrote. */
  seqInBand: number;
}

/** A run as a transaction is about to leave it. */
interface PendingRun extends RunRow {
  created: boolean;
  changed: boolean;
  appended: number;
  appendedBytes: number;
  advanced: number;
}

export interface TokenOwner {
  hookId: string;
  runId: string;
  retentionUntil: number | null;
}

export interface HookDisposal {
  forceClaimedBy?: { runId: string; hookId: string };
}

export interface HookResume {
  hookId: string;
  payloadDigest: string | null;
  event: Event;
}

/** A run's lock call: its key, what it asked for, and how it ended once it did. */
export interface LockCall {
  correlationId: string;
  key: string;
  concurrency: number;
  leaseTtlMs: number;
  closed?: LockClosedCall;
}

const text = (value: unknown): string | null => (value === null || value === undefined ? null : textOf(value));
const integer = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** The payload column of a row as {@link decode} takes it. */
export const storedData = (data: unknown, part = 0): StoredData =>
  data === null || data === undefined ? NO_DATA : new Map([[part, data as ArrayBuffer]]);

const byteLength = (doc: string, data: Uint8Array | undefined): number =>
  Buffer.byteLength(doc) + (data?.byteLength ?? 0);

/** Refuses a row the database would not take, with an error that says which value is too large. */
function assertFits(what: string, bytes: number): void {
  if (bytes <= MAX_ROW_BYTES) return;
  throw payloadTooLarge(
    `${what} is ${(bytes / 1_000_000).toFixed(1)} MB, and the workflow database stores at most ` +
      `${(MAX_ROW_BYTES / 1_000_000).toFixed(2)} MB per value. Keep large data in file storage and pass a reference to it.`
  );
}

// ------------------------------------------------------------------ reads

export const RUN_COLUMNS = 'seq, seq_in_band, doc';

/** A run's row without the payloads, which decode to references. */
export const parseRunRow = (row: Row): RunRow => ({
  run: decode<WorkflowRun>(textOf(row.doc), NO_DATA, 'ref'),
  seq: Number(row.seq),
  seqInBand: Number(row.seq_in_band),
});

const runIsAt = (runId: string, rev: string): Statement => ({
  sql: '(SELECT rev FROM wf_runs WHERE run_id = ?) IS ?',
  args: [runId, rev],
});

export const runRead = (runId: string): Read<RunRow | null> =>
  rowRead('wf_runs', { run_id: runId }, RUN_COLUMNS, parseRunRow);

/** The state of a step on a run below spec version 9. Its payloads stay in the log. */
export const stepRead = (runId: string, stepId: string): Read<Step | null> =>
  rowRead('wf_steps', { run_id: runId, step_id: stepId }, 'doc', (row) => decode<Step>(textOf(row.doc), NO_DATA));

export const waitRead = (runId: string, waitId: string): Read<Wait | null> =>
  rowRead('wf_waits', { run_id: runId, wait_id: waitId }, 'doc', (row) => decode<Wait>(textOf(row.doc), NO_DATA));

export const parseHook = (row: Row): Hook => decode<Hook>(textOf(row.doc), storedData(row.data));

/** What decisions depend on of a hook. The rest can be too large to read along with every event. */
export const hookRead = (hookId: string): Read<Pick<Hook, 'runId' | 'token'> | null> =>
  rowRead('wf_hooks', { hook_id: hookId }, 'run_id, token', (row) => ({
    runId: textOf(row.run_id),
    token: textOf(row.token),
  }));

export const disposalRead = (hookId: string): Read<HookDisposal | null> =>
  rowRead('wf_hook_disposals', { hook_id: hookId }, 'claimed_by_run_id, claimed_by_hook_id', (row) =>
    row.claimed_by_run_id === null
      ? {}
      : { forceClaimedBy: { runId: textOf(row.claimed_by_run_id), hookId: textOf(row.claimed_by_hook_id) } }
  );

export const tokenRead = (token: string): Read<TokenOwner | null> =>
  rowRead('wf_hook_tokens', { token }, 'hook_id, run_id, retention_until', (row) => ({
    hookId: textOf(row.hook_id),
    runId: textOf(row.run_id),
    retentionUntil: integer(row.retention_until),
  }));

/** The event a resume was recorded as. Never changes once it is there. */
export const resumeRead = (runId: string, resumeId: string): Read<HookResume | null> => ({
  id: `wf_hook_resumes:${JSON.stringify([runId, resumeId])}`,
  statement: {
    sql: `SELECT r.hook_id, r.payload_digest, e.run_id, e.seq, e.event_type, e.correlation_id, e.doc, e.data
      FROM wf_hook_resumes r JOIN wf_events e ON e.run_id = r.run_id AND e.seq = r.seq
      WHERE r.run_id = ? AND r.resume_id = ?`,
    args: [runId, resumeId],
  },
  parse: ({ rows: [row] }) => ({
    value: row
      ? { hookId: textOf(row.hook_id), payloadDigest: text(row.payload_digest), event: parseEvent(row) }
      : null,
    ...(row === undefined && {
      current: {
        sql: 'NOT EXISTS (SELECT 1 FROM wf_hook_resumes WHERE run_id = ? AND resume_id = ?)',
        args: [runId, resumeId],
      },
    }),
  }),
});

export const rejectionRead = (runId: string): Read<{ token: string; conflictingRunId: string } | null> =>
  rowRead('wf_start_hook_rejections', { run_id: runId }, 'token, conflicting_run_id', (row) => ({
    token: textOf(row.token),
    conflictingRunId: textOf(row.conflicting_run_id),
  }));

export const rateRead = (key: string): Read<number | null> =>
  rowRead('wf_rate_limits', { key }, 'tat_us', (row) => Number(row.tat_us));

export const lockRead = (key: string): Read<LockKeyState | null> =>
  rowRead('wf_locks', { key }, 'state', (row) => decode<LockKeyState>(textOf(row.state), NO_DATA));

const LOCK_CALL_COLUMNS =
  'run_id, correlation_id, key, concurrency, lease_ttl_ms, closed_reason, fencing_token, closed_at_ms';

const parseLockCall = (row: Row): LockCall => {
  const fencingToken = integer(row.fencing_token);
  return {
    correlationId: textOf(row.correlation_id),
    key: textOf(row.key),
    concurrency: Number(row.concurrency),
    leaseTtlMs: Number(row.lease_ttl_ms),
    ...(row.closed_reason !== null && {
      closed: {
        runId: textOf(row.run_id),
        correlationId: textOf(row.correlation_id),
        reason: textOf(row.closed_reason) as LockClosedReason,
        ...(fencingToken !== null && { fencingToken }),
        closedAtMs: Number(row.closed_at_ms ?? 0),
      },
    }),
  };
};

export const lockCallRead = (runId: string, correlationId: string): Read<LockCall | null> =>
  rowRead('wf_lock_calls', { run_id: runId, correlation_id: correlationId }, LOCK_CALL_COLUMNS, parseLockCall);

/** Every lock call a run made. */
export const lockCallsRead = (runId: string): Read<LockCall[]> => {
  const revs =
    '(SELECT group_concat(rev) FROM (SELECT rev FROM wf_lock_calls WHERE run_id = ? ORDER BY correlation_id))';
  return {
    id: `wf_lock_calls:${JSON.stringify([runId])}`,
    statement: {
      sql: `SELECT rev, ${LOCK_CALL_COLUMNS} FROM wf_lock_calls WHERE run_id = ? ORDER BY correlation_id`,
      args: [runId],
    },
    parse: ({ rows }) => ({
      value: rows.map(parseLockCall),
      current: {
        sql: `${revs} IS ?`,
        args: [runId, rows.length ? rows.map(({ rev }) => textOf(rev)).join(',') : null],
      },
    }),
  };
};

/** The event at a position. Events never change, so what was read stays true. */
export const eventRead = (runId: string, seq: number): Read<Event | null> => ({
  id: `wf_events:${JSON.stringify([runId, seq])}`,
  statement: {
    sql: `SELECT ${EVENT_COLUMNS}, data FROM wf_events WHERE run_id = ? AND seq = ?`,
    args: [runId, seq],
  },
  parse: ({ rows: [row] }) => ({ value: row ? parseEvent(row) : null }),
});

/** The types and positions of the events recorded for one step, wait, hook or call. */
export const correlationRead = (runId: string, correlationId: string): Read<{ seq: number; eventType: string }[]> => ({
  id: `wf_events:${JSON.stringify([runId, 'correlation', correlationId])}`,
  statement: {
    sql: `SELECT seq, event_type FROM ${EVENTS_BY_CORRELATION} WHERE run_id = ? AND correlation_id = ? ORDER BY seq`,
    args: [runId, correlationId],
  },
  parse: ({ rows }) => ({
    value: rows.map((row) => ({ seq: Number(row.seq), eventType: textOf(row.event_type) })),
    current: {
      sql: `(SELECT max(seq) FROM ${EVENTS_BY_CORRELATION} WHERE run_id = ? AND correlation_id = ?) IS ?`,
      args: [runId, correlationId, rows.length ? Number(rows.at(-1)!.seq) : null],
    },
  }),
});

// ----------------------------------------------------------------- events

/** What {@link parseEvent} needs, without the payloads. */
export const EVENT_COLUMNS = 'run_id, seq, event_type, correlation_id, doc';

/** An event as a row of the log. What the columns say is not repeated in the document. */
export function parseEvent(row: Row): Event {
  const correlationId = text(row.correlation_id);
  return {
    ...decode<object>(textOf(row.doc), storedData(row.data)),
    runId: textOf(row.run_id),
    eventId: slotToEventId(Number(row.seq)),
    eventType: textOf(row.event_type),
    ...(correlationId !== null && { correlationId }),
  } as Event;
}

/** An event before the log gave it a position. */
export type NewEvent = Omit<Event, 'eventId'>;

/** An event a transaction appends. */
export interface AppendedEvent {
  /** Its place among the events the transaction appends to the same log. */
  place: number;
  /** The event as a read of the log returns it, once its position is known. */
  at(seq: number): Event;
}

/** Drops an event's payloads, and what else in it is user data. */
export function withoutPayloads(event: NewEvent): NewEvent {
  const { eventData } = event as { eventData?: Record<string, unknown> };
  if (!eventData) return event;
  const kept = { ...eventData };
  for (const field of getEventDataRefFields(event.eventType)) delete kept[field];
  return { ...event, eventData: kept };
}

/** Whether a run's user data is gone, so that nothing may be added to it. */
export function isPurged(run: WorkflowRun): boolean {
  if (!isTerminalWorkflowRunStatus(run.status)) return false;
  if (readRunRetention(run.attributes).mode === 'none') return true;
  return run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now();
}

/** Every type of event that carries payloads. */
const PAYLOAD_EVENT_TYPES = [
  'run_created',
  'run_started',
  'run_completed',
  'run_failed',
  'step_created',
  'step_started',
  'step_completed',
  'step_failed',
  'step_retrying',
  'hook_created',
  'hook_received',
];

/** The statements that delete a finished run's user data. The run and the shape of its log stay. */
export function purgeStatements(runId: string): Statement[] {
  const cases = PAYLOAD_EVENT_TYPES.map((type) => {
    const paths = getEventDataRefFields(type).map((field) => `'$.eventData.${field}'`);
    if (type.startsWith('run_')) {
      paths.push(`'$.eventData.dynamicWorkflowCode'`, `'$.eventData.startHook.metadata'`);
    }
    return `WHEN '${type}' THEN json_remove(doc, ${paths.join(', ')})`;
  });
  return [
    `DELETE FROM wf_run_data WHERE run_id = ?`,
    `UPDATE wf_events SET data = NULL, doc = CASE event_type ${cases.join(' ')} ELSE doc END
      WHERE run_id = ? AND event_type IN (${PAYLOAD_EVENT_TYPES.map((type) => `'${type}'`).join(', ')})`,
    // A hook kept for its token's retention keeps the token, not its payload.
    `UPDATE wf_hooks SET data = NULL, doc = json_remove(doc, '$.metadata') WHERE run_id = ?`,
    `DELETE FROM wf_stream_chunks WHERE name IN (SELECT name FROM wf_streams WHERE run_id = ?)`,
    // Reads as empty and done, not as a stream that is still being written.
    `UPDATE wf_streams SET chunks = 0, closed = 1 WHERE run_id = ?`,
  ].map((sql) => ({ sql, args: [runId] }));
}

// ------------------------------------------------------------------- runs

/** Which part of a run's data a payload belongs to. */
export const runPart = (property: string): number =>
  RUN_OUTCOME_FIELDS.has(property) ? RUN_OUTCOME_PART : RUN_CREATION_PART;

const putRunData = (runId: string, { data }: Encoded): Statement[] =>
  [...data].map(([part, bytes]) => ({
    sql: `INSERT INTO wf_run_data (run_id, part, data) VALUES (?, ?, ?)
      ON CONFLICT (run_id, part) DO UPDATE SET data = excluded.data`,
    args: [runId, part, bytes],
  }));

/** The rows of a transaction by what they mean. */
export class Store {
  readonly tx: Transaction;

  constructor(tx: Transaction) {
    this.tx = tx;
  }

  // ---------------------------------------------------------------- runs

  getRun(runId: string): RunRow | null {
    return this.tx.get(runRead(runId));
  }

  /** What the run is once this transaction is committed, and whether it changed more than the counters. */
  runAfterCommit(runId: string): { row: Loaded<RunRow>; isNews: boolean } | undefined {
    if (!this.getRun(runId)) return undefined;
    const { run, seq, seqInBand, created, changed, appended, advanced } = this.#pending(runId);
    const isNews = created || changed;
    return {
      isNews,
      row: {
        value: {
          // Without payloads: those of a cached run would stay in memory for as long as it does.
          run: isNews ? decode<WorkflowRun>(encode(run, runPart).doc, NO_DATA, 'ref') : run,
          seq: seq + appended,
          seqInBand: seqInBand + advanced,
        },
        current: isNews ? runIsAt(runId, this.tx.writeId) : this.tx.loaded(runRead(runId))?.current,
      },
    };
  }

  /** The position the run's log was at when it was read, or 0 for a run this transaction creates. */
  knownSeq(runId: string): number {
    return this.getRun(runId)?.seq ?? 0;
  }

  /** Whether this transaction creates the run. */
  isNewRun(runId: string): boolean {
    return this.#pending(runId).created;
  }

  /** How many events this transaction appends to the run's log. */
  appendedTo(runId: string): number {
    return this.#pending(runId).appended;
  }

  insertRun(run: WorkflowRun): void {
    const encoded = encode(run, runPart);
    assertFits(
      'What the run was started with',
      Math.max(0, ...[...encoded.data.values()].map((data) => data.byteLength))
    );
    assertFits('The run', Buffer.byteLength(encoded.doc));
    this.#putRun({
      run,
      seq: 0,
      // The creation is the run's first in-band position.
      seqInBand: 1,
      created: true,
      changed: false,
      appended: 0,
      appendedBytes: 0,
      advanced: 0,
    });
  }

  updateRun(run: WorkflowRun): void {
    this.#putRun({ ...this.#pending(run.runId), run, changed: true });
  }

  /** Counts `positions` of the log as written by the run's orchestrator. */
  advanceInBand(runId: string, positions: number): void {
    const pending = this.#pending(runId);
    this.#putRun({ ...pending, advanced: pending.advanced + positions });
  }

  #pending(runId: string): PendingRun {
    const row = this.getRun(runId);
    if (!row) throw new Error(`Run ${runId} is not in this transaction`);
    return { created: false, changed: false, appended: 0, appendedBytes: 0, advanced: 0, ...row };
  }

  /** Writes a run's row once, however often a transaction changes it. */
  #putRun(pending: PendingRun): void {
    const { run, created, changed, appended, appendedBytes, advanced } = pending;
    const { runId } = run;
    const encoded = created || changed ? encode(run, runPart) : undefined;
    const read = runRead(runId);
    if (created) {
      const insert: Statement = {
        sql: `INSERT INTO wf_runs (run_id, rev, workflow_name, status, created_at, seq, seq_in_band, log_bytes, purged, doc)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        args: [
          runId,
          this.tx.writeId,
          run.workflowName,
          run.status,
          run.createdAt.getTime(),
          appended,
          pending.seqInBand + advanced,
          appendedBytes,
          encoded!.doc,
        ],
      };
      this.tx.put(read, pending, [insert, ...putRunData(runId, encoded!)], 'create');
      return;
    }
    const assignments = ['seq = seq + ?', 'seq_in_band = seq_in_band + ?', 'log_bytes = log_bytes + ?'];
    const args: InValue[] = [appended, advanced, appendedBytes];
    const data: Statement[] = [];
    if (encoded) {
      assignments.push('rev = ?', 'status = ?', 'purged = ?', 'doc = ?');
      args.push(this.tx.writeId, run.status, isPurged(run) ? 1 : 0, encoded.doc);
      for (const bytes of encoded.data.values()) assertFits('The outcome of the run', bytes.byteLength);
      data.push(...putRunData(runId, encoded));
    }
    const update = { sql: `UPDATE wf_runs SET ${assignments.join(', ')} WHERE run_id = ?`, args: [...args, runId] };
    this.tx.put(read, pending, [...data, update], 'advance');
  }

  // -------------------------------------------------------------- events

  /**
   * Appends an event to its run's log. Its position is assigned when the transaction commits, one past
   * the last, so other writers of the log never make it fail.
   */
  appendEvent(event: NewEvent): AppendedEvent {
    const { runId, eventType, correlationId, ...rest } = event as NewEvent & { correlationId?: string };
    const { doc, data } = encode(rest);
    const payload = data.get(0);
    const bytes = byteLength(doc, payload);
    assertFits(`The ${eventType} event`, bytes);
    const pending = this.#pending(runId);
    const place = pending.appended;
    const values: InValue[] = [eventType, correlationId ?? null, this.tx.writeId, doc, payload ?? null];
    const columns = 'run_id, seq, event_type, correlation_id, write_id, doc, data';
    this.tx.write(
      pending.created
        ? {
            sql: `INSERT INTO wf_events (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            args: [runId, place + 1, ...values],
          }
        : {
            sql: `INSERT INTO wf_events (${columns})
              SELECT run_id, seq + ?, ?, ?, ?, ?, ? FROM wf_runs WHERE run_id = ?`,
            args: [place + 1, ...values, runId],
          }
    );
    this.#putRun({ ...pending, appended: place + 1, appendedBytes: pending.appendedBytes + bytes });
    if (correlationId !== undefined) {
      // Only where it was asked for. Its position is not known yet, but it is after all the others.
      const read = correlationRead(runId, correlationId);
      if (this.tx.loaded(read)) this.tx.foresee(read, [...this.tx.get(read), { seq: Infinity, eventType }]);
    }
    return {
      place,
      at: (seq) =>
        ({
          ...decode<object>(doc, payload ? new Map([[0, payload]]) : NO_DATA),
          runId,
          eventId: slotToEventId(seq),
          eventType,
          ...(correlationId !== undefined && { correlationId }),
        }) as Event,
    };
  }

  getEventAt(runId: string, seq: number): Event | null {
    return this.tx.get(eventRead(runId, seq));
  }

  hasCorrelationEventAfter(runId: string, correlationId: string, seq: number): boolean {
    return this.tx.get(correlationRead(runId, correlationId)).some((event) => event.seq > seq);
  }

  hasCorrelationEvent(runId: string, correlationId: string, eventType: string): boolean {
    return this.tx.get(correlationRead(runId, correlationId)).some((event) => event.eventType === eventType);
  }

  // ----------------------------------------- steps and waits, below spec 9

  getStep(runId: string, stepId: string): Step | null {
    return this.tx.get(stepRead(runId, stepId));
  }

  /** Keeps a step's state. Its payloads are in the events that brought them. */
  putStep(step: Step): void {
    const state = without(step, 'input', 'output', 'error') as Step;
    this.tx.put(stepRead(step.runId, step.stepId), state, {
      sql: `INSERT INTO wf_steps (run_id, step_id, rev, doc) VALUES (?, ?, ?, ?)
        ON CONFLICT (run_id, step_id) DO UPDATE SET rev = excluded.rev, doc = excluded.doc`,
      args: [step.runId, step.stepId, this.tx.writeId, encode(state).doc],
    });
  }

  getWait(runId: string, waitId: string): Wait | null {
    return this.tx.get(waitRead(runId, waitId));
  }

  putWait(waitId: string, wait: Wait): void {
    this.tx.put(waitRead(wait.runId, waitId), wait, {
      sql: `INSERT INTO wf_waits (run_id, wait_id, rev, doc) VALUES (?, ?, ?, ?)
        ON CONFLICT (run_id, wait_id) DO UPDATE SET rev = excluded.rev, doc = excluded.doc`,
      args: [wait.runId, waitId, this.tx.writeId, encode(wait).doc],
    });
  }

  // --------------------------------------------------------------- hooks

  getHook(hookId: string): Pick<Hook, 'runId' | 'token'> | null {
    return this.tx.get(hookRead(hookId));
  }

  putHook(hook: Hook): void {
    const { doc, data } = encode(hook);
    assertFits('The metadata of the hook', byteLength(doc, data.get(0)));
    this.tx.put(hookRead(hook.hookId), hook, {
      sql: `INSERT INTO wf_hooks (hook_id, rev, run_id, token, created_at, retention_until, doc, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (hook_id) DO UPDATE SET rev = excluded.rev, run_id = excluded.run_id, token = excluded.token,
          created_at = excluded.created_at, retention_until = excluded.retention_until, doc = excluded.doc,
          data = excluded.data`,
      args: [
        hook.hookId,
        this.tx.writeId,
        hook.runId,
        hook.token,
        hook.createdAt.getTime(),
        hook.tokenRetentionUntil?.getTime() ?? null,
        doc,
        data.get(0) ?? null,
      ],
    });
  }

  deleteHook(hookId: string): void {
    this.tx.put(hookRead(hookId), null, { sql: 'DELETE FROM wf_hooks WHERE hook_id = ?', args: [hookId] });
  }

  getDisposal(hookId: string): HookDisposal | null {
    return this.tx.get(disposalRead(hookId));
  }

  putDisposal(hookId: string, runId: string, forceClaimedBy?: { runId: string; hookId: string }): void {
    this.tx.put(disposalRead(hookId), forceClaimedBy ? { forceClaimedBy } : {}, {
      sql: `INSERT INTO wf_hook_disposals (hook_id, rev, run_id, claimed_by_run_id, claimed_by_hook_id)
        VALUES (?, ?, ?, ?, ?)`,
      args: [hookId, this.tx.writeId, runId, forceClaimedBy?.runId ?? null, forceClaimedBy?.hookId ?? null],
    });
  }

  getTokenOwner(token: string): TokenOwner | null {
    return this.tx.get(tokenRead(token));
  }

  setTokenOwner(token: string, owner: TokenOwner): void {
    this.tx.put(tokenRead(token), owner, {
      sql: `INSERT INTO wf_hook_tokens (token, rev, hook_id, run_id, retention_until) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (token) DO UPDATE SET rev = excluded.rev, hook_id = excluded.hook_id,
          run_id = excluded.run_id, retention_until = excluded.retention_until`,
      args: [token, this.tx.writeId, owner.hookId, owner.runId, owner.retentionUntil],
    });
  }

  /** Releases a token, if `hookId` still holds it. */
  releaseToken(token: string, hookId: string): void {
    this.tx.put(tokenRead(token), null, {
      sql: 'DELETE FROM wf_hook_tokens WHERE token = ? AND hook_id = ?',
      args: [token, hookId],
    });
  }

  /**
   * Lets go of an ended run's hooks and waits. A hook whose token is still retained stays: readable,
   * refusing deliveries, holding its token. Done by condition rather than row by row, so a hook that was
   * created in the meantime goes too.
   */
  releaseRunResources(runId: string): void {
    const now = Date.now();
    const released = 'run_id = ? AND (retention_until IS NULL OR retention_until <= ?)';
    this.tx.write({
      sql: `DELETE FROM wf_hook_tokens WHERE ${released} AND token IN (SELECT token FROM wf_hooks WHERE ${released})`,
      args: [runId, now, runId, now],
    });
    this.tx.write({ sql: `DELETE FROM wf_hooks WHERE ${released}`, args: [runId, now] });
    this.tx.write({ sql: 'DELETE FROM wf_waits WHERE run_id = ?', args: [runId] });
  }

  getResume(runId: string, resumeId: string): HookResume | null {
    return this.tx.get(resumeRead(runId, resumeId));
  }

  /** Records that the event about to be appended is what the resume came to. */
  putResume(runId: string, resumeId: string, hookId: string, payloadDigest: string | undefined): void {
    this.tx.write({
      sql: `INSERT INTO wf_hook_resumes (run_id, resume_id, rev, hook_id, seq, payload_digest)
        SELECT run_id, ?, ?, ?, seq + ?, ? FROM wf_runs WHERE run_id = ?`,
      args: [resumeId, this.tx.writeId, hookId, this.#pending(runId).appended + 1, payloadDigest ?? null, runId],
    });
  }

  getRejection(runId: string): { token: string; conflictingRunId: string } | null {
    return this.tx.get(rejectionRead(runId));
  }

  putRejection(runId: string, token: string, conflictingRunId: string): void {
    this.tx.put(
      rejectionRead(runId),
      { token, conflictingRunId },
      {
        sql: `INSERT INTO wf_start_hook_rejections (run_id, rev, token, conflicting_run_id) VALUES (?, ?, ?, ?)`,
        args: [runId, this.tx.writeId, token, conflictingRunId],
      }
    );
  }

  // --------------------------------------------------- rate limits, locks

  /** A rate limit key's next free slot in epoch microseconds, if it was ever used. */
  getRateTat(key: string): number | undefined {
    return this.tx.get(rateRead(key)) ?? undefined;
  }

  setRateTat(key: string, tatUs: number): void {
    this.tx.put(rateRead(key), tatUs, {
      sql: `INSERT INTO wf_rate_limits (key, rev, tat_us) VALUES (?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET rev = excluded.rev, tat_us = excluded.tat_us`,
      args: [key, this.tx.writeId, tatUs],
    });
  }

  getLockState(key: string): LockKeyState {
    return this.tx.get(lockRead(key)) ?? emptyLockKeyState();
  }

  setLockState(key: string, state: LockKeyState): void {
    const { doc } = encode(state);
    assertFits(`The queue of the lock "${key}"`, Buffer.byteLength(doc));
    this.tx.put(lockRead(key), state, {
      sql: `INSERT INTO wf_locks (key, rev, state) VALUES (?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET rev = excluded.rev, state = excluded.state`,
      args: [key, this.tx.writeId, doc],
    });
  }

  getLockCall(runId: string, correlationId: string): LockCall | null {
    return this.tx.get(lockCallRead(runId, correlationId));
  }

  recordLockCall(runId: string, call: LockCall): void {
    this.tx.put(lockCallRead(runId, call.correlationId), call, {
      sql: `INSERT INTO wf_lock_calls (run_id, correlation_id, rev, key, concurrency, lease_ttl_ms)
        VALUES (?, ?, ?, ?, ?, ?)`,
      args: [runId, call.correlationId, this.tx.writeId, call.key, call.concurrency, call.leaseTtlMs],
    });
  }

  listLockCalls(runId: string): LockCall[] {
    return this.tx.get(lockCallsRead(runId));
  }

  /** Keeps how lock calls ended, each with its run. */
  closeLockCalls(closed: readonly LockClosedCall[]): void {
    for (const call of closed) {
      this.tx.write({
        sql: `UPDATE wf_lock_calls SET rev = ?, closed_reason = ?, fencing_token = ?, closed_at_ms = ?
          WHERE run_id = ? AND correlation_id = ?`,
        args: [
          this.tx.writeId,
          call.reason,
          call.fencingToken ?? null,
          call.closedAtMs,
          call.runId,
          call.correlationId,
        ],
      });
    }
  }
}

export type { Loaded };
