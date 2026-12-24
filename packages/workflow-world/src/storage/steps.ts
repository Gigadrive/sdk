import type { ResultSet } from '@libsql/client/http';
import { WorkflowWorldError } from '@workflow/errors';
import type { Event, ResolveData, Step, Storage } from '@workflow/world';
import { isTerminalStepStatus, slotToEventId } from '@workflow/world';
import type { Database, Statement } from '../db/client.js';
import { textOf } from '../db/codec.js';
import { assertSafeEntityId } from '../ids.js';
import { eventCursor, groupBySize, pageLimit, parseEventCursor } from './pages.js';
import { EVENT_COLUMNS, parseEvent } from './store.js';

/** The events of one step, for {@link foldStep}. */
export const stepEvents = (runId: string, stepId: string): Statement => ({
  sql: `SELECT ${EVENT_COLUMNS}, data FROM wf_events
    WHERE run_id = ? AND correlation_id = ? AND event_type GLOB 'step_*' ORDER BY seq`,
  args: [runId, stepId],
});

/**
 * A step as its events leave it. The log is the only place a step's payloads are in, and from spec
 * version 9 on the only place it is in at all: the runtime then allows an event to be there twice, and the
 * first outcome counts.
 */
export function foldStep(events: Event[]): Step | undefined {
  let step: Record<string, unknown> | undefined;
  for (const event of events) {
    const at = event.createdAt;
    if (step && isTerminalStepStatus(step.status as Step['status'])) break;
    const { stepName, input } = ((event as { eventData?: unknown }).eventData ?? {}) as {
      stepName?: string;
      input?: unknown;
    };
    if (!step) {
      if (event.eventType !== 'step_created' && event.eventType !== 'step_started') continue;
      step = {
        runId: event.runId,
        stepId: event.correlationId,
        stepName,
        status: 'pending',
        input,
        attempt: 0,
        createdAt: at,
        specVersion: event.specVersion,
      };
    }
    step.updatedAt = at;
    switch (event.eventType) {
      case 'step_started':
        step.status = 'running';
        step.attempt = (step.attempt as number) + 1;
        step.startedAt ??= at;
        delete step.retryAfter;
        break;
      case 'step_retrying':
        step.status = 'pending';
        step.error = event.eventData?.error;
        step.retryAfter = event.eventData?.retryAfter;
        break;
      case 'step_completed':
        step.status = 'completed';
        step.output = event.eventData?.result;
        step.completedAt = at;
        break;
      case 'step_failed':
        step.status = 'failed';
        step.error = event.eventData?.error;
        step.completedAt = at;
        break;
    }
  }
  return step as Step | undefined;
}

/** A step without its payloads, if the caller did not ask for them. */
export const filterStep = (step: Step, resolveData: ResolveData | undefined): Step =>
  resolveData === 'none' ? { ...step, input: undefined, output: undefined } : step;

const parseEvents = (result: ResultSet | undefined): Event[] => (result?.rows ?? []).map(parseEvent);

/** `world.steps`, answered from the event log. */
export function createSteps(db: Database): Storage['steps'] {
  return {
    get: (async (runId, stepId, params) => {
      assertSafeEntityId('runId', runId);
      assertSafeEntityId('stepId', stepId);
      const [events] = await db.read([stepEvents(runId, stepId)]);
      const step = foldStep(parseEvents(events));
      if (!step) throw new WorkflowWorldError(`Step ${stepId} in run ${runId} not found`, { status: 404 });
      return filterStep(step, params?.resolveData);
    }) as Storage['steps']['get'],

    // In the order the steps were created in, which is the order of the first event of each.
    list: (async (params) => {
      const { runId, resolveData, pagination } = params;
      assertSafeEntityId('runId', runId);
      const limit = pageLimit(pagination?.limit, 20);
      const ascending = pagination?.sortOrder === 'asc';
      const after = parseEventCursor(pagination?.cursor);
      const [created] = await db.read([
        {
          sql: `SELECT correlation_id, min(seq) AS first, sum(length(data)) AS bytes FROM wf_events
            WHERE run_id = ? AND correlation_id IS NOT NULL AND event_type GLOB 'step_*'
            GROUP BY correlation_id
            ${after === undefined ? '' : `HAVING first ${ascending ? '>' : '<'} ?`}
            ORDER BY first ${ascending ? 'ASC' : 'DESC'} LIMIT ?`,
          args: [runId, ...(after === undefined ? [] : [after]), limit + 1],
        },
      ]);
      const page = created.rows.slice(0, limit);
      const last = page.at(-1);
      const data: Step[] = [];
      for (const group of groupBySize(page, ({ bytes }) => Number(bytes ?? 0))) {
        const results = await db.read(group.map((row) => stepEvents(runId, textOf(row.correlation_id))));
        for (const result of results) {
          const step = foldStep(parseEvents(result));
          if (step) data.push(filterStep(step, resolveData));
        }
      }
      return {
        data,
        cursor: last ? eventCursor(slotToEventId(Number(last.first))) : null,
        hasMore: created.rows.length > limit,
      };
    }) as Storage['steps']['list'],
  };
}
