// Derived from the Local World of the Workflow SDK (`@workflow/world-local`), Copyright Vercel, Inc.,
// licensed under the Apache License 2.0. Changed to work on this package's store. See NOTICE.

/**
 * Rate limits and locks (`experimental_rateLimit()`, `experimental_lock()`): what the World commits in
 * place of a `rate_*` or `lock_*` event a run asks for. The algorithms are the SDK's own; see
 * `rateLimits` and `locks` on `WorldCapabilities` for the contract.
 */

import { EntityConflictError, LOCK_REFUSAL_CODES, TooEarlyError, WorkflowWorldError } from '@workflow/errors';
import type { LockCallState, LockDecision, LockHandoff, LockKeyState, LockWake, WorkflowRun } from '@workflow/world';
import {
  decideLockAcquire,
  decideLockClose,
  decideLockRelease,
  decideRateLimit,
  decideRateWake,
  lockStateEventData,
  MAX_RATE_WAIT_MS,
  RATE_MAX_LATE_WAKES,
  rateLimitIntervalUs,
  rateLimitToleranceUs,
  validateLockCall,
  validateRateLimitCall,
} from '@workflow/world';
import { without } from '../objects.js';
import type { NewEvent, Store } from './store.js';
import { RecordedRefusal } from './transaction.js';

const badRequest = (message: string) => new WorkflowWorldError(message, { status: 400 });

const isPosition = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** Runs one of the SDK's validators and answers its error as a refused request. */
function validate(check: () => void): void {
  try {
    check();
  } catch (error) {
    throw badRequest((error as Error).message);
  }
}

// ------------------------------------------------------------ rate limits

export interface RateCreatedData {
  key: string;
  limit: number;
  periodMs: number;
  burst?: number;
  expiresAt: Date;
  creatorMessageId?: string;
}

/**
 * Reserves a slot on a rate limit's key and returns the event to commit for it: `rate_acquired` when the
 * slot is now, `rate_created` with `acquireAt` when it is later, or `rate_failed` when it is past
 * `expiresAt` and nothing was reserved.
 *
 * @param lateWakes - How often the World reserved this call again because its run woke too late
 */
export function reserveRate(store: Store, event: NewEvent, eventData: RateCreatedData, lateWakes = 0): NewEvent {
  // The burst as sent, so a 0 or a fraction is refused rather than read as no burst.
  validate(() =>
    validateRateLimitCall({
      key: eventData.key,
      limit: eventData.limit,
      periodMs: eventData.periodMs,
      ...(eventData.burst !== undefined && { burst: eventData.burst }),
    })
  );
  const call = {
    key: eventData.key,
    limit: eventData.limit,
    periodMs: eventData.periodMs,
    ...(eventData.burst !== undefined && eventData.burst > 1 && { burst: eventData.burst }),
  };
  const requested = new Date(eventData.expiresAt);
  if (!Number.isFinite(requested.getTime())) throw badRequest('rate_created requires expiresAt as a date');

  // The World's clock, not the orchestrator's `occurredAt`.
  const nowMs = Date.now();
  const nowUs = nowMs * 1000;
  const expiresAt = new Date(Math.min(requested.getTime(), nowMs + MAX_RATE_WAIT_MS));
  const tatUs = store.getRateTat(call.key);
  const toleranceUs = rateLimitToleranceUs(call);
  const decision = decideRateLimit({
    tatUs,
    intervalUs: rateLimitIntervalUs(call),
    toleranceUs,
    nowUs,
    deadlineUs: expiresAt.getTime() * 1000,
  });
  const request = { ...call, expiresAt, ...(lateWakes > 0 && { lateWakes }) };
  if (decision.status === 'deadline_exceeded') {
    return {
      ...event,
      eventType: 'rate_failed',
      eventData: {
        ...request,
        reason: 'max_wait',
        acquireAt: new Date(Math.ceil(decision.wouldAcquireAtUs / 1000)),
      },
    };
  }

  store.setRateTat(call.key, decision.tatUs);
  if (decision.acquireAtUs <= nowUs) {
    // Not after the event itself, whose time is from before the write reached the World, but never
    // before the first slot the key had free: that would put two calls closer than the limit allows.
    const earliestMs = tatUs === undefined ? Number.NEGATIVE_INFINITY : Math.ceil((tatUs - toleranceUs) / 1000);
    const acquireAtMs = Math.max(
      earliestMs,
      Math.min(Math.floor(decision.acquireAtUs / 1000), new Date(event.createdAt).getTime())
    );
    return {
      ...event,
      eventType: 'rate_acquired',
      eventData: { ...request, acquireAt: new Date(acquireAtMs) },
    };
  }
  return {
    ...event,
    eventData: {
      ...request,
      // Rounded up, so the run never wakes before its slot.
      acquireAt: new Date(Math.ceil(decision.acquireAtUs / 1000)),
      ...(eventData.creatorMessageId !== undefined && { creatorMessageId: eventData.creatorMessageId }),
    },
  };
}

/**
 * Checks a `rate_acquired` against the `rate_created` its `createdSlot` names, and returns what to commit:
 * the acquisition with the time that was reserved, or what reserving again came to if the run woke too late.
 */
export function acquireRate(
  store: Store,
  runId: string,
  event: NewEvent,
  correlationId: string,
  createdSlot: unknown
): NewEvent {
  if (!isPosition(createdSlot)) {
    throw badRequest('rate_acquired requires eventData.createdSlot as a positive integer');
  }
  const created = store.getEventAt(runId, createdSlot);
  if (
    created?.eventType !== 'rate_created' ||
    created.correlationId !== correlationId ||
    created.eventData.acquireAt === undefined
  ) {
    throw new EntityConflictError(`Slot ${createdSlot} does not hold the rate_created of ${correlationId}`);
  }
  // Acquired, failed or reserved again since: anything of the call's after it in the log.
  if (store.hasCorrelationEventAfter(runId, correlationId, createdSlot)) {
    throw new EntityConflictError(`${correlationId} was already acquired`);
  }
  const acquireAt = new Date(created.eventData.acquireAt);
  const nowMs = Date.now();
  if (acquireAt.getTime() > nowMs) {
    throw new TooEarlyError(`Cannot acquire ${correlationId} before ${acquireAt.toISOString()}`, {
      retryAfter: Math.ceil((acquireAt.getTime() - nowMs) / 1000),
    });
  }

  const lateWakes = created.eventData.lateWakes ?? 0;
  const wake = decideRateWake({
    acquireAt,
    nowMs,
    periodMs: created.eventData.periodMs,
    lateWakes,
    expiresAt: new Date(created.eventData.expiresAt),
  });
  if (wake === 'reserve_again') {
    const again = { ...event, eventType: 'rate_created' } as NewEvent;
    return reserveRate(store, again, created.eventData, Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES));
  }
  const call = without(created.eventData, 'creatorMessageId', 'lateWakes');
  if (wake === 'fail') {
    // Late past its largest grace and past its own deadline: it fails as a call that timed out would.
    return {
      ...event,
      eventType: 'rate_failed',
      eventData: { ...call, ...(lateWakes > 0 && { lateWakes }), reason: 'max_wait', acquireAt },
    };
  }
  return { ...event, eventData: { ...call, createdSlot } };
}

// ------------------------------------------------------------------ locks

export interface LockCreatedData {
  key: string;
  concurrency: number;
  leaseTtlMs: number;
  creatorMessageId?: string;
  allowReservedKey?: true;
}

const LOCK_REQUEST_FIELDS = ['key', 'concurrency', 'leaseTtlMs'] as const;

const lockRefusal = (message: string, code: string) => new WorkflowWorldError(message, { status: 422, code });

/** Where to wake a run that is handed a slot. */
const lockWake = (run: WorkflowRun): LockWake => ({
  deploymentId: run.deploymentId,
  workflowName: run.workflowName,
});

/**
 * Makes one decision on a lock's key and writes the key's new state. The slots it handed to waiting calls
 * are added to `handoffs`, so the runtime can wake their runs.
 */
function onLockKey<R>(
  store: Store,
  key: string,
  handoffs: LockHandoff[],
  decide: (state: LockKeyState) => LockDecision<R>
): R {
  const decision = decide(store.getLockState(key));
  store.setLockState(key, decision.state);
  store.closeLockCalls(decision.closed);
  handoffs.push(...decision.handoffs);
  return decision.result;
}

/**
 * Asks a lock's key for a slot and returns the event to commit: `lock_acquired` when it is held now,
 * `lock_created` with `retryAt` when the call waits, or `lock_failed` when the waitlist is full. The call is
 * recorded with its run, so the end of the run gives it back.
 */
export function requestLock(
  store: Store,
  run: WorkflowRun,
  event: NewEvent,
  correlationId: string,
  eventData: LockCreatedData,
  handoffs: LockHandoff[]
): NewEvent {
  const call = { key: eventData.key, concurrency: eventData.concurrency, leaseTtlMs: eventData.leaseTtlMs };
  validate(() => validateLockCall({ ...call, allowReservedKey: eventData.allowReservedKey }));
  // A call that is recorded already must be the call this one repeats.
  const recorded = store.getLockCall(run.runId, correlationId);
  if (recorded) {
    const changed = LOCK_REQUEST_FIELDS.find((field) => recorded[field] !== call[field]);
    if (changed) {
      throw lockRefusal(
        `Lock call "${correlationId}" was created with another ${changed}`,
        LOCK_REFUSAL_CODES.REQUEST_MISMATCH
      );
    }
  } else {
    store.recordLockCall(run.runId, { correlationId, ...call });
  }
  const result = onLockKey(store, call.key, handoffs, (state) =>
    decideLockAcquire(
      state,
      {
        runId: run.runId,
        correlationId,
        concurrency: call.concurrency,
        leaseTtlMs: call.leaseTtlMs,
        wake: lockWake(run),
        ...(recorded?.closed && { closed: recorded.closed }),
      },
      Date.now()
    )
  );
  const committed = lockStateEventData(call, result);
  return {
    ...event,
    eventType: committed.eventType,
    eventData: {
      ...committed.eventData,
      // Kept on a call that waits, so the message that made it arms its backstop.
      ...(committed.eventType === 'lock_created' &&
        eventData.creatorMessageId !== undefined && { creatorMessageId: eventData.creatorMessageId }),
    },
  };
}

/**
 * A `lock_acquired` after a wait: checked against the `lock_created` its `createdSlot` names, then the key
 * is asked again. While the call still waits the key's state is kept and the write refused with
 * `TooEarlyError`, committing no event.
 */
export function acquireLock(
  store: Store,
  run: WorkflowRun,
  event: NewEvent,
  correlationId: string,
  eventData: { createdSlot?: unknown; key?: string; concurrency?: number; leaseTtlMs?: number },
  handoffs: LockHandoff[]
): NewEvent {
  const { runId } = run;
  const { createdSlot } = eventData;
  const recorded = store.getLockCall(runId, correlationId);
  if (!recorded) {
    throw lockRefusal(
      `Lock call "${correlationId}" has no lock_created in run "${runId}"`,
      LOCK_REFUSAL_CODES.CALL_UNKNOWN
    );
  }
  const created = isPosition(createdSlot) ? store.getEventAt(runId, createdSlot) : null;
  if (
    !isPosition(createdSlot) ||
    created?.eventType !== 'lock_created' ||
    created.correlationId !== correlationId ||
    created.eventData.retryAt === undefined
  ) {
    throw lockRefusal(
      `Slot ${String(createdSlot)} does not hold the lock_created of ${correlationId}`,
      LOCK_REFUSAL_CODES.ACQUIRED_WITHOUT_CREATED
    );
  }
  const call = {
    key: created.eventData.key,
    concurrency: created.eventData.concurrency,
    leaseTtlMs: created.eventData.leaseTtlMs,
  };
  const changed = LOCK_REQUEST_FIELDS.find(
    (field) => eventData[field] !== undefined && eventData[field] !== call[field]
  );
  if (changed) {
    throw lockRefusal(
      `Lock call "${correlationId}" was created with another ${changed}`,
      LOCK_REFUSAL_CODES.REQUEST_MISMATCH
    );
  }
  if (store.hasCorrelationEventAfter(runId, correlationId, createdSlot)) {
    throw new EntityConflictError(`${correlationId} was already acquired`, { code: 'lock-already-acquired' });
  }

  const nowMs = Date.now();
  const result: LockCallState = onLockKey(store, recorded.key, handoffs, (state) =>
    decideLockAcquire(
      state,
      {
        runId,
        correlationId,
        concurrency: call.concurrency,
        leaseTtlMs: call.leaseTtlMs,
        wake: lockWake(run),
        ...(recorded.closed && { closed: recorded.closed }),
      },
      nowMs
    )
  );
  if (result.status === 'queued') {
    // Asking can have ended a lease that ran out and handed its slot on, so the key's state is committed.
    throw new RecordedRefusal(
      new TooEarlyError(`Lock call "${correlationId}" is still waiting for a slot on its key`, {
        retryAfter: Math.max(1, Math.ceil((result.retryAtMs - nowMs) / 1000)),
        retryAt: new Date(result.retryAtMs),
        lockHandoffs: [...handoffs],
      })
    );
  }
  const committed = lockStateEventData(call, result);
  return {
    ...event,
    eventType: committed.eventType,
    eventData: { ...committed.eventData, createdSlot },
  };
}

/** A `lock_released`: gives the call's slot back, if it still holds the fencing token it names. */
export function releaseLock(
  store: Store,
  runId: string,
  event: NewEvent,
  correlationId: string,
  fencingToken: unknown,
  handoffs: LockHandoff[]
): NewEvent {
  if (!isPosition(fencingToken)) {
    throw badRequest('lock_released requires eventData.fencingToken as a positive integer');
  }
  const recorded = store.getLockCall(runId, correlationId);
  if (!recorded) {
    throw lockRefusal(
      `Lock call "${correlationId}" has no lock_created in run "${runId}"`,
      LOCK_REFUSAL_CODES.CALL_UNKNOWN
    );
  }
  const result = onLockKey(store, recorded.key, handoffs, (state) =>
    decideLockRelease(
      state,
      { runId, correlationId, ...(recorded.closed && { closed: recorded.closed }) },
      fencingToken,
      Date.now()
    )
  );
  if ('notHeld' in result) {
    throw lockRefusal(
      `Lock call "${correlationId}" does not hold fencing token ${fencingToken}`,
      LOCK_REFUSAL_CODES.NOT_HELD
    );
  }
  return {
    ...event,
    eventData: { fencingToken, released: result.released, leaseExpired: result.leaseExpired },
  };
}

/** Gives back every lock call of a run that ended, and hands the slots this frees to other runs. */
export function reclaimLocks(store: Store, runId: string, handoffs: LockHandoff[]): void {
  const nowMs = Date.now();
  const freed: LockHandoff[] = [];
  for (const call of store.listLockCalls(runId)) {
    // A call that ended has no entry on its key any more, and its slot was given back when it did.
    if (call.closed) continue;
    onLockKey(store, call.key, freed, (state) =>
      decideLockClose(state, { runId, correlationId: call.correlationId }, 'reclaimed', nowMs)
    );
  }
  // A slot handed to another call of this run was closed with it.
  handoffs.push(...freed.filter((handoff) => handoff.runId !== runId));
}
