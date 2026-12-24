// Derived from the Local World of the Workflow SDK (`@workflow/world-local`), Copyright Vercel, Inc.,
// licensed under the Apache License 2.0. Changed to work on this package's store. See NOTICE.

/**
 * Hook tokens: who owns one, when it is free again, and what a `hook_created` or a `start({ hook })` that
 * asks for a token already in use comes to.
 */

import {
  EntityConflictError,
  HookConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  START_HOOK_ADMISSION_REJECTED,
  WorkflowWorldError,
} from '@workflow/errors';
import type { Hook, HookCreatedEventRequest, StartHook, StartHookRejectionReason, WorkflowRun } from '@workflow/world';
import {
  isTerminalWorkflowRunStatus,
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  START_HOOK_CANDIDATE_MAX_AGE_MS,
  startHookId,
  ulidToDate,
} from '@workflow/world';
import type { NewEvent, RunRow, Store, TokenOwner } from './store.js';
import { RecordedRefusal } from './transaction.js';

/**
 * A hook names its owner, project and environment, which on Gigadrive Network the database already
 * stands for: every environment of an application has its own.
 */
const HOOK_SCOPE = { ownerId: 'gigadrive', projectId: 'gigadrive', environment: 'gigadrive' };

/**
 * Whether a token's owner has let go of it: its hook was disposed, its run is gone, or its run ended and
 * the token's retention is over.
 */
function isReleasable(store: Store, owner: TokenOwner): boolean {
  if (store.getDisposal(owner.hookId)) return true;
  const ownerRun = store.getRun(owner.runId);
  if (!ownerRun) return true;
  if (!isTerminalWorkflowRunStatus(ownerRun.run.status)) return false;
  return owner.retentionUntil === null || owner.retentionUntil <= Date.now();
}

/** Drops the token and the retained hook of an owner that let go. */
function releaseOwner(store: Store, token: string, owner: TokenOwner): void {
  store.releaseToken(token, owner.hookId);
  if (store.getHook(owner.hookId)?.token === token) store.deleteHook(owner.hookId);
}

/** Refuses a request for a start hook that this World will never admit. */
export function startHookRejected(message: string, reason: StartHookRejectionReason): WorkflowWorldError {
  return new WorkflowWorldError(message, { status: 400, code: START_HOOK_ADMISSION_REJECTED, reason });
}

/** The start hook of a run as it is stored: with the id that follows from the run's. */
export const withStartHookId = (startHook: StartHook, runId: string): StartHook => ({
  ...startHook,
  hookId: startHookId(runId),
});

/**
 * Admits a run that is started with a hook (`start({ hook })`). Either the token is free, and it, the run
 * and the run's hook are created together, or the refusal is recorded, so that every later attempt for the
 * same run gets the same answer.
 *
 * @param writeRun - Creates the run and its first event
 * @returns The run if it was admitted before, or `undefined` if it was created now
 */
export function admitStartHook(
  store: Store,
  runId: string,
  startHook: StartHook,
  writeRun: () => void
): RunRow | undefined {
  const rejection = store.getRejection(runId);
  if (rejection) {
    if (rejection.token !== startHook.token) {
      throw startHookRejected(
        `Workflow run "${runId}" was already decided for a different start Hook token`,
        'token_mismatch'
      );
    }
    throw new HookConflictError(rejection.token, rejection.conflictingRunId);
  }
  const existing = store.getRun(runId);
  if (existing) {
    if (existing.run.startHook?.token !== startHook.token) {
      throw startHookRejected(`Workflow run "${runId}" already exists without this start Hook`, 'ordinary_run');
    }
    return existing;
  }
  const candidateTime = ulidToDate(runId.replace(/^wrun_/, ''));
  if (candidateTime && Date.now() - candidateTime.getTime() > START_HOOK_CANDIDATE_MAX_AGE_MS) {
    throw startHookRejected(`Workflow run "${runId}" is too old to be admitted with a start Hook`, 'expired');
  }
  const owner = store.getTokenOwner(startHook.token);
  if (owner) {
    if (!isReleasable(store, owner)) {
      store.putRejection(runId, startHook.token, owner.runId);
      throw new RecordedRefusal(new HookConflictError(startHook.token, owner.runId));
    }
    releaseOwner(store, startHook.token, owner);
  }
  writeRun();
  return undefined;
}

/** Creates the hook a run was started with. No `hook_created` is written for it. */
export function createStartHook(store: Store, run: WorkflowRun): void {
  const { startHook } = run;
  if (!startHook) return;
  putHook(store, {
    runId: run.runId,
    hookId: startHookId(run.runId),
    token: startHook.token,
    metadata: startHook.metadata,
    ...HOOK_SCOPE,
    createdAt: run.createdAt,
    specVersion: run.specVersion,
    isWebhook: false,
    isSystem: false,
    tokenRetentionUntil: startHook.tokenRetentionUntil,
  });
}

/** Writes a hook and makes it the owner of its token. */
function putHook(store: Store, hook: Hook): void {
  store.setTokenOwner(hook.token, {
    hookId: hook.hookId,
    runId: hook.runId,
    retentionUntil: hook.tokenRetentionUntil?.getTime() ?? null,
  });
  store.putHook(hook);
}

/**
 * Refuses a `hook_received` for a hook that was disposed. If another run took the hook's token over, the
 * error names the token's owner now, so `resumeHook()` can follow it.
 */
export function refuseDisposedHook(store: Store, hookId: string, token: unknown): void {
  const disposal = store.getDisposal(hookId);
  if (!disposal) return;
  if (!disposal.forceClaimedBy) throw new HookNotFoundError(hookId);
  const claimed = typeof token === 'string' ? token : '';
  const successor = claimed ? store.getTokenOwner(claimed) : null;
  throw new HookForceClaimedError(
    claimed,
    successor?.runId ?? disposal.forceClaimedBy.runId,
    successor?.hookId ?? disposal.forceClaimedBy.hookId
  );
}

/** What a `hook_created` came to: the event to append, and the hook unless its token is in use. */
export interface HookCreation {
  event: NewEvent;
  hook?: Hook;
}

/**
 * A `hook_created`: takes the hook's token, or comes to a `hook_conflict` when another live hook holds it.
 *
 * With `experimental_force` it takes the token from its holder instead. The holder's `hook_disposed` lands
 * in its own run's log in the same transaction, so a resume is never accepted for a hook that lost its token.
 */
export function createHook(
  store: Store,
  run: WorkflowRun,
  event: NewEvent,
  hookId: string,
  eventData: HookCreatedEventRequest['eventData']
): HookCreation {
  const { runId } = run;
  const { token } = eventData;
  if (store.getDisposal(hookId) || store.hasCorrelationEvent(runId, hookId, 'hook_created')) {
    throw new EntityConflictError(`Hook "${hookId}" already created`);
  }

  let claimedFrom: Hook['claimedFrom'];
  const owner = store.getTokenOwner(token);
  if (owner) {
    if (owner.runId === runId && owner.hookId === hookId) {
      throw new EntityConflictError(`Hook "${hookId}" already created`);
    }
    if (isReleasable(store, owner)) {
      releaseOwner(store, token, owner);
    } else {
      const conflict = (forceRefusedReason?: 'victim-spec-version'): HookCreation => ({
        event: {
          eventType: 'hook_conflict',
          correlationId: hookId,
          eventData: {
            token,
            conflictingRunId: owner.runId,
            ...(forceRefusedReason !== undefined && { forceRefusedReason }),
          },
          runId,
          createdAt: event.createdAt,
          specVersion: event.specVersion,
        },
      });
      if (eventData.force !== true) return conflict();
      const holder = store.getRun(owner.runId)?.run;
      const running = holder !== undefined && !isTerminalWorkflowRunStatus(holder.status);
      // A run that cannot read a forced disposal would wait on its hook forever.
      if (running && (holder.specVersion ?? SPEC_VERSION_LEGACY) < SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM) {
        return conflict('victim-spec-version');
      }
      claimedFrom = {
        runId: owner.runId,
        hookId: owner.hookId,
        ...(running && {
          workflowName: holder.workflowName,
          deploymentId: holder.deploymentId,
          runSpecVersion: holder.specVersion,
        }),
      };
      store.putDisposal(owner.hookId, owner.runId, { runId, hookId });
      if (running) {
        store.appendEvent({
          eventType: 'hook_disposed',
          correlationId: owner.hookId,
          eventData: { token, forceClaimedBy: { runId, hookId } },
          runId: owner.runId,
          createdAt: new Date(),
          specVersion: holder.specVersion,
        });
      }
      store.deleteHook(owner.hookId);
    }
  }

  const hook: Hook = {
    runId,
    hookId,
    token,
    metadata: eventData.metadata,
    ...HOOK_SCOPE,
    createdAt: event.createdAt,
    specVersion: event.specVersion,
    isWebhook: eventData.isWebhook ?? false,
    isSystem: eventData.isSystem ?? false,
    tokenRetentionUntil: eventData.tokenRetentionUntil,
    ...(claimedFrom && { claimedFrom }),
  };
  putHook(store, hook);
  return {
    hook,
    event: claimedFrom ? { ...event, eventData: { ...eventData, forceClaimedFrom: claimedFrom } } : event,
  };
}
