/**
 * Transactions over HTTP.
 *
 * `events.create` decides from several rows and then writes several others. The database is a network
 * hop away and has one writer, so holding a transaction open while deciding would lock everybody out for
 * the length of a round trip. Instead:
 *
 * 1. The rows a decision needs are read, all in one request, or taken from what this process knows.
 * 2. The decision is made here, in plain synchronous code, against an overlay of those rows.
 * 3. Its writes go out in one request as one write transaction. The first statement is a guard that
 *    checks that every row the decision used is still what it was, and aborts the transaction if not.
 *
 * When the guard refuses, nothing was written, and the decision is made again from fresh rows. So a
 * decision may be made from rows that are out of date (which makes the usual write one round trip) but
 * is never committed from them.
 *
 * Two things follow for the deciding code: it runs more than once, so it must not have side effects of
 * its own, and a refusal (a thrown error) commits nothing, so it is only believed when all the rows it
 * used came from one snapshot of the database.
 */

import {
  databaseError,
  failureKind,
  isOversized,
  RetryWindow,
  type Database,
  type InValue,
  type ResultSet,
  type Statement,
} from '../db/client.js';
import { textOf } from '../db/codec.js';
import { randomId } from '../ids.js';

/** Conditions one guard statement holds. SQLite limits how deep an expression nests. */
const CONDITIONS_PER_GUARD = 100;

/**
 * When a write runs within its transaction. New runs come first, so their events can follow. Changes to
 * a run come last: events take their positions from the run's counter before it moves.
 */
export type Phase = 'create' | 'write' | 'advance';
const PHASES: Phase[] = ['create', 'write', 'advance'];

interface Write {
  phase: Phase;
  statements: Statement[];
}

/** What was read, and the condition that is true for as long as it is current. */
export interface Loaded<T> {
  value: T;
  /** Left out for what never changes. */
  current?: Statement;
}

/** A row, or a set of rows, that decisions depend on. */
export interface Read<T> {
  /** Identifies what is read, so it is read once per transaction. */
  id: string;
  statement: Statement;
  parse(result: ResultSet): Loaded<T>;
}

interface Entry extends Loaded<unknown> {
  /** The request that read it. 0 when it was not read for this transaction: known or assumed. */
  request: number;
}

/** Thrown out of a decision that asks for rows which were not read yet. */
class MissingReads extends Error {
  constructor(readonly reads: Read<unknown>[]) {
    super('The decision needs rows that were not read yet');
  }
}

/** Thrown out of a decision to commit what it wrote so far, and then fail with `refusal`. */
export class RecordedRefusal extends Error {
  constructor(readonly refusal: unknown) {
    super('Commit, then refuse');
  }
}

const EMPTY: ResultSet = { rows: [] };

/** A `Read` of the row with `key` in `table`, guarded by the row's `rev`. */
export function rowRead<T>(
  table: string,
  key: Record<string, InValue>,
  columns: string,
  parse: (row: ResultSet['rows'][number]) => T
): Read<T | null> {
  const where = Object.keys(key)
    .map((column) => `${column} = ?`)
    .join(' AND ');
  const args = Object.values(key);
  return {
    id: `${table}:${JSON.stringify(args)}`,
    statement: { sql: `SELECT rev, ${columns} FROM ${table} WHERE ${where}`, args },
    parse: ({ rows: [row] }) => ({
      value: row ? parse(row) : null,
      current: {
        sql: `(SELECT rev FROM ${table} WHERE ${where}) IS ?`,
        args: [...args, row ? textOf(row.rev) : null],
      },
    }),
  };
}

/** The reads a decision was made from, and what it wrote. One attempt; see {@link transact}. */
export class Transaction {
  readonly #entries: Map<string, Entry>;
  readonly #consulted = new Set<string>();
  #values = new Map<string, unknown>();
  #writes = new Map<string, Write>();
  #conditions: Statement[] = [];

  constructor(
    entries: Map<string, Entry>,
    /** Names this attempt in the rows it writes. */
    readonly writeId: string
  ) {
    this.#entries = entries;
  }

  /** What `read` reads, or what this transaction wrote over it. */
  get<T>(read: Read<T>): T {
    if (this.#values.has(read.id)) return this.#values.get(read.id) as T;
    const entry = this.#entries.get(read.id);
    if (!entry) throw new MissingReads([read]);
    this.#consulted.add(read.id);
    return entry.value as T;
  }

  /** Asks for several rows at once, so they are read in one request. */
  require(...reads: Read<unknown>[]): void {
    const missing = reads.filter((read) => !this.#entries.has(read.id));
    if (missing.length > 0) throw new MissingReads(missing);
  }

  /** What `read` was when this transaction started, if it was read. */
  loaded<T>(read: Read<T>): Loaded<T> | undefined {
    return this.#entries.get(read.id) as (Entry & Loaded<T>) | undefined;
  }

  /** Whether `read` was read from the database for this transaction, as opposed to known or assumed. */
  isFresh(read: Read<unknown>): boolean {
    return (this.#entries.get(read.id)?.request ?? 0) > 0;
  }

  /** Lets later reads see what `read` will read after the commit, where another write brings that about. */
  foresee<T>(read: Read<T>, value: T): void {
    this.#values.set(read.id, value);
  }

  /** Writes over what `read` reads. A later write to the same row replaces this one. */
  put<T>(read: Read<T>, value: T, statements: Statement | Statement[], phase: Phase = 'write'): void {
    this.#values.set(read.id, value);
    this.#writes.set(read.id, { phase, statements: [statements].flat() });
  }

  /** Adds a write that no later read of this transaction needs to see. */
  write(statement: Statement): void {
    this.#writes.set(`write:${this.#writes.size}`, { phase: 'write', statements: [statement] });
  }

  /** Makes the commit depend on a condition besides the rows that were read. */
  expect(condition: Statement): void {
    this.#conditions.push(condition);
  }

  /**
   * Runs a part of the decision that may be refused on its own: everything it wrote is taken back then,
   * and `refused` says what to continue with.
   */
  part<T>(decide: () => T, refused: (error: unknown) => T): T {
    const values = new Map(this.#values);
    const writes = new Map(this.#writes);
    const conditions = [...this.#conditions];
    try {
      return decide();
    } catch (error) {
      if (error instanceof MissingReads) throw error;
      this.#values = values;
      this.#writes = writes;
      this.#conditions = conditions;
      return refused(error);
    }
  }

  get hasWrites(): boolean {
    return this.#writes.size > 0;
  }

  /** The writes in the order they run. */
  get writes(): Statement[] {
    const writes = [...this.#writes.values()];
    return PHASES.flatMap((phase) => writes.filter((write) => write.phase === phase)).flatMap(
      ({ statements }) => statements
    );
  }

  /** Whether every row used came from one request, so that together they were true at one time. */
  get isOneSnapshot(): boolean {
    const requests = new Set([...this.#consulted].map((id) => this.#entries.get(id)?.request ?? 0));
    return !requests.has(0) && requests.size <= 1;
  }

  /** The statements that abort the transaction unless everything the decision used is still true. */
  guard(extra: Statement[]): Statement[] {
    const conditions = [
      ...[...this.#consulted].flatMap((id) => this.#entries.get(id)?.current ?? []),
      ...this.#conditions,
      ...extra,
    ];
    const guards: Statement[] = [];
    for (let start = 0; start < conditions.length; start += CONDITIONS_PER_GUARD) {
      const chunk = conditions.slice(start, start + CONDITIONS_PER_GUARD);
      guards.push({
        // SQLite has no statement that fails on a condition. Parsing text that is not JSON does.
        sql: `SELECT json(CASE WHEN ${chunk.map(({ sql }) => sql).join(' AND ')} THEN '1' ELSE 'conflict' END)`,
        args: chunk.flatMap(({ args }) => args),
      });
    }
    return guards;
  }
}

/** What a decision came to, besides the writes it made on its transaction. */
export interface Decision<T> {
  /**
   * Statements whose rows the result needs. They run after the writes, in the same transaction unless one
   * answer of the database cannot hold their rows.
   */
  answer?: Statement[];
  /** Builds the result once the writes are committed. `rows` are the results of `answer`. */
  result(rows: ResultSet[]): T;
}

export interface TransactOptions<T> {
  /** Makes the decision. Runs again whenever the rows it used turned out not to be current. */
  decide(tx: Transaction): Decision<T>;
  /** Rows this process already knows. The guard checks them, so they may be out of date. */
  known?: { read: Read<unknown>; loaded: Loaded<unknown> }[];
  /** Rows expected not to exist. They are checked by the guard instead of being read first. */
  assumeEmpty?: Read<unknown>[];
  /** Rows to read before the first attempt, together. */
  prefetch?: Read<unknown>[];
  /**
   * How to find this operation's earlier attempts, for one that must not be applied twice: `committed`
   * reads the `write_id` of the attempt that was committed, and `absent` is true when none was. `id` is
   * a `GLOB` pattern for the operation's write ids.
   */
  written(tx: Transaction, id: string): { committed: Statement; absent: Statement } | undefined;
}

/**
 * Runs one operation as described at the top of this file.
 *
 * A write whose answer was lost may have been committed. Before such an operation is sent again it
 * looks for its own write, and the next attempt's guard refuses if the lost one lands after all.
 *
 * A write is rolled back when the database cannot send what it answers, and would be each time. It is then
 * sent without its answer, which is read once the write is committed.
 */
export async function transact<T>(db: Database, options: TransactOptions<T>): Promise<T> {
  const operation = randomId();
  const pattern = `${operation}.*`;
  const retries = new RetryWindow();
  let entries = new Map<string, Entry>();
  // The attempts whose answer was lost, with what each of them decided.
  const unanswered = new Map<string, Decision<T>>();
  let absent: Statement | undefined;
  let findCommitted: Statement | undefined;
  let answersApart = false;
  let requests = 0;

  const load = async (reads: Read<unknown>[]) => {
    const unique = [...new Map(reads.map((read) => [read.id, read])).values()];
    if (unique.length === 0) return;
    const results = await db.read(unique.map(({ statement }) => statement));
    requests += 1;
    unique.forEach((read, index) => entries.set(read.id, { ...read.parse(results[index]), request: requests }));
  };
  // Every row a decision asked for, so that it can be read again in one request.
  const asked = new Map<string, Read<unknown>>();
  const loadAgain = async () => {
    // A new map: the result of an earlier attempt is built from the rows it was decided from.
    entries = new Map();
    await load([...asked.values()]);
  };

  for (const { read, loaded } of options.known ?? []) {
    asked.set(read.id, read);
    entries.set(read.id, { ...loaded, request: 0 });
  }
  for (const read of options.assumeEmpty ?? []) {
    asked.set(read.id, read);
    entries.set(read.id, { ...read.parse(EMPTY), request: 0 });
  }
  const prefetch = (options.prefetch ?? []).filter((read) => !entries.has(read.id));
  for (const read of options.prefetch ?? []) asked.set(read.id, read);
  await load(prefetch);

  const readResult = async (decision: Decision<T>): Promise<T> =>
    decision.result(decision.answer?.length ? await db.readInParts(decision.answer) : []);

  /** The result of an earlier attempt that was committed after all, if there is one. */
  const recover = async (): Promise<{ value: T } | undefined> => {
    if (!findCommitted) return undefined;
    const [found] = await db.read([findCommitted]);
    const decision = unanswered.get(textOf(found?.rows[0]?.write_id ?? ''));
    if (!decision) return undefined;
    return { value: await readResult(decision) };
  };

  for (let attempt = 1; ; attempt += 1) {
    const tx = new Transaction(entries, `${operation}.${attempt}`);
    let decision: Decision<T>;
    // A refusal writes nothing, unless it says so.
    let commits = true;
    try {
      decision = options.decide(tx);
    } catch (error) {
      if (error instanceof MissingReads) {
        for (const read of error.reads) asked.set(read.id, read);
        await load(error.reads);
        attempt -= 1;
        continue;
      }
      commits = error instanceof RecordedRefusal;
      const refusal = error instanceof RecordedRefusal ? error.refusal : error;
      decision = {
        result: () => {
          throw refusal;
        },
      };
    }

    if (!commits || !tx.hasWrites) {
      if (!tx.isOneSnapshot) {
        await loadAgain();
        continue;
      }
      // The rows may show this operation's own write: one that was given up on, and landed after all.
      const committed = await recover();
      if (committed) return committed.value;
      return readResult(decision);
    }

    const written = options.written(tx, pattern);
    const guard = tx.guard(absent ? [absent] : []);
    const writes = tx.writes;
    const answer = answersApart ? [] : (decision.answer ?? []);
    let rows: ResultSet[];
    try {
      rows = await db.write([...guard, ...writes, ...answer]);
    } catch (error) {
      const oversized = answer.length > 0 && isOversized(error);
      if (oversized) answersApart = true;
      const kind = oversized ? 'unknown' : failureKind(error);
      if (kind === 'permanent') throw databaseError(error);
      if (kind === 'unknown') {
        unanswered.set(tx.writeId, decision);
        // The first of them stays: a later one may look only past what the first has written.
        absent ??= written?.absent;
        findCommitted ??= written?.committed;
      }
      if (kind !== 'busy') {
        const committed = await recover();
        if (committed) return committed.value;
      }
      // A guard that refused needs no wait: the rows are read again, which takes long enough.
      if (!oversized && (kind !== 'conflict' || attempt > 2)) await retries.next(error);
      if (kind !== 'busy') await loadAgain();
      continue;
    }
    return answersApart ? readResult(decision) : decision.result(rows.slice(guard.length + writes.length));
  }
}
