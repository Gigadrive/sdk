// Derived from the Local World of the Workflow SDK (`@workflow/world-local`), Copyright Vercel, Inc.,
// licensed under the Apache License 2.0. Changed to work on this package's store. See NOTICE.

/**
 * What one event does: which writes are refused and with which error, and which rows follow from an event
 * that is accepted. The rules are the contract the Workflow runtime is written against.
 */

import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  START_HOOK_ADMISSION_REJECTED,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  AnyEventRequest,
  CreateEventParams,
  Event,
  Hook,
  LockHandoff,
  RunCreatedEventRequest,
  Step,
  Wait,
  WorkflowRun,
} from '@workflow/world';
import {
  applyAttributeChanges,
  assertRateLimitKeyAllowed,
  isChildEntityCreationEvent,
  isLockEventType,
  isRateEventType,
  isStartHookId,
  isStepEventType,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  purgesUserDataOnFinish,
  requiresNewerWorld,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_MAX_SUPPORTED,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  validateAttributeChanges,
  validateUlidTimestamp,
} from '@workflow/world';
import { assertSafeEntityId } from '../ids.js';
import { without } from '../objects.js';
import {
  admitStartHook,
  createHook,
  createStartHook,
  refuseDisposedHook,
  startHookRejected,
  withStartHookId,
} from './hooks.js';
import { acquireLock, acquireRate, reclaimLocks, releaseLock, requestLock, reserveRate } from './limits.js';
import { isPurged, purgeStatements, withoutPayloads, type AppendedEvent, type NewEvent, type Store } from './store.js';

/**
 * How long a hook's token can stay reserved after its run ended. The limit of the other Worlds, so an app
 * runs the same on all of them.
 */
const HOOK_RETENTION_LIMIT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

type RunCreationData = RunCreatedEventRequest['eventData'];

/** The parameters of a create that change what is written. */
export type EventWriteParams = Pick<
  CreateEventParams,
  'inBand' | 'occurredAt' | 'consumedThrough' | 'resumeId' | 'resumePayloadDigest' | 'skipPreload'
>;

/** What one event came to. */
export interface Outcome {
  /** The event, when it was added to the log. */
  appended?: AppendedEvent;
  /** The event an earlier, identical request was recorded as. Nothing was added to the log. */
  recorded?: Event;
  /** The run as the event left it, for events about the run. Its payloads may be references. */
  run?: WorkflowRun;
  /** Whether the event changed a step this World keeps, which is so below spec version 9. */
  changedStep?: boolean;
  /** Whether the event created the step it started. */
  stepCreated?: boolean;
  hook?: Hook;
  wait?: Wait;
  /** Waiting lock calls of other runs that were handed a slot. */
  lockHandoffs: LockHandoff[];
  /** Whether the run's log is wanted with the answer. */
  preload?: boolean;
  /** Whether the event ended a run that keeps no data. */
  purged?: boolean;
}

const badRequest = (message: string, code?: string) => new WorkflowWorldError(message, { status: 400, code });

const isRetainedTooLong = (until: Date | undefined): boolean =>
  until !== undefined && new Date(until).getTime() > Date.now() + HOOK_RETENTION_LIMIT_DAYS * DAY_MS;

const RETENTION_TOO_LONG = `Hook minimum retention cannot exceed ${HOOK_RETENTION_LIMIT_DAYS} days.`;

/** Refuses what is wrong with a request whatever the database holds. */
export function validateRequest(runId: string | null, data: AnyEventRequest): void {
  if (runId) assertSafeEntityId('runId', runId);
  if ('correlationId' in data && typeof data.correlationId === 'string') {
    assertSafeEntityId('correlationId', data.correlationId);
  }
  if (data.eventType === 'hook_created') {
    if (isRetainedTooLong(data.eventData.tokenRetentionUntil)) throw badRequest(RETENTION_TOO_LONG);
    // That id belongs to the hook the run was admitted with, for which no `hook_created` is written.
    if (runId && isStartHookId(runId, data.correlationId)) {
      throw badRequest(
        `Hook id "${data.correlationId}" is the start Hook of workflow run "${runId}" and is created by its admission`
      );
    }
  }
  if (data.eventType === 'run_created' || data.eventType === 'run_started') {
    const startHook = data.eventData?.startHook;
    if (isRetainedTooLong(startHook?.tokenRetentionUntil)) throw startHookRejected(RETENTION_TOO_LONG, 'invalid');
  }
  if (data.eventType === 'run_created' && runId) {
    const invalid = validateUlidTimestamp(runId, 'wrun_');
    if (invalid && data.eventData.startHook) {
      throw new WorkflowWorldError(invalid, { status: 400, code: START_HOOK_ADMISSION_REJECTED, reason: 'expired' });
    }
    if (invalid) throw new WorkflowWorldError(invalid);
  }
}

const isSingleOrchestrator = (run: WorkflowRun): boolean => (run.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR;

/** The run a creation request describes. */
function newRun(runId: string, data: RunCreationData, specVersion: number, now: Date): WorkflowRun {
  validateAttributeChanges(
    Object.entries(data.attributes ?? {}).map(([key, value]) => ({ key, value })),
    { allowReservedAttributes: data.allowReservedAttributes === true }
  );
  return {
    runId,
    deploymentId: data.deploymentId,
    status: 'pending',
    workflowName: data.workflowName,
    specVersion,
    executionContext: data.executionContext,
    input: data.input,
    attributes: data.attributes ?? {},
    encryptionPublicKey: data.encryptionPublicKey,
    dynamicWorkflowCode: data.dynamicWorkflowCode,
    ...(data.startHook && { startHook: withStartHookId(data.startHook, runId) }),
    createdAt: now,
    updatedAt: now,
  };
}

/** Creates a run, the hook it is started with, and its `run_created`. */
function createRun(store: Store, run: WorkflowRun, data: RunCreationData): AppendedEvent {
  store.insertRun(run);
  createStartHook(store, run);
  // The code of a dynamic run is kept on the run, which is what a replay reads, and not twice.
  const eventData = without(data, 'dynamicWorkflowCode', 'dynamicWorkflowCodeRef');
  return store.appendEvent({
    eventType: 'run_created',
    runId: run.runId,
    createdAt: run.createdAt,
    specVersion: run.specVersion,
    eventData: { ...eventData, ...(run.startHook && { startHook: run.startHook }) },
  });
}

/** Refuses what a run that ended does not take any more. What was running may still finish. */
function refuseOnEndedRun(run: WorkflowRun, data: AnyEventRequest): void {
  const state = `run in terminal state "${run.status}"`;
  if (data.eventType === 'run_started') {
    throw new RunExpiredError(`Workflow run "${run.runId}" is already in terminal state "${run.status}"`);
  }
  if (isTerminalRunEventType(data.eventType)) {
    throw new EntityConflictError(`Cannot transition run from terminal state "${run.status}"`);
  }
  if (isChildEntityCreationEvent(data)) {
    throw new EntityConflictError(`Cannot create new entities on ${state}`);
  }
  if (data.eventType === 'attr_set') {
    throw new EntityConflictError(`Cannot set attributes on ${state}`);
  }
  // Nobody would use the slot, and it would be taken from the other runs that share the key.
  if (data.eventType === 'rate_acquired') {
    throw new EntityConflictError(`Cannot acquire a rate limit slot on ${state}`);
  }
  if (data.eventType === 'lock_acquired') {
    throw new EntityConflictError(`Cannot acquire a lock on ${state}`);
  }
  if (data.eventType === 'step_started' || data.eventType === 'step_retrying') {
    throw new RunExpiredError(
      `Cannot ${data.eventType === 'step_started' ? 'start' : 'modify non-running'} step on ${state}`
    );
  }
}

/** Rate limit and lock events exist from a spec version on, and only a run's orchestrator writes them. */
function assertLimitEvent(run: WorkflowRun, eventType: string, inBand: boolean): void {
  if (eventType === 'rate_failed' || eventType === 'lock_failed') {
    throw badRequest(`${eventType} is written only by the World`);
  }
  const since = eventType.startsWith('rate_') ? SPEC_VERSION_RATE_LIMITS : SPEC_VERSION_LOCKS;
  if ((run.specVersion ?? 0) < since) {
    throw badRequest(`${eventType} can only be written to a run stamped at spec version ${since} or later`);
  }
  if (!inBand) throw badRequest(`${eventType} is written only by the run's orchestrator (in-band)`);
}

/**
 * Applies a step event to the step it is about. Only for runs below spec version 9: from there on the
 * runtime keeps the lifecycle of steps itself, and their events are plain appends.
 *
 * @returns Whether the event created the step
 */
function applyStepEvent(
  store: Store,
  run: WorkflowRun,
  data: AnyEventRequest,
  now: Date,
  specVersion: number
): boolean {
  const { runId } = run;
  const { eventType } = data;
  const stepId = data.correlationId!;
  const step = store.getStep(runId, stepId);
  const pending = (stepName: string) =>
    ({ runId, stepId, stepName, status: 'pending', attempt: 0, createdAt: now, updatedAt: now, specVersion }) as Step;

  if (eventType === 'step_created') {
    if (step) throw new EntityConflictError(`Step "${stepId}" already created`);
    store.putStep(pending(data.eventData.stepName));
    return false;
  }

  const started = (from: Step): Step => ({
    ...from,
    status: 'running',
    startedAt: from.startedAt ?? now,
    attempt: from.attempt + 1,
    retryAfter: undefined,
    updatedAt: now,
  });
  if (isChildEntityCreationEvent(data)) {
    // Starting a step that does not exist yet is the claim to run it. If it exists, somebody else does.
    if (step) throw new EntityConflictError(`Step "${stepId}" already created`);
    const { stepName, input } = data.eventData as { stepName: string; input: unknown };
    store.putStep(started(pending(stepName)));
    // The replay of such a run expects a `step_created` for every step.
    store.appendEvent({
      eventType: 'step_created',
      runId,
      createdAt: now,
      specVersion,
      correlationId: stepId,
      eventData: { stepName, input },
    });
    return true;
  }

  if (!step) throw new WorkflowWorldError(`Step "${stepId}" not found`);
  if (isTerminalStepStatus(step.status)) {
    throw new EntityConflictError(`Cannot modify step in terminal state "${step.status}"`);
  }
  // What was running when the run ended may still finish, but nothing starts any more, so a start that is
  // delivered again does not count as another attempt.
  if (isTerminalWorkflowRunStatus(run.status) && (step.status !== 'running' || eventType === 'step_started')) {
    throw new RunExpiredError(
      `Cannot ${eventType === 'step_started' ? 'start' : 'modify non-running'} step on run in terminal state "${run.status}"`
    );
  }
  switch (eventType) {
    case 'step_started': {
      const waitMs = step.retryAfter ? new Date(step.retryAfter).getTime() - Date.now() : 0;
      if (waitMs > 0) {
        throw new TooEarlyError(`Cannot start step "${stepId}": retryAfter timestamp has not been reached yet`, {
          retryAfter: Math.ceil(waitMs / 1000),
        });
      }
      store.putStep(started(step));
      break;
    }
    case 'step_completed':
    case 'step_failed':
      store.putStep({
        ...step,
        status: eventType === 'step_completed' ? 'completed' : 'failed',
        completedAt: now,
        updatedAt: now,
      });
      break;
    case 'step_retrying':
      store.putStep({ ...step, status: 'pending', retryAfter: data.eventData.retryAfter, updatedAt: now });
      break;
  }
  return false;
}

/** Applies a wait event to the wait it is about. As with steps, only below spec version 9. */
function applyWaitEvent(store: Store, run: WorkflowRun, data: AnyEventRequest, now: Date, specVersion: number): Wait {
  const { runId } = run;
  const waitId = data.correlationId!;
  const existing = store.getWait(runId, waitId);
  let wait: Wait;
  if (data.eventType === 'wait_created') {
    if (existing) throw new EntityConflictError(`Wait "${waitId}" already exists`);
    wait = {
      waitId: `${runId}-${waitId}`,
      runId,
      status: 'waiting',
      resumeAt: data.eventData.resumeAt,
      createdAt: now,
      updatedAt: now,
      specVersion,
    };
  } else {
    if (!existing) throw new WorkflowWorldError(`Wait "${waitId}" not found`);
    if (existing.status === 'completed') throw new EntityConflictError(`Wait "${waitId}" already completed`);
    wait = { ...existing, status: 'completed', completedAt: now, updatedAt: now };
  }
  store.putWait(waitId, wait);
  return wait;
}

/** A finished run whose data was deleted at `deletedAt`. */
export function withoutRunPayloads(run: WorkflowRun, deletedAt: Date): WorkflowRun {
  return {
    ...run,
    input: undefined,
    output: undefined,
    error: undefined,
    dynamicWorkflowCode: undefined,
    ...(run.startHook?.metadata !== undefined && { startHook: { ...run.startHook, metadata: undefined } }),
    expiredAt: deletedAt,
  };
}

/**
 * Decides one event and writes what follows from it.
 *
 * @throws The error the event is refused with. Nothing the event wrote may be kept then.
 */
export function applyEvent(store: Store, runId: string, data: AnyEventRequest, params: EventWriteParams): Outcome {
  const inBand = params.inBand === true;
  // The workflow's clock moves to this time, and a replay must see the same one.
  const now = inBand && params.occurredAt ? new Date(params.occurredAt) : new Date();
  const specVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
  const lockHandoffs: LockHandoff[] = [];

  if (data.eventType === 'run_created') {
    const run = newRun(runId, data.eventData, specVersion, now);
    let appended: AppendedEvent | undefined;
    if (data.eventData.startHook) {
      const admitted = admitStartHook(store, runId, data.eventData.startHook, () => {
        appended = createRun(store, run, data.eventData);
      });
      if (admitted) {
        const first = store.getEventAt(runId, 1);
        if (first?.eventType !== 'run_created') {
          throw new WorkflowWorldError(`Workflow run "${runId}" has no run_created at its first position`);
        }
        return { recorded: first, run: admitted.run, lockHandoffs };
      }
    } else {
      if (store.getRun(runId)) throw new EntityConflictError(`Workflow run "${runId}" already exists`);
      appended = createRun(store, run, data.eventData);
    }
    return { appended, run, lockHandoffs };
  }

  // `start()` sends the queue message before it creates the run, so a `run_started` can arrive for a run
  // that was never created. It then carries everything the creation needs.
  if (data.eventType === 'run_started' && data.eventData && !store.getRun(runId)) {
    const seed = data.eventData as Partial<RunCreationData>;
    if (seed.deploymentId && seed.workflowName && seed.input !== undefined) {
      const creation = seed as RunCreationData;
      const run = newRun(runId, creation, specVersion, now);
      const create = () => void createRun(store, run, creation);
      if (creation.startHook) admitStartHook(store, runId, creation.startHook, create);
      else create();
    }
  }

  const run = store.getRun(runId)?.run;
  if (!run) throw new WorkflowRunNotFoundError(runId);
  if (requiresNewerWorld(run.specVersion)) {
    throw new RunNotSupportedError(run.specVersion!, SPEC_VERSION_MAX_SUPPORTED);
  }
  const ended = isTerminalWorkflowRunStatus(run.status);
  const singleOrchestrator = isSingleOrchestrator(run);

  if (data.eventType === 'hook_received' && params.resumeId) {
    const resume = store.getResume(runId, params.resumeId);
    if (resume) {
      const refused = `hook_received resumeId "${params.resumeId}" already recorded`;
      if (resume.hookId !== data.correlationId) throw new EntityConflictError(`${refused} for a different hook`);
      const digest = params.resumePayloadDigest;
      if (digest && resume.payloadDigest && resume.payloadDigest !== digest) {
        throw new EntityConflictError(`${refused} with a different payload`);
      }
      // Accepted once is accepted, whatever happened to the hook since.
      return { recorded: resume.event, lockHandoffs };
    }
  }

  let event = {
    ...data,
    runId,
    createdAt: now,
    specVersion,
    ...(data.eventType === 'hook_received' && params.resumeId && { resumeId: params.resumeId }),
    ...(inBand && params.consumedThrough !== undefined && { consumedThrough: params.consumedThrough }),
  } as NewEvent;

  if (ended) {
    if (data.eventType === 'run_cancelled' && run.status === 'cancelled') {
      return { appended: store.appendEvent(event), run, lockHandoffs };
    }
    // Below spec version 9 the step decides which of its events are refused, and with what.
    if (singleOrchestrator || !isStepEventType(data.eventType) || isChildEntityCreationEvent(data)) {
      refuseOnEndedRun(run, data);
    }
  }
  if (isRateEventType(data.eventType) || isLockEventType(data.eventType)) {
    assertLimitEvent(run, data.eventType, inBand);
  }

  const outcome: Outcome = { lockHandoffs };
  /** Changes the run's status. A run that keeps no data loses its payloads when it ends. */
  const changeRun = (changes: Partial<Record<keyof WorkflowRun, unknown>>) => {
    const next = { ...run, output: undefined, error: undefined, updatedAt: now, ...changes } as WorkflowRun;
    outcome.purged = isTerminalWorkflowRunStatus(next.status) && purgesUserDataOnFinish(next.attributes);
    outcome.run = outcome.purged ? withoutRunPayloads(next, new Date()) : next;
    store.updateRun(outcome.run);
  };
  switch (data.eventType) {
    case 'run_started': {
      if (run.status === 'running') return { run, preload: params.skipPreload !== true, lockHandoffs };
      changeRun({ status: 'running', completedAt: undefined, startedAt: run.startedAt ?? now });
      outcome.preload = params.skipPreload !== true;
      // What it can carry is what the run was created with, which the log has already.
      event = without(event as NewEvent & { eventData?: unknown }, 'eventData');
      break;
    }

    case 'run_completed':
      changeRun({ status: 'completed', output: data.eventData?.output, completedAt: now });
      break;

    case 'run_failed':
      changeRun({
        status: 'failed',
        error: data.eventData?.error,
        errorCode: data.eventData?.errorCode,
        completedAt: now,
      });
      break;

    case 'run_cancelled':
      changeRun({ status: 'cancelled', completedAt: now });
      break;

    case 'attr_set': {
      const { changes, writer, allowReservedAttributes } = data.eventData;
      validateAttributeChanges(changes, {
        existingKeys: Object.keys(run.attributes ?? {}),
        allowReservedAttributes: allowReservedAttributes === true,
      });
      if (
        data.correlationId &&
        writer.type === 'workflow' &&
        store.hasCorrelationEvent(runId, data.correlationId, 'attr_set')
      ) {
        throw new EntityConflictError(`Attribute event "${data.correlationId}" already exists`);
      }
      outcome.run = { ...run, attributes: applyAttributeChanges(run.attributes, changes), updatedAt: now };
      store.updateRun(outcome.run);
      break;
    }

    case 'step_created':
    case 'step_started':
    case 'step_completed':
    case 'step_failed':
    case 'step_retrying':
      if (singleOrchestrator) {
        outcome.stepCreated = data.eventType === 'step_started' && isChildEntityCreationEvent(data);
        break;
      }
      outcome.changedStep = true;
      outcome.stepCreated = applyStepEvent(store, run, data, now, specVersion);
      if (outcome.stepCreated) {
        // Its input is on the `step_created` that was added for it.
        event = { ...event, eventData: without((event as { eventData: object }).eventData, 'input') };
      }
      break;

    case 'wait_created':
    case 'wait_completed':
      if (!singleOrchestrator) {
        outcome.wait = applyWaitEvent(store, run, data, now, specVersion);
      } else if (data.eventType === 'wait_completed' && !inBand) {
        // The orchestrator runs ahead of waits that are far off, which only holds if it completes them.
        throw new WorkflowWorldError(
          "On a single-orchestrator run, wait_completed is written only by the run's orchestrator. Wake the run instead; its orchestrator completes the wait.",
          { status: 409, code: 'wait-completion-in-band-only' }
        );
      }
      break;

    case 'hook_created': {
      const creation = createHook(store, run, event, data.correlationId, data.eventData);
      event = creation.event;
      outcome.hook = creation.hook;
      break;
    }

    case 'hook_received':
    case 'hook_disposed': {
      const hookId = data.correlationId;
      if (data.eventType === 'hook_received') refuseDisposedHook(store, hookId, data.eventData?.token);
      const hook = store.getHook(hookId);
      if (hook?.runId !== runId) throw new HookNotFoundError(hookId);
      if (data.eventType === 'hook_received') {
        if (ended) throw new RunExpiredError(`Workflow run "${runId}" is already in a terminal state`);
        if (params.resumeId) store.putResume(runId, params.resumeId, hookId, params.resumePayloadDigest);
        break;
      }
      if (store.getDisposal(hookId)) throw new EntityConflictError(`Hook "${hookId}" already disposed`);
      store.putDisposal(hookId, runId);
      store.releaseToken(hook.token, hookId);
      store.deleteHook(hookId);
      break;
    }

    case 'rate_created': {
      // A second request for the same call would reserve another slot.
      if (store.hasCorrelationEventAfter(runId, data.correlationId, 0)) {
        throw new EntityConflictError(`Rate limit call "${data.correlationId}" already exists`);
      }
      const { key, allowReservedKey } = data.eventData;
      try {
        assertRateLimitKeyAllowed(key, allowReservedKey);
      } catch (error) {
        throw badRequest((error as Error).message);
      }
      event = reserveRate(store, event, data.eventData);
      break;
    }

    case 'rate_acquired':
      event = acquireRate(store, runId, event, data.correlationId, data.eventData.createdSlot);
      break;

    case 'lock_created':
      if (store.hasCorrelationEventAfter(runId, data.correlationId, 0)) {
        throw new EntityConflictError(`Lock call "${data.correlationId}" already exists`);
      }
      event = requestLock(store, run, event, data.correlationId, data.eventData, lockHandoffs);
      break;

    case 'lock_acquired':
      event = acquireLock(store, run, event, data.correlationId, data.eventData, lockHandoffs);
      break;

    case 'lock_released':
      event = releaseLock(store, runId, event, data.correlationId, data.eventData.fencingToken, lockHandoffs);
      break;
  }

  if (isTerminalRunEventType(data.eventType)) {
    store.releaseRunResources(runId);
    if ((run.specVersion ?? 0) >= SPEC_VERSION_LOCKS) reclaimLocks(store, runId, lockHandoffs);
  }
  // A step that was still running when its run ended can finish after the run's data was deleted. What it
  // brings must not outlive the rest.
  outcome.appended = store.appendEvent(ended && isPurged(run) ? withoutPayloads(event) : event);
  if (outcome.purged) for (const statement of purgeStatements(runId)) store.tx.write(statement);
  return outcome;
}
