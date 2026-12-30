import { elapsedSince, moment, type Moment } from './clock';
import { FlagsError, type ReportAnswer, type ReportFailure } from './delivery';
import type { FlagContext } from './evaluate';
import { REQUEST_MS, type FlagReading, type ReadOptions } from './source';
import { FLAG_LIMITS, isEncodable, type FlagUnitKind } from './wire';

/** Events that one request can hold. */
const MAX_BATCH = 100;
/** Events that wait at most. One that comes on top is lost, so that an outage of the API cannot fill the memory. */
const MAX_QUEUED = 1_000;
/** How long events wait for others. A request to the app must not lead to one to the API each time. */
const DELAY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
const MAX_RETRY_AFTER_SECONDS = 300;
/** An event that could not be sent for this long is lost. */
const GIVE_UP_MS = 10 * 60_000;
/** How long an exposure that was reported is not reported again. Only the first one of a unit counts anyway. */
const KNOWN_MS = 10 * 60_000;
const MAX_KNOWN = 10_000;

/**
 * Who saw which variation of which percentage. It exists only for a decision that can count in an experiment. It can be
 * stored as JSON and reported later. It names the user or organization, so do not give it to anybody else.
 */
export interface FlagReceipt {
  readonly flag: string;
  readonly unit: { readonly kind: FlagUnitKind; readonly id: string };
  readonly epoch: number;
  readonly allocation: string;
  readonly variation: string;
}

/**
 * Who saw that something happened: `server` for your own code, and `client` for what a browser or an app told it, which
 * anybody can make up. An experiment counts only the one that it was started with.
 */
export type FlagReportSource = 'server' | 'client';

/** Options of `exposed()`. */
export interface ExposureOptions {
  /** `server` by default. */
  readonly source?: FlagReportSource;
  /** When it happened. Now by default. The API ignores what is older than 24 hours. */
  readonly at?: Date;
}

/** Something that an experiment can measure, for example an order. */
export interface ConversionEvent extends ExposureOptions {
  /**
   * Your own ID of what happened, for example of the order. It counts once, however often it is reported. Leave out names
   * and email addresses.
   */
  readonly id: string;
  /** Whom it counts for. By default the IDs of the context of the request. */
  readonly units?: FlagContext['units'];
}

export type FlagReport =
  | ({ readonly kind: 'exposure'; readonly at: number; readonly source: FlagReportSource } & FlagReceipt)
  | {
      readonly kind: 'conversion';
      readonly at: number;
      readonly source: FlagReportSource;
      readonly id: string;
      readonly metric: string;
      readonly units: { readonly [Kind in FlagUnitKind]?: string };
    };

/** What the API takes reports about at the moment. */
export interface FlagReporting {
  readonly allocations: ReadonlySet<string>;
  readonly metrics: ReadonlySet<string>;
}

/** What the caller of a method passes on. */
export interface ReportHandlers {
  readonly background: ReadOptions['background'];
  /** After each attempt, with what went wrong or `null`. */
  readonly onResult: (error: FlagsError | null) => void;
}

/** The part of a source that sends. */
interface Sender {
  read(options: ReadOptions): Promise<FlagReading>;
  /** What the rules say about reports, or `undefined` while they are not known or due for a refresh. */
  readonly freshReporting: FlagReporting | null | undefined;
  now(): number;
  post(path: string, body: string): Promise<ReportAnswer>;
}

interface Queued {
  readonly report: FlagReport;
  readonly since: Moment;
}

const isListed = (report: FlagReport, { allocations, metrics }: FlagReporting): boolean =>
  report.kind === 'exposure' ? allocations.has(report.allocation) : metrics.has(report.metric);

const isAbout = (report: FlagReport, units: NonNullable<FlagContext['units']>): boolean =>
  report.kind === 'exposure'
    ? units[report.unit.kind] === report.unit.id
    : (['user', 'organization'] as const).some(
        (kind) => units[kind] !== undefined && units[kind] === report.units[kind]
      );

/** What makes two exposures the same. Null for a conversion, whose ID says it. */
const knownKey = (report: FlagReport): string | null =>
  report.kind === 'exposure'
    ? JSON.stringify([report.epoch, report.allocation, report.unit.kind, report.unit.id, report.source])
    : null;

/** Whether it can be an ID in a report. */
export const isReportId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && isEncodable(value, FLAG_LIMITS.idBytes);

/**
 * Reports that wait for the next request, for one credential. Nothing here is waited for by a decision, and nothing
 * rejects. What cannot be sent is tried again for some minutes and then counted as lost.
 */
export class FlagReports {
  private queue: readonly Queued[] = [];
  private lost = 0;
  /** Exposures that were reported lately, in the order of the time. */
  private readonly known = new Map<string, Moment>();
  /** The next request, and what to call after it. The platform can be waiting for that. */
  private next: { readonly timer: ReturnType<typeof setTimeout>; readonly over: () => void } | null = null;
  private sending: Promise<void> | null = null;
  private failures = 0;

  constructor(private readonly sender: Sender) {}

  add(report: FlagReport, handlers: ReportHandlers): void {
    const reporting = this.sender.freshReporting;
    if (reporting === null || (reporting && !isListed(report, reporting))) return;
    const key = knownKey(report);
    if (key !== null && this.isKnown(key)) return;
    if (this.queue.length >= MAX_QUEUED) {
      this.lost++;
      return;
    }
    if (key !== null) this.known.set(key, moment());
    this.queue = [...this.queue, { report, since: moment() }];
    this.schedule(DELAY_MS, handlers);
  }

  /** Sends what waits now. It tries once. */
  async flush(handlers: ReportHandlers): Promise<void> {
    // A request that is under way can have started before the last event came.
    await this.sending;
    await this.send(handlers);
  }

  /** Forgets everything about these units that was not sent. */
  forget(units: NonNullable<FlagContext['units']>): void {
    this.queue = this.queue.filter(({ report }) => !isAbout(report, units));
    // Whoever agrees again later is reported again.
    this.known.clear();
  }

  private isKnown(key: string): boolean {
    for (const [oldest, since] of this.known) {
      if (this.known.size < MAX_KNOWN && (elapsedSince(since) ?? KNOWN_MS) < KNOWN_MS) break;
      this.known.delete(oldest);
    }
    return this.known.has(key);
  }

  /** Takes events away that were not reported, so that they can be reported later. */
  private drop(isDropped: (queued: Queued) => boolean): number {
    const dropped = this.queue.filter(isDropped);
    this.queue = this.queue.filter((queued) => !dropped.includes(queued));
    for (const { report } of dropped) this.known.delete(knownKey(report) ?? '');
    return dropped.length;
  }

  private schedule(delayMs: number, handlers: ReportHandlers): void {
    if (this.next !== null) return;
    const timer = setTimeout(() => void this.send(handlers), delayMs);
    const work = new Promise<void>((over) => {
      this.next = { timer, over };
    });
    // Nobody should stay awake for a retry. A process that goes on does it by itself, and another event also leads to it.
    if (delayMs <= DELAY_MS && handlers.background(work)) return;
    (timer as { unref?: () => void }).unref?.();
  }

  private send(handlers: ReportHandlers): Promise<void> {
    const { next } = this;
    this.next = null;
    clearTimeout(next?.timer);
    this.sending ??= this.sendAll(handlers.onResult).then((delayMs) => {
      this.sending = null;
      if (this.queue.length > 0) this.schedule(delayMs, handlers);
    });
    if (next) void this.sending.then(next.over);
    return this.sending;
  }

  /** Sends everything that waits at the start. Returns how long to wait before the next request. */
  private async sendAll(onResult: ReportHandlers['onResult']): Promise<number> {
    for (let left = this.queue.length; left > 0; left -= MAX_BATCH) {
      this.lost += this.drop(({ since }) => (elapsedSince(since) ?? GIVE_UP_MS) >= GIVE_UP_MS);
      const failure = await this.sendBatch();
      onResult(failure?.error ?? null);
      if (failure) {
        const backoff = Math.min(DELAY_MS * 2 ** ++this.failures, MAX_RETRY_MS);
        const retryAfter = Math.min(failure.retryAfterSeconds ?? 0, MAX_RETRY_AFTER_SECONDS) * 1_000;
        // Random, so that processes that failed together do not come back together.
        return retryAfter + backoff / 2 + (Math.random() * backoff) / 2;
      }
      this.failures = 0;
    }
    return DELAY_MS;
  }

  private async sendBatch(): Promise<ReportFailure | null> {
    const { sender } = this;
    // A process that only reports has no rules yet, and an experiment can have started since the last decision.
    const { rules, error } = await sender.read({ timeoutMs: REQUEST_MS, background: () => false });
    if (rules === null || error) return { error: error ?? new FlagsError('unavailable') };
    const { reporting } = rules;
    this.drop(({ report }) => reporting === null || !isListed(report, reporting));
    const batch = this.queue.slice(0, MAX_BATCH);
    if (batch.length === 0) return null;
    const { lost } = this;
    const events = batch.map(({ report }) => report);
    // The API takes whole milliseconds only.
    const sentAt = Math.floor(sender.now());
    const answer = await sender.post('/flags/events', JSON.stringify({ sentAt, dropped: lost, events }));
    if (answer.kind === 'failed') return answer;
    if (answer.kind === 'done') {
      this.lost -= lost;
      this.queue = this.queue.filter((queued) => !batch.includes(queued));
      return null;
    }
    // The same events would be refused again.
    this.lost += this.drop((queued) => batch.includes(queued));
    return answer;
  }
}
