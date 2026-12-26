/**
 * `world.events`: the log of a run, and everything that is written to it.
 */

import {
  EntityConflictError,
  InBandSupersededError,
  RunExpiredError,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  AnyEventRequest,
  BatchEventItemResult,
  BatchEventRequest,
  CreateEventBatchParams,
  CreateEventParams,
  Event,
  EventBatchResult,
  EventResult,
  EventsResolveData,
  Storage,
  WorkflowRun,
} from '@workflow/world';
import {
  entityResolveData,
  eventIdToSlot,
  getMaxEventsForRun,
  getMaxEventsPerRun,
  IN_BAND_BATCH_OUTCOME_EVENT_TYPES,
  IN_BAND_SEQ_AT_RUN_CREATION,
  isChildEntityCreationEvent,
  isTerminalRunEventType,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  stripEventDataRefs,
} from '@workflow/world';
import { monotonicFactory } from 'ulid';
import type { Database, ResultSet, Statement } from '../db/client.js';
import { resolvePayloads } from '../db/codec.js';
import { assertSafeEntityId } from '../ids.js';
import { runEnded, signal } from '../signals.js';
import { applyEvent, validateRequest, type EventWriteParams, type Outcome } from './create.js';
import { eventCursor, eventPageStatements, pageLimit, parseEventCursor, parseEventPage } from './pages.js';
import type { RunCache } from './run-cache.js';
import { filterRun, parseRunData, runDataStatement } from './runs.js';
import { filterStep, foldStep, stepEvents } from './steps.js';
import {
  correlationRead,
  disposalRead,
  EVENT_COLUMNS,
  eventRead,
  hookRead,
  lockCallRead,
  lockCallsRead,
  lockRead,
  parseEvent,
  rateRead,
  rejectionRead,
  resumeRead,
  runRead,
  stepRead,
  Store,
  tokenRead,
  waitRead,
} from './store.js';
import { RecordedRefusal, transact, type Read, type Transaction } from './transaction.js';

/** The most events one batch takes. The runtime sends at most 64. */
const MAX_BATCH_EVENTS = 100;

/** The most events the report of what a writer had not seen holds. The writer reloads the log for more. */
const MAX_REPORTED_EVENTS = 1000;

const newRunUlid = monotonicFactory();

const badRequest = (message: string) => new WorkflowWorldError(message, { status: 400 });

// ------------------------------------------------------------ what to read

/** The rows a create reads up front, so that deciding it takes one more round trip at most. */
interface Plan {
  prefetch: Read<unknown>[];
  /** Rows that are normally not there. That is checked with the write instead of before it. */
  assumeEmpty: Read<unknown>[];
}

/** Which rows an event will be decided from, as far as the request tells. Nothing depends on it but speed. */
function planReads(
  runId: string,
  data: AnyEventRequest,
  params: EventWriteParams,
  runSpecVersion: number,
  plan: Plan
): void {
  const { prefetch, assumeEmpty } = plan;
  const correlationId = data.correlationId ?? '';
  const tracksSteps = runSpecVersion < SPEC_VERSION_SINGLE_ORCHESTRATOR;
  switch (data.eventType) {
    case 'run_created':
    case 'run_started': {
      const startHook = data.eventData?.startHook;
      if (startHook) prefetch.push(rejectionRead(runId), tokenRead(startHook.token));
      break;
    }
    case 'run_completed':
    case 'run_failed':
    case 'run_cancelled':
      if (runSpecVersion >= SPEC_VERSION_LOCKS) assumeEmpty.push(lockCallsRead(runId));
      break;
    case 'attr_set':
      if (correlationId) assumeEmpty.push(correlationRead(runId, correlationId));
      break;
    case 'step_created':
    case 'step_started':
    case 'step_completed':
    case 'step_failed':
    case 'step_retrying':
      if (tracksSteps) {
        (isChildEntityCreationEvent(data) ? assumeEmpty : prefetch).push(stepRead(runId, correlationId));
      }
      break;
    case 'wait_created':
      if (tracksSteps) assumeEmpty.push(waitRead(runId, correlationId));
      break;
    case 'wait_completed':
      if (tracksSteps) prefetch.push(waitRead(runId, correlationId));
      break;
    case 'hook_created':
      assumeEmpty.push(
        tokenRead(data.eventData.token),
        disposalRead(correlationId),
        correlationRead(runId, correlationId)
      );
      break;
    case 'hook_received':
      if (params.resumeId) prefetch.push(resumeRead(runId, params.resumeId));
      prefetch.push(disposalRead(correlationId), hookRead(correlationId));
      break;
    case 'hook_disposed':
      prefetch.push(hookRead(correlationId));
      assumeEmpty.push(disposalRead(correlationId));
      break;
    case 'rate_created':
      assumeEmpty.push(correlationRead(runId, correlationId));
      prefetch.push(rateRead(data.eventData.key));
      break;
    case 'rate_acquired':
      prefetch.push(
        correlationRead(runId, correlationId),
        ...(Number.isSafeInteger(data.eventData.createdSlot) ? [eventRead(runId, data.eventData.createdSlot!)] : [])
      );
      break;
    case 'lock_created':
      assumeEmpty.push(correlationRead(runId, correlationId), lockCallRead(runId, correlationId));
      prefetch.push(lockRead(data.eventData.key));
      break;
    case 'lock_acquired': {
      const { createdSlot, key } = data.eventData as { createdSlot?: number; key?: string };
      prefetch.push(
        correlationRead(runId, correlationId),
        lockCallRead(runId, correlationId),
        ...(Number.isSafeInteger(createdSlot) ? [eventRead(runId, createdSlot!)] : []),
        ...(key === undefined ? [] : [lockRead(key)])
      );
      break;
    }
    case 'lock_released':
      prefetch.push(lockCallRead(runId, correlationId));
      break;
  }
}

// ------------------------------------------------------------- the answer

type Rows = ResultSet[];

/** Collects the statements an answer is built from, and hands each part the rows of its own. */
class Answer {
  readonly statements: Statement[] = [];

  ask<T>(statements: Statement[], parse: (results: Rows) => T): (rows: Rows) => T {
    const start = this.statements.length;
    this.statements.push(...statements);
    return (rows) => parse(rows.slice(start, start + statements.length));
  }
}

/** Where the events are that a transaction appended to a run's log. */
const appendedAt = (tx: Transaction, runId: string, known: number): Statement => ({
  sql: 'SELECT min(seq) AS first FROM wf_events WHERE run_id = ? AND seq > ? AND write_id = ?',
  args: [runId, known, tx.writeId],
});

/** The position of one of the events that `own` finds. */
const positionOf = (own: Statement, { place }: { place: number }): Statement => ({
  sql: `SELECT first + ${place} FROM (${own.sql})`,
  args: own.args,
});

/**
 * Asks for what an outcome says about the run or step it changed.
 *
 * @param own - Finds what the transaction appended. An answer that is read later must not tell of a later
 *   state of the step, whose number of attempts the runtime goes by.
 * @param stepData - What to read of the step's payloads
 */
function askForEntities(
  answer: Answer,
  store: Store,
  runId: string,
  stepId: string | undefined,
  outcome: Outcome,
  own: Statement,
  resolveData: EventsResolveData | undefined,
  stepData = entityResolveData(resolveData)
): (rows: Rows) => Partial<EventResult> {
  const { run, hook, wait } = outcome;
  const entityData = entityResolveData(resolveData);
  let runOf: ((rows: Rows) => WorkflowRun) | undefined;
  if (run) {
    // A run that was just created is all here. Of any other, the payloads are in the database.
    runOf =
      entityData === 'none' || store.isNewRun(runId)
        ? () => filterRun(resolvePayloads(run, new Map()), entityData)
        : answer.ask([runDataStatement(runId)], ([data]) => resolvePayloads(run, parseRunData(data)));
  }
  const stepOf =
    outcome.changedStep &&
    answer.ask(
      [stepEvents(runId, stepId!, stepData, outcome.appended && positionOf(own, outcome.appended))],
      ([events]) => {
        const step = foldStep(events.rows.map(parseEvent));
        return step && filterStep(step, stepData);
      }
    );
  return (rows) => {
    const step = stepOf ? stepOf(rows) : undefined;
    return {
      ...(runOf && { run: runOf(rows), maxEvents: getMaxEventsForRun(run) }),
      ...(step && { step }),
      ...(hook && { hook }),
      ...(wait && { wait }),
      ...(outcome.stepCreated && { stepCreated: true as const }),
      ...(outcome.lockHandoffs.length > 0 && { lockHandoffs: outcome.lockHandoffs }),
    };
  };
}

/**
 * Asks for the events between the position a writer had read up to and the one its write landed on, which
 * is how the writer learns what others wrote in the meantime.
 */
function askForSkipped(
  answer: Answer,
  runId: string,
  eventCount: number,
  before: Statement,
  resolveData: EventsResolveData
): (rows: Rows, landedOn: number) => { events: Event[]; cursor: null; hasMore: boolean } | undefined {
  const [page] = eventPageStatements({ runId, after: eventCount, before, limit: MAX_REPORTED_EVENTS, resolveData });
  const eventsOf = answer.ask([page], ([result]) =>
    result.rows.map((row) => stripEventDataRefs(parseEvent(row), resolveData))
  );
  return (rows, landedOn) => {
    if (landedOn <= eventCount + 1) return undefined;
    const events = eventsOf(rows);
    return { events, cursor: null, hasMore: events.length < landedOn - eventCount - 1 };
  };
}

/** The writes of an operation in a run's log, for finding out whether an attempt without an answer landed. */
function writtenEvents(runId: string) {
  return (tx: Transaction, id: string) => {
    const known = tx.loaded(runRead(runId))?.value?.seq ?? 0;
    const where = 'FROM wf_events WHERE run_id = ? AND seq > ? AND write_id GLOB ?';
    const args = [runId, known, id];
    return {
      committed: { sql: `SELECT write_id ${where} LIMIT 1`, args },
      absent: { sql: `NOT EXISTS (SELECT 1 ${where})`, args },
    };
  };
}

// -------------------------------------------------------------- the fence

/** The count of in-band positions an orchestrator's write is made from. Not checked for any other write. */
function expectedInBand(
  runId: string,
  params: Pick<CreateEventParams, 'inBand' | 'expectedSeqInBand'>
): number | undefined {
  if (params.inBand !== true) return undefined;
  const expected = params.expectedSeqInBand;
  if (expected === undefined || !Number.isSafeInteger(expected) || expected < 0) {
    throw badRequest(`An in-band write to run ${runId} must carry a nonnegative integer expectedSeqInBand`);
  }
  return expected;
}

/**
 * The in-band fence: refuses a write of an orchestrator that has not seen all that was written in the
 * run's name, so two overlapping ones never both decide. Checked before anything else about the write.
 */
function assertNotSuperseded(store: Store, runId: string, expected: number): void {
  const row = store.getRun(runId);
  const seqInBand = row?.seqInBand ?? IN_BAND_SEQ_AT_RUN_CREATION;
  if (seqInBand !== expected) {
    throw new InBandSupersededError(
      `In-band write on run ${runId} expected seqInBand ${expected}, but the run is at ${seqInBand}. Another orchestrator wrote in-band events this one has not seen; stop writing and redeliver.`,
      { seqInBand, seq: row?.seq ?? 0 }
    );
  }
  // The counter is no part of the row's `rev`, because every write moves it.
  if (row) store.tx.expect({ sql: '(SELECT seq_in_band FROM wf_runs WHERE run_id = ?) IS ?', args: [runId, expected] });
}

// ---------------------------------------------------------------- batches

const NOT_IN_A_BATCH = new Set([
  'run_created',
  'run_started',
  'run_cancelled',
  'hook_created',
  'hook_disposed',
  'attr_set',
]);

/** Refuses a batch as a whole, for what no World takes in one. */
function validateBatch(runId: string, batch: BatchEventRequest[], params: CreateEventBatchParams): void {
  if (batch.length > MAX_BATCH_EVENTS) {
    throw badRequest(`An event batch may carry at most ${MAX_BATCH_EVENTS} events, not ${batch.length}`);
  }
  for (const { event } of batch) {
    const { eventType } = event;
    if (NOT_IN_A_BATCH.has(eventType) || eventType.startsWith('lock_')) {
      throw badRequest(`${eventType} cannot be written in a batch`);
    }
    if (eventType.startsWith('rate_') && params.inBand !== true) {
      throw badRequest(`${eventType} is written only by the run's orchestrator (in-band)`);
    }
    validateRequest(runId, event);
  }
}

/**
 * Below spec version 9 a batch writes an entity once. The one exception is a step that is created and
 * started together, with its input on the creation.
 */
function assertOneWritePerEntity(batch: BatchEventRequest[]): void {
  const previous = new Map<string, string>();
  for (const { event } of batch) {
    if (event.eventType === 'step_started' && isChildEntityCreationEvent(event)) {
      throw badRequest('In a batch, the input of a step belongs on its step_created');
    }
    if (!event.correlationId || event.eventType === 'hook_received') continue;
    const before = previous.get(event.correlationId);
    if (before !== undefined && !(before === 'step_created' && event.eventType === 'step_started')) {
      throw badRequest(`A batch cannot write ${event.eventType} after ${before} for "${event.correlationId}"`);
    }
    previous.set(event.correlationId, event.eventType);
  }
}

/** What the runtime expects for the item of a batch whose own create would have failed with `error`. */
function itemRefusal(error: unknown): BatchEventItemResult & { error: string } {
  const { name, message, status } = error as Error & { status?: number };
  const known = EntityConflictError.is(error)
    ? 409
    : RunExpiredError.is(error)
      ? 410
      : TooEarlyError.is(error)
        ? 425
        : name === 'HookNotFoundError'
          ? 404
          : (status ?? 400);
  return { status: known, error: known === 410 ? 'gone' : name, message };
}

// -------------------------------------------------------------- the store

export interface EventsOptions {
  db: Database;
  runs: RunCache;
}

/** `world.events`. */
export function createEvents({ db, runs }: EventsOptions): Storage['events'] {
  /** What `transact` starts from: the run if it is known, and the rows the events will need. */
  function start(runId: string, events: AnyEventRequest[], params: EventWriteParams) {
    const read = runRead(runId);
    const known = runs.get(runId);
    const plan: Plan = { prefetch: [], assumeEmpty: [] };
    const isCreation = events[0]?.eventType === 'run_created' && !events[0].eventData.startHook;
    if (!known) (isCreation ? plan.assumeEmpty : plan.prefetch).push(read);
    for (const event of events) {
      const specVersion = known?.value.run.specVersion ?? event.specVersion ?? SPEC_VERSION_SINGLE_ORCHESTRATOR;
      planReads(runId, event, params, specVersion, plan);
    }
    return { ...plan, known: known ? [{ read, loaded: known }] : [], written: writtenEvents(runId) };
  }

  async function create(
    runIdOrNull: string | null,
    data: AnyEventRequest,
    params: CreateEventParams = {}
  ): Promise<EventResult> {
    validateRequest(runIdOrNull, data);
    const isCreation = data.eventType === 'run_created';
    if (!runIdOrNull && !isCreation) throw badRequest('runId is required for non-run_created events');
    const runId = runIdOrNull || `wrun_${newRunUlid()}`;
    // The creation is the run's first in-band position, and nothing can be ahead of it.
    const expected = isCreation ? undefined : expectedInBand(runId, params);
    const resolveData = params.resolveData ?? 'all';

    return transact(db, {
      ...start(runId, [data], params),
      decide: (tx) => {
        const store = new Store(tx);
        if (expected !== undefined) assertNotSuperseded(store, runId, expected);
        const outcome = applyEvent(store, runId, data, params);
        const { appended, recorded } = outcome;
        // One position per create that added to the log, also when it added a step's creation along with it.
        if (expected !== undefined && appended) store.advanceInBand(runId, 1);

        const answer = new Answer();
        const known = store.knownSeq(runId);
        const own = appendedAt(tx, runId, known);
        const firstOf = appended && answer.ask([own], ([result]) => Number(result.rows[0]?.first));
        const entitiesOf = askForEntities(answer, store, runId, data.correlationId, outcome, own, resolveData);

        const wantsDelta = typeof params.sinceCursor === 'string';
        const page =
          wantsDelta || outcome.preload
            ? {
                runId,
                limit: getMaxEventsPerRun(),
                resolveData,
                after: wantsDelta ? parseEventCursor(params.sinceCursor) : undefined,
              }
            : undefined;
        const pageOf = page && answer.ask(eventPageStatements(page), (results) => parseEventPage(results, resolveData));
        const { eventCount = 0 } = params;
        const recordedAt = recorded && eventIdToSlot(recorded.eventId)!;
        const skippedOf =
          !page && eventCount >= 1 && (appended || recorded)
            ? askForSkipped(
                answer,
                runId,
                eventCount,
                recordedAt === undefined ? positionOf(own, appended!) : { sql: 'SELECT ?', args: [recordedAt] },
                resolveData
              )
            : undefined;

        return {
          answer: answer.statements,
          result: (rows) => {
            const slot = recordedAt ?? (firstOf ? firstOf(rows) + appended.place : undefined);
            const event = recorded ?? (slot === undefined ? undefined : appended!.at(slot));
            runs.committed(store, runId);
            if (outcome.run && isTerminalRunEventType(data.eventType)) signal(runEnded(runId));
            const listed = pageOf?.(rows);
            const eventData = entityResolveData(resolveData);
            return {
              ...(event && { event: stripEventDataRefs(event, eventData) }),
              // The event is what a listing returns for it, except when the run's data was just deleted.
              ...(event && eventData === resolveData && !outcome.purged && { eventCursor: eventCursor(event.eventId) }),
              ...entitiesOf(rows),
              ...(expected !== undefined && { allocated: appended ? 1 : 0 }),
              ...(listed
                ? { events: listed.data, cursor: listed.cursor, hasMore: listed.hasMore }
                : slot !== undefined && skippedOf?.(rows, slot)),
            } as EventResult;
          },
        };
      },
    });
  }

  async function createBatch(
    runId: string,
    batch: BatchEventRequest[],
    params: CreateEventBatchParams = {}
  ): Promise<EventBatchResult> {
    assertSafeEntityId('runId', runId);
    validateBatch(runId, batch, params);
    const expected = expectedInBand(runId, params);
    const resolveData = params.resolveData ?? 'all';
    const { inBand } = params;
    const events = batch.map(({ event }) => event as AnyEventRequest);

    return transact(db, {
      ...start(runId, events, {}),
      decide: (tx) => {
        const store = new Store(tx);
        if (expected !== undefined) assertNotSuperseded(store, runId, expected);
        const run = store.getRun(runId)?.run;
        if ((run?.specVersion ?? 0) < SPEC_VERSION_SINGLE_ORCHESTRATOR) assertOneWritePerEntity(batch);

        const answer = new Answer();
        const known = store.knownSeq(runId);
        const own = appendedAt(tx, runId, known);
        const firstOf = answer.ask([own], ([result]) => Number(result.rows[0]?.first));
        const refusedEntities = new Set<string>();
        let outcomeRefused = false;
        let admitted = 0;
        let runHasEnded = false;

        const items = batch.map(({ occurredAt, consumedThrough }, index) => {
          const data = events[index];
          const { eventType, correlationId } = data;
          // What follows a refused outcome was decided from it, and what follows a refused write to the same
          // entity builds on it, so neither may be in the log without it.
          if (outcomeRefused) {
            return () => ({
              status: 409,
              error: 'batch-earlier-position-failed',
              message: 'An earlier outcome in this batch was refused',
            });
          }
          if (correlationId !== undefined && refusedEntities.has(correlationId)) {
            return () => ({
              status: 409,
              error: 'batch-earlier-item-failed',
              message: `An earlier event for "${correlationId}" in this batch was refused`,
            });
          }
          return tx.part<(rows: Rows) => BatchEventItemResult>(
            () => {
              const outcome = applyEvent(store, runId, data, { inBand, occurredAt, consumedThrough });
              admitted += 1;
              if (isTerminalRunEventType(eventType)) runHasEnded = true;
              // Without the steps' payloads: together they may be more than an answer holds, and the caller has
              // those it sent.
              const entitiesOf = askForEntities(answer, store, runId, correlationId, outcome, own, resolveData, 'none');
              return (rows) => {
                const { run, step, wait } = entitiesOf(rows);
                return {
                  status: 200,
                  event: stripEventDataRefs(outcome.appended!.at(firstOf(rows) + outcome.appended!.place), resolveData),
                  ...(run && { run }),
                  ...(step && { step }),
                  ...(wait && { wait }),
                };
              };
            },
            (error) => {
              const refusal = itemRefusal(error instanceof RecordedRefusal ? error.refusal : error);
              if (correlationId !== undefined) refusedEntities.add(correlationId);
              if (inBand && IN_BAND_BATCH_OUTCOME_EVENT_TYPES.has(eventType)) outcomeRefused = true;
              return () => refusal;
            }
          );
        });
        if (expected !== undefined && admitted > 0) store.advanceInBand(runId, admitted);

        const { eventCount = 0 } = params;
        const skippedOf =
          eventCount >= 1 && admitted > 0
            ? askForSkipped(
                answer,
                runId,
                eventCount,
                { sql: `SELECT first FROM (${own.sql})`, args: own.args },
                resolveData
              )
            : undefined;
        return {
          answer: answer.statements,
          result: (rows) => {
            const results = items.map((item) => item(rows));
            const skipped = skippedOf?.(rows, firstOf(rows));
            runs.committed(store, runId);
            if (runHasEnded) signal(runEnded(runId));
            return {
              results,
              ...(skipped && { events: skipped.events, hasMore: skipped.hasMore }),
              allocated: admitted,
            };
          },
        };
      },
    });
  }

  return {
    create: create,
    createBatch,

    async get(runId, eventId, params) {
      assertSafeEntityId('runId', runId);
      assertSafeEntityId('eventId', eventId);
      const slot = eventIdToSlot(eventId);
      const [found] =
        slot === null || slot === undefined
          ? []
          : await db.read([
              {
                sql: `SELECT ${EVENT_COLUMNS}, data FROM wf_events WHERE run_id = ? AND seq = ?`,
                args: [runId, slot],
              },
            ]);
      const row = found?.rows[0];
      if (!row) throw new WorkflowWorldError(`Event ${eventId} in run ${runId} not found`, { status: 404 });
      return stripEventDataRefs(parseEvent(row), params?.resolveData ?? 'all');
    },

    async list({ runId, resolveData = 'all', pagination }) {
      assertSafeEntityId('runId', runId);
      const read = runRead(runId);
      const [run, ...page] = await db.read([
        read.statement,
        ...eventPageStatements({
          runId,
          resolveData,
          limit: Math.max(1, pagination?.limit ?? getMaxEventsPerRun()),
          sortOrder: pagination?.sortOrder,
          after: parseEventCursor(pagination?.cursor),
        }),
      ]);
      const { value: row, current } = read.parse(run);
      if (row) runs.set(runId, { value: row, current });
      return {
        ...parseEventPage(page, resolveData),
        snapshot: { seq: row?.seq ?? 0, seqInBand: row?.seqInBand ?? IN_BAND_SEQ_AT_RUN_CREATION },
        ...(row && { maxEvents: getMaxEventsForRun(row.run) }),
      };
    },

    async listByCorrelationId({ runId, correlationId, resolveData = 'all', pagination }) {
      assertSafeEntityId('runId', runId);
      assertSafeEntityId('correlationId', correlationId);
      const page = await db.read(
        eventPageStatements({
          runId,
          correlationId,
          resolveData,
          limit: pageLimit(pagination?.limit, 20),
          sortOrder: pagination?.sortOrder,
          after: parseEventCursor(pagination?.cursor),
        })
      );
      return parseEventPage(page, resolveData);
    },
  };
}
