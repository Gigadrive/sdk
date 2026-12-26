import { ConfigurationError } from '../errors';
import { durationToMilliseconds, durationToSeconds } from '../queues/encoding';
import { isNonRetryable, retryLaterSeconds } from '../queues/errors';
import type {
  WorkflowErrorRecord,
  WorkflowFailedAttempt,
  WorkflowStepRecord,
  WorkflowStepReport,
  WorkflowTurn,
  WorkflowTurnOutcome,
  WorkflowTurnsApi,
} from '../resources/workflows';
import {
  type Backoff,
  backoffDelay,
  checkMaxAttempts,
  definitionOf,
  toBackoff,
  toStartInput,
  toTime,
  type WorkflowDefinition,
} from './definition';
import { StepFailedError, StepTimeoutError, toErrorRecord } from './errors';
import { copyJson, serialize } from './json';
import { ProgressLog, type SendCheckpoint, TurnLostError } from './progress';
import { validateInput } from './schema';
import { type CallSite, captureCallSite, sourceOf } from './source';
import type { StartedRun, StepContext, StepOptions, TriggerOptions, WorkflowSteps } from './types';

/** What one turn of a run is executed with. */
export interface TurnOptions {
  definition: WorkflowDefinition;
  turn: WorkflowTurn;
  send: SendCheckpoint;
  /** Starts the runs of `step.trigger`. */
  api: Pick<WorkflowTurnsApi, 'start' | 'startBatch'>;
  /** When this request is cut off, in Unix milliseconds, or null for never. */
  deadline: number | null;
  /** The clock that wait times are measured with. */
  now?: () => number;
  /** Waits up to this long are sat out instead of ending the turn. 0 in simulated time. */
  sitOutMs?: number;
}

/** The turn was saved, or another delivery owns it. */
export type TurnResult = 'saved' | 'lost';

const STEP_BACKOFF: Backoff = { min: 1_000, max: 300_000 };
const DEFAULT_SIT_OUT_MS = 5_000;
const DEFAULT_EVENT_TIMEOUT_SECONDS = 7 * 86_400;
const YEAR_SECONDS = 31_536_000;
const STEP_ID_MAX_LENGTH = 256;
/** The workflow is taken to wait only after it did nothing for this long. */
const QUIET_MS = 20;
/** Characters kept of the message of a try that failed. The step itself keeps its last error in full. */
const ATTEMPT_MESSAGE_MAX = 1_000;
/** How long a finished step's turn is kept for code that has not reached the step again. */
const REACH_GRACE_MS = 200;

/** Lets everything run that a resolved promise has woken up. */
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof setImmediate === 'function') setImmediate(resolve);
    else setTimeout(resolve, 0);
  });

/** A branch of the workflow that this turn does not get any further. */
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

interface StepScope {
  getStore(): string | undefined;
  run<T>(store: string | undefined, fn: () => T): T;
}

/** Tells which step the current code runs in. Absent where the runtime has no `AsyncLocalStorage`. */
const stepScope: StepScope | undefined = (() => {
  const { process } = globalThis as {
    process?: { getBuiltinModule?: (id: string) => { AsyncLocalStorage: new () => StepScope } | undefined };
  };
  const hooks = process?.getBuiltinModule?.('node:async_hooks');
  return hooks ? new hooks.AsyncLocalStorage() : undefined;
})();

const stepIdOf = (name: string, count: number) => (count === 1 ? name : `${name}#${String(count)}`);

/** Idempotency keys may have 256 characters, step names alone as many. */
const stepKey = async (runId: string, stepId: string) => {
  const key = `$step:${runId}:${stepId}`;
  if (key.length <= 200) return key;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stepId));
  return `$step:${runId}:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
};

/**
 * Executes one turn of a run.
 *
 * The workflow function starts from the beginning in every turn. Steps that finished
 * in an earlier one return their recorded result, so the function quickly gets back
 * to where it was. Results are handed out one at a time, in the order the steps
 * finished in, which makes code that depends on the order (a race, or the names of
 * repeated steps in parallel branches) take the same path again.
 *
 * The turn ends when the function returns or throws, when all it does is wait, or
 * shortly before the request is cut off.
 */
class Turn {
  private readonly records: Map<string, WorkflowStepRecord>;
  /** Ids of finished steps, in the order they finished. */
  private readonly finished: string[] = [];
  private readonly finishedAt = new Map<string, number>();
  /** How many of {@link finished} were handed out or given up on. */
  private position = 0;
  /** Finished steps the workflow has reached, by id. */
  private readonly reached = new Map<string, () => void>();
  private handingOut = false;

  /** The ids given out so far, and how many steps of each name there are. */
  private readonly ids = new Set<string>();
  private readonly names = new Map<string, number>();
  /** Where the step that is being entered is called, and where the ones without a record were. */
  private callSite: CallSite | undefined;
  private readonly sources = new Map<string, string>();
  /** Steps that wait for something outside of this turn. */
  private readonly waiting = new Map<string, { wakeAt: number | null }>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private quietTimer: ReturnType<typeof setTimeout> | undefined;
  /** Step functions and requests in progress. */
  private active = 0;
  /** Step functions started in this turn, and the longest one so far. */
  private started = 0;
  private longestMs = 0;
  /** A step was put off because the request is about to be cut off. */
  private outOfTime = false;
  private over = false;

  private readonly abort = new AbortController();
  private readonly log: ProgressLog;
  private readonly now: () => number;
  private readonly sitOutMs: number;
  private readonly startedAt: number;
  /** Steps have to be done by then, which leaves time to save them. */
  private readonly cutoff: number;
  private readonly reserveMs: number;
  private resolve!: (result: TurnResult) => void;
  private reject!: (error: unknown) => void;
  private readonly result = new Promise<TurnResult>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });

  constructor(private readonly options: TurnOptions) {
    this.now = options.now ?? Date.now;
    this.sitOutMs = options.sitOutMs ?? DEFAULT_SIT_OUT_MS;
    this.startedAt = Date.now();
    const total = options.deadline === null ? Infinity : Math.max(0, options.deadline - this.startedAt);
    this.cutoff = this.startedAt + total - Math.min(5_000, total * 0.1);
    this.reserveMs = Math.min(10_000, total * 0.2);
    this.records = new Map(options.turn.steps.map((step) => [step.id, step]));
    for (const { id, status } of options.turn.steps) {
      if (status === 'completed' || status === 'failed') this.settled(id);
    }
    this.log = new ProgressLog(options.send, {
      saved: (reports) => {
        for (const { id, status } of reports) if (status === 'completed' || status === 'failed') this.settled(id);
      },
      failed: (error) => this.stop(error),
      idle: () => this.touch(),
    });
  }

  execute(): Promise<TurnResult> {
    const { definition, turn } = this.options;
    const { run } = turn;
    const { name } = definition.manifest;
    const handle = async () => {
      // A schedule starts its run also when its key throws, so that the run fails here, where it can be seen.
      // The key gets an input of its own, which it may change without the handler seeing it.
      if (run.trigger === 'schedule' && definition.manifest.concurrencyPerKey !== undefined) {
        definition.concurrencyKey(await validateInput(name, definition.schema, copyJson(run.input)));
      }
      const input = await validateInput(name, definition.schema, run.input);
      return definition.handler({
        input,
        step: this.steps(),
        run: {
          id: run.id,
          workflow: run.workflow,
          attempt: run.attempt,
          trigger: run.trigger,
          schedule: run.schedule,
          parentRunId: run.parentRunId,
          createdAt: new Date(run.createdAt),
        },
      });
    };
    // A run that a step started in this very process is not part of that step.
    (stepScope ? stepScope.run(undefined, handle) : handle()).then(
      (output) => this.end(() => ({ type: 'complete', output: serialize(`The output of "${name}"`, output) })),
      (error: unknown) => this.end(() => this.failure(error))
    );
    return this.result;
  }

  /* ------------------------------------------------------------ ending the turn */

  /** What a workflow function that threw leads to. */
  private failure(error: unknown): WorkflowTurnOutcome {
    const { definition, turn } = this.options;
    const record = toErrorRecord(error);
    // A failed step has used up attempts of its own.
    const final = isNonRetryable(error) || error instanceof StepFailedError || error instanceof ConfigurationError;
    if (final || turn.run.attempt >= definition.manifest.maxAttempts) return { type: 'fail', error: record };
    const delaySeconds = retryLaterSeconds(error) ?? backoffDelay(definition.backoff, turn.run.attempt) / 1000;
    return { type: 'retry', error: record, delaySeconds: Math.min(delaySeconds, YEAR_SECONDS) };
  }

  private end(decide: () => WorkflowTurnOutcome): void {
    if (this.over) return;
    this.halt();
    let outcome: WorkflowTurnOutcome;
    try {
      outcome = decide();
    } catch (error) {
      // The output is no JSON, or too large.
      outcome = { type: 'fail', error: toErrorRecord(error) };
    }
    this.log.finish(outcome).then(
      () => this.resolve('saved'),
      (error: unknown) => (error instanceof TurnLostError ? this.resolve('lost') : this.reject(error))
    );
  }

  /** Progress cannot be saved anymore. */
  private stop(error: unknown): void {
    if (this.over) return;
    this.halt();
    this.log.close();
    if (error instanceof TurnLostError) this.resolve('lost');
    else this.reject(error);
  }

  private halt(): void {
    this.over = true;
    clearTimeout(this.quietTimer);
    for (const timer of this.timers) clearTimeout(timer);
    this.abort.abort(new Error('The run is over, or goes on elsewhere'));
  }

  /** Looks whether the turn can go on, once nothing has happened for a moment. */
  private touch(): void {
    if (this.over) return;
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => {
      // Each of these comes back here when it is done.
      if (this.active > 0 || this.handingOut || this.log.busy) return;
      if (this.outOfTime) return this.end(() => ({ type: 'continue' }));
      // Without a waiting step, the workflow is busy with something of its own.
      if (this.waiting.size === 0) return;
      const next = Math.min(...[...this.waiting.values()].map(({ wakeAt }) => wakeAt ?? Infinity));
      // A timer goes off here in a moment.
      if (this.isDueSoon(next)) return;
      const pending = [...this.waiting.keys()];
      this.end(() => ({ type: 'suspend', pending }));
    }, QUIET_MS);
  }

  private isDueSoon(wakeAt: number): boolean {
    const left = wakeAt - this.now();
    return left <= this.sitOutMs && Date.now() + left < this.cutoff && this.sitOutMs > 0;
  }

  /** Calls `fn` at `wakeAt` when the turn still runs then. */
  private wakeHere(wakeAt: number, fn: () => void): void {
    if (this.over) return;
    const left = Math.max(0, wakeAt - this.now());
    // In simulated time a wait ends the turn, and the clock jumps.
    if (this.sitOutMs === 0 || Date.now() + left >= this.cutoff || left > 2 ** 31 - 1) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.over) fn();
    }, left);
    this.timers.add(timer);
  }

  /* ---------------------------------------------------- handing out step results */

  private settled(id: string): void {
    if (this.finishedAt.has(id)) return;
    this.finishedAt.set(id, this.finished.length);
    this.finished.push(id);
  }

  /** Returns a finished step's result to the workflow when it is that step's turn. */
  private handOut<T>(id: string, result: () => T): Promise<T> {
    const promise = new Promise<T>((resolve, reject) => {
      this.reached.set(id, () => {
        try {
          resolve(result());
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    void this.handOutAll();
    return promise;
  }

  private async handOutAll(): Promise<void> {
    if (this.handingOut) return;
    this.handingOut = true;
    while (!this.over) {
      // Code that the last result woke up may reach further steps first.
      await settle();
      if (this.reached.size === 0) break;
      const id = await this.nextReached();
      if (id === undefined) continue;
      const hand = this.reached.get(id);
      this.reached.delete(id);
      if (!this.over) hand?.();
    }
    this.handingOut = false;
    this.touch();
  }

  /** The reached step that finished first, or undefined to look again. */
  private async nextReached(): Promise<string | undefined> {
    const expected = this.finished[this.position];
    if (expected !== undefined && !this.reached.has(expected)) {
      const late = [...this.reached.keys()].find((id) => (this.finishedAt.get(id) ?? 0) < this.position);
      if (late !== undefined) return late;
      // The code has not come to the step that finished next. It awaits something outside of
      // a step, or it is not the code that ran before.
      const giveUpAt = Date.now() + REACH_GRACE_MS;
      while (!this.reached.has(expected) && Date.now() < giveUpAt && !this.over) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (!this.reached.has(expected)) {
        this.position = Math.min(...[...this.reached.keys()].map((id) => this.finishedAt.get(id) ?? 0));
        return undefined;
      }
    }
    if (expected === undefined) return this.reached.keys().next().value;
    this.position += 1;
    return expected;
  }

  /* ---------------------------------------------------------------------- steps */

  /** Gives the step its id and finds its record. */
  private enter(name: string, type: WorkflowStepRecord['type']): { id: string; record?: WorkflowStepRecord } {
    if (typeof name !== 'string' || name.length === 0 || name.length > STEP_ID_MAX_LENGTH - 8) {
      throw new ConfigurationError(`A step name must have 1 to ${String(STEP_ID_MAX_LENGTH - 8)} characters`);
    }
    const outer = stepScope?.getStore();
    if (outer !== undefined) {
      throw new ConfigurationError(
        `Step "${name}" was started inside step "${outer}". Steps cannot be nested: call it from the workflow function.`
      );
    }
    let count = (this.names.get(name) ?? 0) + 1;
    // The name of another step may look like the id of a repeated one: `load`, `load#2`, `load`.
    while (this.ids.has(stepIdOf(name, count))) count += 1;
    const id = stepIdOf(name, count);
    this.names.set(name, count);
    this.ids.add(id);
    const record = this.records.get(id);
    const source = record ? undefined : sourceOf(this.callSite);
    if (source !== undefined) this.sources.set(id, source);
    if (record && record.type !== type) {
      throw new ConfigurationError(
        `Step "${id}" was a "${record.type}" step when the run started and is a "${type}" step now. Runs that already started need the steps they started with: use a new step name.`
      );
    }
    return { id, record };
  }

  private outcomeOf(record: WorkflowStepRecord): (() => unknown) | undefined {
    if (record.status === 'completed') return () => record.output;
    if (record.status === 'failed') {
      const error: WorkflowErrorRecord = record.error ?? { name: 'Error', message: 'The step failed' };
      return () => {
        throw new StepFailedError(record.id, error);
      };
    }
    return undefined;
  }

  /** Adds where the step is called. Every report has it, since a later one may replace the first. */
  private located(report: WorkflowStepReport): WorkflowStepReport {
    const source = this.sources.get(report.id);
    return source === undefined ? report : { ...report, source };
  }

  /** When what started at `startedAt` ended, which is now. */
  private endOf(startedAt?: string | null): string {
    return this.iso(Math.max(this.now(), startedAt ? Date.parse(startedAt) : 0));
  }

  /** Saves how a step ended, and returns it to the workflow in its turn. */
  private async finish(report: WorkflowStepReport): Promise<unknown> {
    await this.log.save(this.located({ ...report, finishedAt: this.endOf(report.startedAt) }));
    if (this.over) return never();
    const { id, error, output } = report;
    return this.handOut(id, () => {
      if (error) throw new StepFailedError(id, error);
      return output;
    });
  }

  /** Parks a branch until the run is woken up, in this turn if that is soon enough. */
  private async wait(id: string, wakeAt: number | null, wakesHere: boolean): Promise<void> {
    this.waiting.set(id, { wakeAt: wakesHere ? wakeAt : null });
    this.touch();
    if (wakeAt === null || !wakesHere) return never();
    await new Promise<void>((resolve) => this.wakeHere(wakeAt, resolve));
    this.waiting.delete(id);
  }

  private iso(time: number): string {
    return new Date(time).toISOString();
  }

  private steps(): WorkflowSteps {
    /** Turns a mistake in the call itself into a rejection, and keeps an unawaited step from ending the process. */
    const step = <T>(start: () => Promise<unknown>): Promise<T> => {
      if (this.over) return never();
      // Results come from storage as JSON: the declared types are the workflow's own claim about it.
      const promise = (async () => start())() as Promise<T>;
      promise.catch(() => undefined);
      return promise;
    };
    type StepFn = (context: StepContext) => unknown;
    const steps: WorkflowSteps = {
      run: <T>(name: string, ...args: [StepFn] | [StepOptions, StepFn]) =>
        step<T>(() => {
          const [options, fn] = args.length === 1 ? [{}, args[0]] : args;
          return this.runStep(name, options, fn);
        }),
      sleep: (name, duration) => step(() => this.sleep(name, () => this.now() + durationToMilliseconds(duration))),
      sleepUntil: (name, time) => step(() => this.sleep(name, () => toTime(time).getTime())),
      waitForEvent: (name, options) => step(() => this.waitForEvent(name, options?.event, options?.timeout)),
      invoke: (name, workflow, ...[input, options]) => step(() => this.invoke(name, workflow, input, options)),
      trigger: (name, workflow, ...[input, options]) =>
        step(() =>
          this.runStep(name, {}, async ({ idempotencyKey }) => {
            const definition = definitionOf(workflow);
            const start = await toStartInput(definition, input, {
              ...options,
              idempotencyKey: options?.idempotencyKey ?? `$${idempotencyKey}`,
            });
            const { runId, created } = await this.options.api.start(definition.manifest.name, start);
            return { id: runId, created } satisfies StartedRun;
          })
        ),
      triggerBatch: (name, workflow, runs) =>
        step(() =>
          this.runStep(name, {}, async ({ idempotencyKey }) => {
            const definition = definitionOf(workflow);
            const starts = await Promise.all(
              runs.map(({ input, ...options }: TriggerOptions & { input?: unknown }, index) =>
                toStartInput(definition, input, {
                  ...options,
                  idempotencyKey: options.idempotencyKey ?? `$${idempotencyKey}:${String(index)}`,
                })
              )
            );
            const started = await this.options.api.startBatch(definition.manifest.name, starts);
            return started.map(({ runId, created }): StartedRun => ({ id: runId, created }));
          })
        ),
    };
    for (const [name, call] of Object.entries(steps) as [string, (...args: unknown[]) => unknown][]) {
      const located = (...args: unknown[]) => {
        // The step is entered before the call returns, so no other call can come in between.
        this.callSite = captureCallSite(located);
        try {
          return call(...args);
        } finally {
          this.callSite = undefined;
        }
      };
      Object.assign(steps, { [name]: located });
    }
    return steps;
  }

  private async sleep(name: string, until: () => number): Promise<unknown> {
    const { id, record } = this.enter(name, 'sleep');
    const known = record && this.outcomeOf(record);
    if (known) return this.handOut(id, known);
    let wakeAt = record?.wakeAt ? Date.parse(record.wakeAt) : undefined;
    if (wakeAt === undefined) {
      const now = this.now();
      wakeAt = until();
      if (wakeAt - now > YEAR_SECONDS * 1000) throw new ConfigurationError(`Step "${id}" sleeps longer than a year`);
      this.log.note(
        this.located({ id, type: 'sleep', status: 'waiting', wakeAt: this.iso(wakeAt), startedAt: this.iso(now) })
      );
    }
    if (wakeAt > this.now()) await this.wait(id, wakeAt, true);
    return this.finish({ id, type: 'sleep', status: 'completed' });
  }

  private async waitForEvent(name: string, event = name, timeout?: StepOptions['timeout']): Promise<unknown> {
    const { id, record } = this.enter(name, 'event');
    const known = record && this.outcomeOf(record);
    if (known) return this.handOut(id, known);
    if (!record) {
      const seconds = timeout === undefined ? DEFAULT_EVENT_TIMEOUT_SECONDS : durationToSeconds(timeout);
      if (seconds > YEAR_SECONDS) throw new ConfigurationError(`Step "${id}" waits longer than a year`);
      const now = this.now();
      this.log.note(
        this.located({
          id,
          type: 'event',
          status: 'waiting',
          event,
          wakeAt: this.iso(now + seconds * 1000),
          startedAt: this.iso(now),
        })
      );
    }
    // Only the platform knows which events arrived, so the next turn begins with the answer.
    return this.wait(id, null, false);
  }

  private async invoke(
    name: string,
    workflow: { readonly name: string },
    input: unknown,
    options: Pick<TriggerOptions, 'concurrencyKey'> | undefined
  ): Promise<unknown> {
    const { id, record } = this.enter(name, 'invoke');
    const known = record && this.outcomeOf(record);
    if (known) return this.handOut(id, known);
    if (!record) {
      const definition = definitionOf(workflow);
      this.active += 1;
      try {
        const start = await toStartInput(definition, input, options);
        const invoke: WorkflowStepReport['invoke'] = { workflow: definition.manifest.name };
        if (start.input !== undefined) invoke.input = start.input;
        if (start.concurrencyKey !== undefined) invoke.concurrencyKey = start.concurrencyKey;
        await this.log.save(
          this.located({ id, type: 'invoke', status: 'waiting', invoke, startedAt: this.iso(this.now()) })
        );
      } catch (error) {
        // The input is invalid, or no deployment has registered the workflow.
        return await this.finish({ id, type: 'invoke', status: 'failed', error: toErrorRecord(error) });
      } finally {
        this.active -= 1;
        this.touch();
      }
    }
    return this.wait(id, null, false);
  }

  private async runStep(name: string, options: StepOptions, fn: (context: StepContext) => unknown): Promise<unknown> {
    const { id, record } = this.enter(name, 'run');
    const known = record && this.outcomeOf(record);
    if (known) return this.handOut(id, known);

    const maxAttempts = checkMaxAttempts(`step "${id}"`, options.maxAttempts);
    const backoff = toBackoff(options.retryDelay, STEP_BACKOFF);
    const timeoutMs = options.timeout === undefined ? Infinity : durationToMilliseconds(options.timeout);
    let attempt = record ? record.attempt : 0;
    // `waiting` was put off by a RetryLaterError, which costs no attempt.
    if (record?.status !== 'waiting') attempt += 1;
    if (attempt > maxAttempts) {
      return this.finish({
        id,
        type: 'run',
        status: 'failed',
        attempt: maxAttempts,
        error: record?.error ?? {
          name: 'StepLostError',
          message: 'The Function stopped while the step was running. It may have run out of memory or time, or exited.',
        },
      });
    }
    if (record?.wakeAt && record.status !== 'running') {
      const wakeAt = Date.parse(record.wakeAt);
      if (wakeAt > this.now()) await this.wait(id, wakeAt, true);
    }

    // Tries are told apart by when they started, and one without a pause may follow within the same millisecond.
    let earliest = 0;
    for (; ; attempt += 1) {
      const ended = await this.attempt(id, attempt, maxAttempts, timeoutMs, earliest, fn);
      if ('report' in ended) return this.finish(ended.report);
      const { error, laterSeconds, startedAt } = ended;
      earliest = Date.parse(startedAt) + 1;
      const thrown = toErrorRecord(error);
      const failed: WorkflowFailedAttempt = {
        number: attempt,
        startedAt,
        finishedAt: this.endOf(startedAt),
        error: { name: thrown.name, message: thrown.message.slice(0, ATTEMPT_MESSAGE_MAX) },
      };
      const base = { id, type: 'run', attempt, startedAt, error: thrown } as const;
      const final = isNonRetryable(error) || error instanceof ConfigurationError;
      if (laterSeconds === null && (final || attempt >= maxAttempts)) {
        return this.finish({ ...base, attempts: [failed], status: 'failed' });
      }
      const delayMs = laterSeconds === null ? backoffDelay(backoff, attempt) : laterSeconds * 1000;
      const wakeAt = this.now() + Math.min(delayMs, YEAR_SECONDS * 1000);
      this.log.note(
        this.located({
          ...base,
          attempts: [failed],
          status: laterSeconds === null ? 'retrying' : 'waiting',
          wakeAt: this.iso(wakeAt),
        })
      );
      if (laterSeconds !== null) attempt -= 1;
      await this.wait(id, wakeAt, true);
    }
  }

  /** Whether there is time to start a step before the request is cut off. */
  private hasTime(timeoutMs: number): boolean {
    // Every turn starts at least one, so a run always gets on.
    if (this.started === 0 || this.cutoff === Infinity) return true;
    const total = this.cutoff - this.startedAt;
    const wanted = Math.max(this.longestMs * 1.25, Number.isFinite(timeoutMs) ? timeoutMs : 0);
    return this.cutoff - Date.now() > Math.max(this.reserveMs, Math.min(wanted, total / 2));
  }

  /** Calls the function of a step once. */
  private async attempt(
    id: string,
    attempt: number,
    maxAttempts: number,
    timeoutMs: number,
    earliest: number,
    fn: (context: StepContext) => unknown
  ): Promise<{ report: WorkflowStepReport } | { error: unknown; laterSeconds: number | null; startedAt: string }> {
    if (this.over) return never();
    if (!this.hasTime(timeoutMs)) {
      this.outOfTime = true;
      this.touch();
      return never();
    }
    this.active += 1;
    this.started += 1;
    const startedAt = Date.now();
    const base = { id, type: 'run', attempt, startedAt: this.iso(Math.max(this.now(), earliest)) } as const;
    const controller = new AbortController();
    const cancel = () => controller.abort(this.abort.signal.reason);
    this.abort.signal.addEventListener('abort', cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const running = this.located({ ...base, status: 'running' });
      // A step that may run only once has to be on record before it does anything.
      if (maxAttempts === 1) await this.log.save(running);
      else this.log.note(running);
      const context: StepContext = {
        attempt,
        idempotencyKey: (await stepKey(this.options.turn.run.id, id)).slice(1),
        signal: controller.signal,
      };
      // The run may have ended while the step was put on record.
      if (this.over) return await never();
      // Async, so that a function that throws at once rejects like any other.
      const call = async () => await fn(context);
      const work = stepScope ? stepScope.run(id, call) : call();
      const leftMs = this.cutoff - Date.now();
      const limitMs = Math.min(timeoutMs, leftMs);
      const output = await (limitMs > 2 ** 31 - 1
        ? work
        : Promise.race([
            work,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                const error = new StepTimeoutError(
                  timeoutMs <= leftMs
                    ? `The step took longer than its timeout of ${String(timeoutMs / 1000)} seconds`
                    : `The step was still running after ${String(Math.round((Date.now() - startedAt) / 1000))} seconds, when the request was about to be cut off. Raise the workflow's timeout and the Function's max duration, or split the step.`
                );
                controller.abort(error);
                reject(error);
              }, limitMs);
            }),
          ]));
      if (this.over) return await never();
      const value = serialize(`The result of step "${id}"`, output);
      const report: WorkflowStepReport = { ...base, status: 'completed' };
      if (value !== undefined) report.output = value;
      return { report };
    } catch (error) {
      if (this.over) return await never();
      return { error, laterSeconds: retryLaterSeconds(error), startedAt: base.startedAt };
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener('abort', cancel);
      this.longestMs = Math.max(this.longestMs, Date.now() - startedAt);
      this.active -= 1;
      this.touch();
    }
  }
}

/**
 * Executes one turn of a run and saves how it ended.
 *
 * @returns `lost` when another delivery took the turn over or the run was canceled.
 * @throws When the progress could not be saved. The delivery has to come back then.
 * @internal
 */
export const executeTurn = (options: TurnOptions): Promise<TurnResult> => new Turn(options).execute();
