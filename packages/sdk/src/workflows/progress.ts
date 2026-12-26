import { utf8Encode } from '../queues/encoding';
import type { WorkflowCheckpoint, WorkflowStepReport, WorkflowTurnOutcome } from '../resources/workflows';
import { isApiError } from './errors';

/** Sends one checkpoint of a turn. */
export type SendCheckpoint = (checkpoint: Pick<WorkflowCheckpoint, 'steps' | 'outcome'>) => Promise<void>;

/** Another delivery executes the turn now, or the run is over: whatever this one still does is void. */
export class TurnLostError extends Error {
  constructor() {
    super('The turn belongs to another delivery, or its run is over');
    this.name = 'TurnLostError';
  }
}

/** Most steps in one checkpoint. */
const BATCH_STEPS = 200;
/** Checkpoints stay well under the API's 6 MiB request limit. */
const BATCH_BYTES = 4 * 1024 * 1024;
/** Pauses before each repeat of a checkpoint that failed in transit or with a server error. */
const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000];
/** A step that takes longer than this is reported as running, so the console shows it. */
const NOTE_FLUSH_MS = 1_000;
/** The platform presumes a turn dead after 45 seconds without a sign of life. */
const HEARTBEAT_MS = 15_000;

/** Most failed tries in one report of a step, as many as a step may have. Of one that keeps putting itself off, the latest. */
const ATTEMPTS_MAX = 100;

interface Entry {
  report: WorkflowStepReport;
  bytes: number;
  settle?: { saved: () => void; refused: (error: unknown) => void };
}

/** Whether the API understood the request and will refuse it again. */
const isRefusal = (error: unknown) =>
  isApiError(error) && error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status);

const sizeOf = (report: WorkflowStepReport) => utf8Encode(JSON.stringify(report)).byteLength;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Saves a turn's progress: one request at a time, each carrying everything that was
 * reported while the one before was on its way.
 */
export class ProgressLog {
  /** Reports not sent yet. A newer report of a step replaces the older one. */
  private readonly queue = new Map<string, Entry>();
  private sending: Promise<void> | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly send: SendCheckpoint,
    private readonly events: {
      /** Reports were saved, in this order. */
      saved: (reports: readonly WorkflowStepReport[]) => void;
      /** Saving is impossible: the turn is lost, or the API stays unreachable. */
      failed: (error: unknown) => void;
      /** Nothing is being saved anymore. */
      idle: () => void;
    }
  ) {
    this.beat();
  }

  /** Sends a sign of life after {@link HEARTBEAT_MS} in which nothing else was sent. */
  private beat(): void {
    clearTimeout(this.heartbeat);
    if (!this.closed) this.heartbeat = setTimeout(() => this.flush(true), HEARTBEAT_MS);
  }

  /** Whether reports are being saved, or wait for it. */
  get busy(): boolean {
    return this.sending !== undefined;
  }

  /** Records a state that may be saved together with the next one, or within a second. */
  note(report: WorkflowStepReport): void {
    if (this.closed) return;
    this.replace(report);
    this.flushTimer ??= setTimeout(() => this.flush(), NOTE_FLUSH_MS);
  }

  /** Queues a report in place of an older one of the step, whose failed tries and start it takes over. */
  private replace(report: WorkflowStepReport, settle?: Entry['settle']): void {
    const older = this.queue.get(report.id)?.report;
    const attempts = [...(older?.attempts ?? []), ...(report.attempts ?? [])];
    const merged = { ...report };
    if (attempts.length > 0) merged.attempts = attempts.slice(-ATTEMPTS_MAX);
    if (merged.startedAt === undefined && older?.startedAt !== undefined) merged.startedAt = older.startedAt;
    this.queue.delete(report.id);
    this.queue.set(report.id, { report: merged, bytes: sizeOf(merged), settle });
  }

  /**
   * Saves a report. Rejects when the API refuses this very report; any other failure
   * ends the turn, and the promise stays pending.
   */
  save(report: WorkflowStepReport): Promise<void> {
    return new Promise((saved, refused) => {
      this.replace(report, { saved, refused });
      this.flush();
    });
  }

  /** Saves what is left together with the outcome of the turn. Nothing can be reported afterwards. */
  async finish(outcome: WorkflowTurnOutcome): Promise<void> {
    this.close();
    await this.sending;
    let batch = this.take();
    while (this.queue.size > 0) {
      await this.deliver(batch.map(({ report }) => report));
      batch = this.take();
    }
    const reports = batch.map(({ report }) => report);
    try {
      await this.deliver(reports, outcome);
    } catch (error) {
      // A step that was still being saved when the workflow ended must not keep it from ending.
      if (!isRefusal(error) || reports.length === 0) throw error;
      await this.deliver([], outcome);
    }
  }

  /** Stops saving on its own. */
  close(): void {
    this.closed = true;
    clearTimeout(this.heartbeat);
    clearTimeout(this.flushTimer);
  }

  private flush(evenIfEmpty = false): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.closed || this.sending || (this.queue.size === 0 && !evenIfEmpty)) return;
    this.sending = this.drain(evenIfEmpty)
      .catch((error: unknown) => this.events.failed(error))
      .finally(() => {
        this.sending = undefined;
        this.beat();
        // Something may have been queued after the last look, before `sending` was cleared.
        this.flush();
        if (!this.sending) this.events.idle();
      });
  }

  private async drain(evenIfEmpty: boolean): Promise<void> {
    // Steps that finish together are saved together.
    await Promise.resolve();
    if (evenIfEmpty && this.queue.size === 0) return this.deliver([]);
    while (this.queue.size > 0 && !this.closed) {
      const batch = this.take();
      try {
        await this.deliver(batch.map(({ report }) => report));
      } catch (error) {
        if (!isRefusal(error)) throw error;
        await this.saveOneByOne(batch, error);
        continue;
      }
      this.accept(batch);
    }
  }

  /** Finds out which report of a refused batch is at fault, and saves the others. */
  private async saveOneByOne(batch: readonly Entry[], refusal: unknown): Promise<void> {
    for (const entry of batch) {
      let error = refusal;
      if (batch.length > 1) {
        try {
          await this.deliver([entry.report]);
          this.accept([entry]);
          continue;
        } catch (failure) {
          if (!isRefusal(failure)) throw failure;
          error = failure;
        }
      }
      if (!entry.settle) throw error;
      entry.settle.refused(error);
    }
  }

  private accept(batch: readonly Entry[]): void {
    this.events.saved(batch.map(({ report }) => report));
    for (const { settle } of batch) settle?.saved();
  }

  private take(): Entry[] {
    const batch: Entry[] = [];
    let bytes = 0;
    for (const [id, entry] of this.queue) {
      if (batch.length >= BATCH_STEPS || (batch.length > 0 && bytes + entry.bytes > BATCH_BYTES)) break;
      batch.push(entry);
      bytes += entry.bytes;
      this.queue.delete(id);
    }
    return batch;
  }

  private async deliver(steps: WorkflowStepReport[], outcome?: WorkflowTurnOutcome): Promise<void> {
    const checkpoint: Parameters<SendCheckpoint>[0] = { steps };
    if (outcome) checkpoint.outcome = outcome;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.send(checkpoint);
      } catch (error) {
        if (isApiError(error) && error.code === 'turn_lost') throw new TurnLostError();
        const delay = RETRY_DELAYS_MS[attempt];
        if (isRefusal(error) || error instanceof TurnLostError || delay === undefined) throw error;
        await pause(delay);
      }
    }
  }
}
