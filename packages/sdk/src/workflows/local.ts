/* eslint-disable @typescript-eslint/require-await -- stands in for the API: every failure has to be a rejection */
import { ApiError } from '../errors';
import type {
  ListWorkflowRunsQuery,
  WorkflowCheckpoint,
  WorkflowEventInput,
  WorkflowInfo,
  WorkflowRunList,
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowRunSummary,
  WorkflowsApi,
  WorkflowStartInput,
  WorkflowStartResult,
  WorkflowStepRecord,
  WorkflowStepReport,
  WorkflowTurnOutcome,
} from '../resources/workflows';
import { definitions, type WorkflowDefinition } from './definition';
import { executeTurn } from './engine';
import { toErrorRecord } from './errors';
import { copyJson } from './json';
import { TurnLostError } from './progress';

interface LocalRun {
  definition: WorkflowDefinition;
  record: Omit<WorkflowRunRecord, 'steps'>;
  steps: Map<string, WorkflowStepRecord>;
  /** Ids of finished steps, in the order they finished. */
  finished: string[];
  /** Events no step has read yet. */
  events: WorkflowEventInput[];
  eventIds: Set<string>;
  /** Grows with every turn and when the run ends, so an execution notices that it lost the run. */
  epoch: number;
  /** End of the pause after an error. What the run waits for does not cut it short. */
  retryAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

const TIMER_MAX_MS = 2 ** 31 - 1;
const DEFAULT_CONCURRENCY = 100;
const DEFAULT_LIST_LIMIT = 50;

const isOver = (status: WorkflowRunStatus) => status === 'completed' || status === 'failed' || status === 'canceled';
const isDone = ({ status }: WorkflowStepRecord) => status === 'completed' || status === 'failed';

/** The same errors as the API's, so code that handles them works the same here. */
const runNotFound = (runId: string) =>
  new ApiError(`Run ${runId} does not exist`, 404, 'run_not_found', undefined, 'workflow_run');
const workflowNotFound = (name: string) =>
  new ApiError(
    `No workflow named "${name}" has been defined in this process`,
    404,
    'workflow_not_found',
    undefined,
    'workflow'
  );

/** @internal */
export interface LocalWorkflowsOptions {
  /**
   * Waits take no time: the clock jumps to the next moment something happens. Runs
   * that are only triggered stay queued.
   */
  simulated?: boolean;
  /** Used for its name instead of the workflow this process defined last under it. */
  definition?: WorkflowDefinition;
}

/**
 * Keeps and executes runs in this process. For development without credentials, and for
 * tests. Steps, retries, waits, events and concurrency work as on the platform. Schedules,
 * `rateLimit` and a workflow's `timeout` are not applied: they are about the load and the
 * Functions of a deployment.
 *
 * @internal
 */
export class LocalWorkflows implements WorkflowsApi {
  private readonly runs = new Map<string, LocalRun>();
  private readonly idempotencyKeys = new Map<string, string>();
  /** Runs whose time has come, waiting for room. */
  private readonly ready = new Set<LocalRun>();
  private readonly executing = new Set<LocalRun>();
  /** How far simulated time is ahead. */
  private offsetMs = 0;
  private dispatching = false;
  private readonly simulated: boolean;
  private readonly own: WorkflowDefinition | undefined;

  constructor({ simulated = false, definition }: LocalWorkflowsOptions = {}) {
    this.simulated = simulated;
    this.own = definition;
  }

  private definition(workflow: string): WorkflowDefinition {
    const definition = this.own?.manifest.name === workflow ? this.own : definitions().get(workflow);
    if (!definition) throw workflowNotFound(workflow);
    return definition;
  }

  private now = (): number => Date.now() + this.offsetMs;

  private iso(time = this.now()): string {
    return new Date(time).toISOString();
  }

  private find(runId: string): LocalRun {
    const run = this.runs.get(runId);
    if (!run) throw runNotFound(runId);
    return run;
  }

  private summary({ record }: LocalRun): WorkflowRunSummary {
    const summary = copyJson(record);
    delete summary.input;
    delete summary.output;
    if (summary.idempotencyKey?.startsWith('$')) summary.idempotencyKey = null;
    return summary;
  }

  /* --------------------------------------------------------------- public calls */

  async list(): Promise<{ items: WorkflowInfo[]; total: number }> {
    const items = [...definitions().values()].map(({ manifest }): WorkflowInfo => {
      const count = (status: WorkflowRunStatus) =>
        [...this.runs.values()].filter(({ record }) => record.workflow === manifest.name && record.status === status)
          .length;
      return {
        name: manifest.name,
        description: manifest.description ?? null,
        queue: `workflow.${manifest.name}`,
        timeoutSeconds: manifest.timeoutSeconds ?? 300,
        maxAttempts: manifest.maxAttempts,
        concurrency: manifest.concurrency ?? null,
        concurrencyPerKey: manifest.concurrencyPerKey ?? null,
        rateLimit: manifest.rateLimit ?? null,
        schedules: manifest.schedules.map(({ name, cron, timezone = 'UTC' }) => ({
          name,
          cron,
          timezone,
          enabled: false,
          nextRunAt: null,
        })),
        deploymentId: 'local',
        registeredAt: this.iso(),
        runs: {
          queued: count('queued'),
          running: count('running'),
          waiting: count('waiting'),
          failedLastDay: count('failed'),
        },
      };
    });
    return { items, total: items.length };
  }

  async get(workflow: string): Promise<WorkflowInfo> {
    const info = (await this.list()).items.find(({ name }) => name === workflow);
    if (!info) throw workflowNotFound(workflow);
    return info;
  }

  async start(workflow: string, input: WorkflowStartInput = {}): Promise<WorkflowStartResult> {
    return this.create(workflow, input, input.schedule === undefined ? 'api' : 'schedule', null);
  }

  async startBatch(workflow: string, runs: readonly WorkflowStartInput[]): Promise<WorkflowStartResult[]> {
    return runs.map((input) => this.create(workflow, input, 'api', null));
  }

  async listRuns({
    workflow,
    status,
    cursor,
    limit = DEFAULT_LIST_LIMIT,
  }: ListWorkflowRunsQuery = {}): Promise<WorkflowRunList> {
    const matching = [...this.runs.values()]
      .reverse()
      .filter(
        ({ record }) =>
          (workflow === undefined || record.workflow === workflow) && (status === undefined || record.status === status)
      );
    const from = cursor === undefined ? 0 : matching.findIndex(({ record }) => record.id === cursor) + 1;
    const page = matching.slice(from, from + limit);
    return {
      items: page.map((run) => this.summary(run)),
      nextCursor: matching.length > from + limit ? (page.at(-1)?.record.id ?? null) : null,
    };
  }

  async getRun(runId: string): Promise<WorkflowRunRecord> {
    const run = this.find(runId);
    const record: WorkflowRunRecord = { ...this.summary(run), steps: copyJson([...run.steps.values()]) };
    if (run.record.input !== undefined) record.input = copyJson(run.record.input);
    if (run.record.output !== undefined) record.output = copyJson(run.record.output);
    return record;
  }

  async cancelRun(runId: string): Promise<WorkflowRunSummary> {
    const run = this.find(runId);
    this.finish(run, 'canceled');
    return this.summary(run);
  }

  async retryRun(runId: string): Promise<WorkflowRunSummary> {
    const run = this.find(runId);
    const { record, steps } = run;
    if (record.status !== 'failed' && record.status !== 'canceled') {
      throw new ApiError(
        `Only a failed or canceled run can be retried; this one is ${record.status}`,
        409,
        'run_not_retryable'
      );
    }
    for (const [id, { status }] of steps) if (status !== 'completed') steps.delete(id);
    run.finished = run.finished.filter((id) => steps.has(id));
    Object.assign(record, { attempt: 1, error: null, finishedAt: null });
    delete record.output;
    this.park(run, 'queued', this.now());
    return this.summary(run);
  }

  async sendEvent(runId: string, event: WorkflowEventInput): Promise<{ eventId: string }> {
    const run = this.find(runId);
    if (isOver(run.record.status)) {
      throw new ApiError(`Run ${runId} is ${run.record.status} and takes no more events`, 409, 'run_finished');
    }
    const eventId = event.id ?? crypto.randomUUID();
    if (!run.eventIds.has(eventId)) {
      run.eventIds.add(eventId);
      // An event without a payload reads as null: `undefined` is what a timeout returns.
      run.events.push({ name: event.name, payload: event.payload ?? null });
      if (this.isParked(run) && this.isAwake(run)) this.park(run, 'waiting', this.now());
    }
    return { eventId };
  }

  /** Resolves when the run is over. */
  async settled(runId: string): Promise<void> {
    const run = this.find(runId);
    while (!isOver(run.record.status)) await new Promise((resolve) => setTimeout(resolve, 1));
  }

  /* ----------------------------------------------------------------- scheduling */

  private create(
    workflow: string,
    input: WorkflowStartInput,
    trigger: WorkflowRunSummary['trigger'],
    parentRunId: string | null
  ): WorkflowStartResult {
    const definition = this.definition(workflow);
    const key = input.idempotencyKey === undefined ? undefined : `${workflow}:${input.idempotencyKey}`;
    const existing = key === undefined ? undefined : this.idempotencyKeys.get(key);
    if (existing !== undefined) return { runId: existing, created: false };

    const id = crypto.randomUUID();
    if (key !== undefined) this.idempotencyKeys.set(key, id);
    const run: LocalRun = {
      definition,
      record: {
        id,
        workflow,
        status: 'queued',
        trigger,
        schedule: input.schedule ?? null,
        attempt: 1,
        error: null,
        idempotencyKey: input.idempotencyKey ?? null,
        concurrencyKey: input.concurrencyKey ?? null,
        deploymentId: null,
        parentRunId,
        wakeAt: null,
        createdAt: this.iso(),
        startedAt: null,
        finishedAt: null,
      },
      steps: new Map(),
      finished: [],
      events: [],
      eventIds: new Set(),
      epoch: 0,
      retryAt: 0,
    };
    if (input.input !== undefined) run.record.input = copyJson(input.input);
    this.runs.set(id, run);
    // A simulation is about one workflow: what it only triggers is not executed.
    const isPassive = this.simulated && parentRunId === null && this.runs.size > 1;
    if (!isPassive) {
      const startAt =
        input.startAt === undefined ? this.now() + (input.delaySeconds ?? 0) * 1000 : Date.parse(input.startAt);
      this.park(run, 'queued', startAt);
    }
    return { runId: id, created: true };
  }

  /** Lets a run go on at `wakeAt`, or when something it waits for happens. */
  private park(run: LocalRun, status: 'queued' | 'waiting', wakeAt: number | null): void {
    clearTimeout(run.timer);
    run.record.status = status;
    run.record.wakeAt = wakeAt === null || wakeAt <= this.now() ? null : this.iso(wakeAt);
    if (wakeAt === null) return;
    if (wakeAt <= this.now()) {
      this.ready.add(run);
      this.dispatch();
    } else if (this.simulated) {
      this.dispatch();
    } else {
      run.timer = setTimeout(() => this.park(run, status, wakeAt), Math.min(wakeAt - this.now(), TIMER_MAX_MS));
    }
  }

  /** Executes the runs that are ready, once the code that readied them has returned. */
  private dispatch(): void {
    if (this.dispatching) return;
    this.dispatching = true;
    setTimeout(() => {
      this.dispatching = false;
      for (const run of this.ready) {
        if (!this.hasRoom(run)) continue;
        this.ready.delete(run);
        void this.execute(run);
      }
      if (this.simulated && this.executing.size === 0) this.jump();
    }, 0);
  }

  private hasRoom({ definition: { manifest }, record }: LocalRun): boolean {
    const others = [...this.executing].filter((other) => other.record.workflow === record.workflow);
    if (others.length >= (manifest.concurrency ?? DEFAULT_CONCURRENCY)) return false;
    if (record.concurrencyKey === null) return true;
    const group = others.filter((other) => other.record.concurrencyKey === record.concurrencyKey);
    return group.length < (manifest.concurrencyPerKey ?? 1);
  }

  /** Moves simulated time to the next moment a run goes on. */
  private jump(): void {
    const parked = [...this.runs.values()].filter(({ record }) => !isOver(record.status) && record.wakeAt !== null);
    const next = Math.min(...parked.map(({ record }) => Date.parse(record.wakeAt ?? '')));
    if (!Number.isFinite(next)) return;
    this.offsetMs += Math.max(0, next - this.now());
    for (const run of parked) {
      if (Date.parse(run.record.wakeAt ?? '') <= next) this.park(run, 'waiting', next);
    }
  }

  /* ---------------------------------------------------------------------- turns */

  private async execute(run: LocalRun): Promise<void> {
    const { definition, record, steps } = run;
    if (isOver(record.status)) return;
    this.executing.add(run);
    run.epoch += 1;
    run.retryAt = 0;
    const { epoch } = run;
    Object.assign(record, { status: 'running', wakeAt: null, startedAt: record.startedAt ?? this.iso() });
    for (const step of steps.values()) if (!isDone(step)) this.resolveStep(run, step);
    const finished = run.finished.flatMap((id) => steps.get(id) ?? []);
    try {
      await executeTurn({
        definition,
        turn: {
          status: 'execute',
          epoch,
          run: copyJson(record),
          steps: copyJson([...finished, ...[...steps.values()].filter((step) => !isDone(step))]),
        },
        api: this,
        deadline: null,
        now: this.now,
        sitOutMs: this.simulated ? 0 : undefined,
        send: async (checkpoint) => this.save(run, epoch, checkpoint),
      });
    } catch (error) {
      if (run.epoch === epoch) {
        record.error = toErrorRecord(error);
        this.finish(run, 'failed');
      }
    } finally {
      this.executing.delete(run);
      this.dispatch();
    }
  }

  /** Whether news from outside lets the run go on: not while it works, or pauses after an error. */
  private isParked({ record, retryAt }: LocalRun): boolean {
    return record.status === 'waiting' && retryAt <= this.now();
  }

  /** Whether something the run waits for has happened. */
  private isAwake(run: LocalRun): boolean {
    return [...run.steps.values()].some((step) => {
      if (isDone(step)) return false;
      if (step.type === 'event') return run.events.some(({ name }) => name === step.event);
      const child = step.childRunId === null ? undefined : this.runs.get(step.childRunId);
      return child !== undefined && isOver(child.record.status);
    });
  }

  /** Gives a waiting step what it waited for: an elapsed timer, an event, a finished run. */
  private resolveStep(run: LocalRun, step: WorkflowStepRecord): void {
    const isDue = step.wakeAt !== null && Date.parse(step.wakeAt) <= this.now();
    if (step.type === 'run') return;
    if (step.type === 'event') {
      const index = run.events.findIndex(({ name }) => name === step.event);
      if (index < 0 && !isDue) return;
      const [event] = index < 0 ? [] : run.events.splice(index, 1);
      if (event) step.output = event.payload;
    } else if (step.type === 'invoke') {
      const child = step.childRunId === null ? undefined : this.runs.get(step.childRunId)?.record;
      if (!child || !isOver(child.status)) return;
      if (child.status === 'completed') {
        if (child.output !== undefined) step.output = copyJson(child.output);
      } else {
        step.error = child.error ?? { name: 'WorkflowCanceledError', message: `Run ${child.id} was canceled` };
      }
    } else if (!isDue) return;
    Object.assign(step, {
      status: step.error ? 'failed' : 'completed',
      wakeAt: null,
      finishedAt: this.iso(),
    });
    run.finished.push(step.id);
  }

  private save(run: LocalRun, epoch: number, { steps = [], outcome }: Pick<WorkflowCheckpoint, 'steps' | 'outcome'>) {
    if (run.epoch !== epoch) throw new TurnLostError();
    // Before anything is saved: an unknown workflow refuses the whole checkpoint.
    for (const { invoke } of steps) if (invoke) this.definition(invoke.workflow);
    for (const report of steps) this.saveStep(run, report);
    if (outcome) this.endTurn(run, outcome);
  }

  private saveStep(run: LocalRun, report: WorkflowStepReport): void {
    const known = run.steps.get(report.id);
    if (known && isDone(known)) return;
    const { id, type, status, attempt = 1, output, error = null, event = null, invoke, wakeAt = null } = report;
    const step: WorkflowStepRecord = {
      id,
      type,
      status,
      attempt,
      error,
      event: event ?? known?.event ?? null,
      childRunId: known?.childRunId ?? null,
      wakeAt,
      startedAt: known?.startedAt ?? report.startedAt ?? null,
      finishedAt: report.finishedAt ?? null,
    };
    if (output !== undefined) step.output = copyJson(output);
    if (invoke) {
      step.childRunId = this.create(
        invoke.workflow,
        { input: invoke.input, concurrencyKey: invoke.concurrencyKey },
        'workflow',
        run.record.id
      ).runId;
    }
    run.steps.set(id, step);
    if (isDone(step)) run.finished.push(id);
  }

  private endTurn(run: LocalRun, outcome: WorkflowTurnOutcome): void {
    const { record, steps } = run;
    switch (outcome.type) {
      case 'complete':
        if (outcome.output !== undefined) record.output = copyJson(outcome.output);
        record.error = null;
        return this.finish(run, 'completed');
      case 'fail':
        record.error = outcome.error;
        return this.finish(run, 'failed');
      case 'retry':
        record.error = outcome.error;
        record.attempt += 1;
        run.retryAt = this.now() + outcome.delaySeconds * 1000;
        return this.park(run, 'waiting', run.retryAt);
      case 'continue':
        return this.park(run, 'queued', this.now());
      case 'suspend': {
        if (this.isAwake(run)) return this.park(run, 'waiting', this.now());
        const wakes = outcome.pending.flatMap((id) => {
          const wakeAt = steps.get(id)?.wakeAt;
          return wakeAt ? [Date.parse(wakeAt)] : [];
        });
        return this.park(run, 'waiting', wakes.length > 0 ? Math.min(...wakes) : null);
      }
    }
  }

  /** Ends a run, with the runs it still waits for, and wakes the run that waits for it. */
  private finish(run: LocalRun, status: 'completed' | 'failed' | 'canceled'): void {
    const { record } = run;
    if (isOver(record.status)) return;
    clearTimeout(run.timer);
    this.ready.delete(run);
    run.epoch += 1;
    Object.assign(record, { status, wakeAt: null, finishedAt: this.iso() });
    for (const step of run.steps.values()) {
      const child = step.childRunId === null || isDone(step) ? undefined : this.runs.get(step.childRunId);
      if (child) this.finish(child, 'canceled');
    }
    const parent = record.parentRunId === null ? undefined : this.runs.get(record.parentRunId);
    if (parent && this.isParked(parent)) this.park(parent, 'waiting', this.now());
  }
}
