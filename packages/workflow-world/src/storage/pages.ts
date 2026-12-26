import type { Event, EventsResolveData } from '@workflow/world';
import { eventIdToSlot, slotToEventId, stripEventDataRefs } from '@workflow/world';
import type { ResultSet, Statement } from '../db/client.js';
import { EVENTS_BY_CORRELATION } from '../db/schema.js';
import { EVENT_COLUMNS, parseEvent } from './store.js';

/**
 * The most payload bytes read at once. A page of events that would hold more ends early with `hasMore`.
 * The database refuses answers over 10 MB, and on the wire these bytes are a third larger. The rest is for
 * the run or step that an answer to a write holds as well, with an input and an output of up to 2 MB each.
 */
const MAX_PAGE_BYTES = 3_000_000;

/**
 * Splits what is read in full into groups whose payloads fit in one answer of the database. An item that
 * is larger than that alone gets a group of its own.
 */
export function groupBySize<T>(items: T[], bytesOf: (item: T) => number): T[][] {
  const groups: T[][] = [];
  let bytes = Infinity;
  for (const item of items) {
    const size = bytesOf(item);
    if (bytes + size > MAX_PAGE_BYTES) {
      groups.push([]);
      bytes = 0;
    }
    groups.at(-1)!.push(item);
    bytes += size;
  }
  return groups;
}

const CURSOR_PREFIX = 'key:';

/** The cursor of a page of events that ends with `eventId`. */
export const eventCursor = (eventId: string): string => `${CURSOR_PREFIX}${eventId}`;

/**
 * The position an events cursor stands for. Besides {@link eventCursor}'s own format this takes a bare
 * event id and `<time>|<event id>`, which other Worlds hand out.
 */
export function parseEventCursor(cursor: string | undefined): number | undefined {
  if (!cursor) return undefined;
  const id = cursor.startsWith(CURSOR_PREFIX)
    ? cursor.slice(CURSOR_PREFIX.length)
    : cursor.slice(cursor.indexOf('|') + 1);
  return eventIdToSlot(id) ?? undefined;
}

export interface EventPageOptions {
  runId: string;
  limit: number;
  resolveData: EventsResolveData;
  sortOrder?: 'asc' | 'desc';
  /** Only events past this position, in the order of the page. */
  after?: number;
  /** Only events before what this expression evaluates to. */
  before?: Statement;
  correlationId?: string;
}

/** The payload column, empty where the caller does not want it. */
const payload = (resolveData: EventsResolveData): string => {
  if (resolveData === 'none') return 'NULL';
  // A replay recomputes the arguments of its steps, and in a long run they are most of the log.
  if (resolveData === 'skip-step-inputs') {
    return `CASE WHEN event_type IN ('step_created', 'step_started') THEN NULL ELSE data END`;
  }
  return 'data';
};

/** The two statements that read a page of a run's log, for {@link parseEventPage}. */
export function eventPageStatements(options: EventPageOptions): Statement[] {
  const { runId, limit, resolveData, sortOrder = 'asc', after, before, correlationId } = options;
  const conditions = ['run_id = ?'];
  const args: Statement['args'] = [runId];
  if (correlationId !== undefined) {
    conditions.push('correlation_id = ?');
    args.push(correlationId);
  }
  const events = correlationId === undefined ? 'wf_events' : EVENTS_BY_CORRELATION;
  const entries = { where: conditions.join(' AND '), args: [...args] };
  if (after !== undefined) {
    conditions.push(sortOrder === 'asc' ? 'seq > ?' : 'seq < ?');
    args.push(after);
  }
  if (before !== undefined) {
    conditions.push(`seq < (${before.sql})`);
    args.push(...before.args);
  }
  const where = conditions.join(' AND ');
  const direction = sortOrder === 'asc' ? 'ASC' : 'DESC';
  const data = payload(resolveData);
  const bytes = `length(CAST(doc AS BLOB)) + coalesce(length(${data}), 0)`;
  return [
    {
      // Only a log that is larger than a page is measured, up to where the page is full. Its first event
      // is always returned, or a reader would never get past it.
      sql: `SELECT ${EVENT_COLUMNS}, ${data} AS data FROM ${events}
        WHERE ${where} AND (
          (SELECT log_bytes FROM wf_runs WHERE run_id = ?) <= ${MAX_PAGE_BYTES}
          OR seq IN (
            SELECT seq FROM (
              SELECT seq, bytes, sum(bytes) OVER (ORDER BY seq ${direction}) AS total
              FROM (SELECT seq, ${bytes} AS bytes FROM ${events} WHERE ${where} ORDER BY seq ${direction} LIMIT ?)
            ) WHERE total <= ${MAX_PAGE_BYTES} OR total = bytes
          )
        )
        ORDER BY seq ${direction} LIMIT ?`,
      args: [...args, runId, ...args, limit, limit],
    },
    {
      sql: `SELECT ${sortOrder === 'asc' ? 'max' : 'min'}(seq) AS last FROM ${events} WHERE ${entries.where}`,
      args: entries.args,
    },
  ];
}

export interface EventPage {
  data: Event[];
  cursor: string | null;
  hasMore: boolean;
}

/** The page that {@link eventPageStatements} read. */
export function parseEventPage(results: ResultSet[], resolveData: EventsResolveData): EventPage {
  const [page, end] = results;
  const rows = page.rows;
  const last = rows.at(-1);
  return {
    data: rows.map((row) => stripEventDataRefs(parseEvent(row), resolveData)),
    cursor: last ? eventCursor(slotToEventId(Number(last.seq))) : null,
    hasMore: last !== undefined && Number(last.seq) !== Number(end.rows[0]?.last),
  };
}

const ENTITY_LIMIT_MAX = 1000;

/** How many entities a page holds: what was asked for, but at least one and not without bound. */
export const pageLimit = (requested: number | undefined, fallback: number): number =>
  Math.min(Math.max(1, Math.trunc(requested ?? fallback)), ENTITY_LIMIT_MAX);

/** The cursor of a page of runs or hooks: where in `(createdAt, id)` order it ended. */
export const entityCursor = (createdAt: Date, id: string): string => `${createdAt.toISOString()}|${id}`;

/** The condition a cursor from {@link entityCursor} adds to a query. */
export function afterEntityCursor(
  cursor: string | undefined,
  sortOrder: 'asc' | 'desc',
  idColumn: string
): Statement | undefined {
  if (!cursor) return undefined;
  const [time = '', id] = cursor.split('|');
  const createdAt = new Date(time).getTime();
  if (!Number.isFinite(createdAt)) return undefined;
  const operator = sortOrder === 'asc' ? '>' : '<';
  return id
    ? { sql: `(created_at, ${idColumn}) ${operator} (?, ?)`, args: [createdAt, id] }
    : { sql: `created_at ${operator} ?`, args: [createdAt] };
}
