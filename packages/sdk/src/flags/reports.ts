import { elapsedSince, moment, timeOfDay, type Moment } from './clock';
import { FlagsError, type ReportAnswer, type ReportFailure, type ReportPath } from './delivery';
import type { FlagContext } from './evaluate';
import { isRecord } from './json';
import { REQUEST_MS, type FlagReading, type ReadOptions } from './source';
import { FLAG_LIMITS, FLAG_UNIT_KINDS, isEncodable, type FlagUnitKind } from './wire';

/** Events that one request can hold. */
const MAX_BATCH = 100;
/**
 * Events of experiments that wait at most. One that comes on top is lost, so that an outage of the API cannot fill the
 * memory. Requests take their places only while those are free, except for one batch that is being sent.
 */
const MAX_QUEUED = 1_000;
/** How long events wait for others. A request to the app must not lead to one to the API each time. */
const DELAY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
const MAX_RETRY_AFTER_SECONDS = 300;
/** An event that could not be sent for this long is lost. */
const GIVE_UP_MS = 10 * 60_000;
/** The API counts no request that is older. */
const GIVE_UP_REQUEST_MS = 3 * 60_000;
/**
 * Requests that a process chooses for each flag in this time. The health checks compare shares, so a busy process does
 * not have to send all of its requests a second time.
 */
const REQUESTS_AT_ONCE = 100;
const REQUESTS_MS = 10_000;
/** While so many events wait, no request is reported. Those that wait are given up when an experiment needs the room. */
const MAX_QUEUED_REQUESTS = 500;
/** How long an exposure that was reported is not reported again. Only the first one of a unit counts anyway. */
const KNOWN_MS = 10 * 60_000;
/** The same for one that the API left out, for example because the refusal after a withdrawal still held. */
const LEFT_OUT_MS = 60_000;
const MAX_KNOWN = 10_000;
/** A process can be kept awake for a retry that is this close, but not longer. That costs money. */
const AWAKE_MS = 10_000;

/**
 * Who saw which variation of which percentage. It exists only for a decision that can count in an experiment. It can be
 * stored as JSON and reported later. It names the user or organization, so do not give it to anybody else.
 */
export interface FlagReceipt {
  /** ID of the environment whose rules decided. Nobody else gets the report. */
  readonly environment: string;
  readonly flag: string;
  readonly unit: { readonly kind: FlagUnitKind; readonly id: string };
  readonly epoch: number;
  readonly allocation: string;
  readonly variation: string;
}

/**
 * Who saw that something happened: `server` for your own code, and `client` for what a browser or an app told it, which
 * anybody can make up. An experiment counts only `server`, unless it was started for `client`. Then it counts both.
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
   * Your own ID of what happened, for example of the order. Leave out names and email addresses. If you can report it
   * more than once, also pass `at` with the time when it happened. Otherwise the last report makes it look later than it
   * was.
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

/** What a percentage gave a request, for the health checks of the flag. It names nobody. */
export interface RequestReport {
  readonly kind: 'request';
  /** ID that Gigadrive gave the request, by which the API finds how it went. */
  readonly id: string;
  readonly flag: string;
  readonly epoch: number;
  readonly allocation: string;
  readonly basisPoints: number;
  readonly variation: string;
}

/** What the API takes reports about at the moment. */
export interface FlagReporting {
  readonly allocations: ReadonlySet<string>;
  readonly metrics: ReadonlySet<string>;
  /** Keys of the flags with health checks. */
  readonly requests: ReadonlySet<string>;
}

/** What the API takes for an environment. Null means nothing. */
interface Taken {
  readonly reporting: FlagReporting | null;
  readonly environment: string;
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
  post(path: ReportPath, bodyOf: () => string | null): Promise<ReportAnswer>;
}

interface Queued {
  readonly report: FlagReport;
  readonly since: Moment;
  /** What it is known by, see `knownKey`. */
  readonly key: string | null;
  /** How long the same exposure is not reported again. */
  knownMs: number;
}

/** How many requests of a flag were taken since when. */
interface Sample {
  readonly from: Moment;
  size: number;
}

/**
 * The place of a request in the queue. It has one before anything is decided, and everything that can happen to its
 * report depends on the place alone. A default is decided faster than another variation. If the report came to the queue
 * after the decision, one of the two would be left out, sent or given up more often than the other.
 */
interface RequestPlace {
  readonly since: Moment;
  readonly flag: string;
  /** Null when the decision turned out to have nothing to report. */
  readonly report: Promise<RequestReport | null>;
  readonly settle: (report: RequestReport | null) => void;
}

/** The decisions about one request and flag. */
interface RequestDecisions {
  readonly since: Moment;
  /** The place that the decisions which are being made have together. */
  place: RequestPlace | null;
  /**
   * What each one has to report, in the order in which they began, and `undefined` for one that is being made. It is
   * empty when none is.
   */
  readonly reports: (RequestReport | null | undefined)[];
  /** Once one is reported, or there was no place in the queue for one. */
  isDone: boolean;
}

const isOver = (from: Moment, ms: number): boolean => (elapsedSince(from) ?? ms) >= ms;

const placeOf = (flag: string): RequestPlace => {
  let settle: RequestPlace['settle'] = () => {};
  const report = new Promise<RequestReport | null>((resolve) => {
    settle = resolve;
  });
  return { since: moment(), flag, report, settle };
};

interface Pause {
  readonly from: Moment;
  readonly delayMs: number;
}

/** The next request. */
interface Scheduled extends Pause {
  readonly timer: ReturnType<typeof setTimeout>;
  /** Its time came while another request was under way, so it follows that one. */
  isDue: boolean;
  /** Of whoever the platform waits for, or of whoever came first. */
  handlers: ReportHandlers;
  /** Resolves after it. */
  readonly work: Promise<void>;
  readonly over: () => void;
  /** Whether the platform waits for it. */
  isAwaited: boolean;
}

const remaining = ({ from, delayMs }: Pause): number => delayMs - (elapsedSince(from) ?? delayMs);

const isListed = (report: FlagReport, { allocations, metrics }: FlagReporting): boolean =>
  report.kind === 'exposure' ? allocations.has(report.allocation) : metrics.has(report.metric);

const isAbout = (report: FlagReport, units: NonNullable<FlagContext['units']>): boolean =>
  report.kind === 'exposure'
    ? units[report.unit.kind] === report.unit.id
    : FLAG_UNIT_KINDS.some((kind) => units[kind] !== undefined && units[kind] === report.units[kind]);

/** An event as the API takes it. It knows the environment from the credential. */
const sentPart = (report: FlagReport): object => {
  if (report.kind === 'conversion') return report;
  const { kind, at, source, flag, unit, epoch, allocation, variation } = report;
  return { kind, at, source, flag, unit, epoch, allocation, variation };
};

/**
 * What makes two exposures the same. Null for the others, whose ID says it. One from a while ago is only the same as
 * another one at that time: it can be too old to count, and must not keep back one that does.
 */
const knownKey = (report: FlagReport): string | null =>
  report.kind === 'exposure'
    ? JSON.stringify([
        timeOfDay() - report.at > DELAY_MS ? report.at : null,
        report.environment,
        report.flag,
        report.epoch,
        report.allocation,
        // The API does not count one that nobody drew.
        report.variation,
        report.unit.kind,
        report.unit.id,
        report.source,
      ])
    : null;

/** What an object itself says about units. Like for a decision, it is not about whoever it only inherits. */
export const ownUnits = (units: NonNullable<FlagContext['units']>): NonNullable<FlagContext['units']> =>
  Object.fromEntries(
    FLAG_UNIT_KINDS.filter((kind) => Object.hasOwn(units, kind))
      .map((kind) => [kind, units[kind]] as const)
      .filter(([, id]) => id !== undefined)
  );

/** Whether it can be an ID in a report. */
export const isReportId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && isEncodable(value, FLAG_LIMITS.idBytes);

const isOneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  values.some((other) => other === value);
/**
 * Whether it looks like the IDs that Gigadrive gives to requests, UUIDs of version 7. Another server or proxy can use the
 * same header for something else.
 */
export const isRequestId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
/** When a request began, in Unix milliseconds. Its ID starts with that. */
const startOf = (id: string): number => Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
/** The keys that the API gives to flags. */
const isFlagKey = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,99}$/.test(value);
const isCount = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;

/** When something happened and who says so, or null when the API would refuse it, and all other events with it. */
export const reportOrigin = ({
  at,
  source = 'server',
}: ExposureOptions): { readonly at: number; readonly source: FlagReportSource } | null => {
  // By the clock of this process, like the time of sending. The API corrects both by how wrong that one is.
  const time = Math.floor(at === undefined ? timeOfDay() : Number(at));
  const isValid = isCount(time, 0, Number.MAX_SAFE_INTEGER) && isOneOf(['server', 'client'], source);
  return isValid ? { at: time, source } : null;
};

/** A copy with nothing but what is needed, or null. A receipt can come from anywhere, and hold more than it needs. */
export const readReceipt = ({
  environment,
  flag,
  unit,
  epoch,
  allocation,
  variation,
}: FlagReceipt): FlagReceipt | null => {
  // It can have been stored as JSON and be damaged since.
  const { kind, id } = isRecord(unit) ? unit : { kind: 'user' as const, id: '' };
  const isValid =
    isFlagKey(flag) &&
    isOneOf(FLAG_UNIT_KINDS, kind) &&
    isCount(epoch, 1, 2_147_483_647) &&
    [environment, id, allocation, variation].every(isReportId);
  return isValid ? { environment, flag, unit: { kind, id }, epoch, allocation, variation } : null;
};

/**
 * Reports that wait for the next request, for one credential. Nothing here is waited for by a decision, and nothing
 * rejects. What cannot be sent is tried again for some minutes and then counted as lost.
 */
export class FlagReports {
  /** What waits for experiments. */
  private queue: readonly Queued[] = [];
  /** What waits for the health checks, in the order in which the decisions began. */
  private requests: readonly RequestPlace[] = [];
  /** Those of them that are being sent. */
  private taken: readonly RequestPlace[] = [];
  private lost = 0;
  /** The earliest exposures that were reported lately, in the order in which they came. */
  private readonly known = new Map<string, Queued>();
  private next: Scheduled | null = null;
  /** Until when the API wants no request. */
  private pause: Pause | null = null;
  /** The request that is under way, and whether everything arrived. */
  private sending: Promise<boolean> | null = null;
  private failures = 0;
  /** The running sample of each flag. */
  private readonly samples = new Map<string, Sample>();
  /** The requests in the samples, for as long as the API takes reports about them, in the order in which they came. */
  private readonly sampled = new Map<string, RequestDecisions>();
  /** When the latest request that was left out began, by flag, and when it asked. */
  private readonly refused = new Map<string, { readonly start: number; readonly at: Moment }>();

  constructor(private readonly sender: Sender) {}

  get isEmpty(): boolean {
    return this.queue.length === 0 && this.requests.length === 0;
  }

  /** Whether there is enough for a full request. */
  private get isBatchFull(): boolean {
    return this.queue.length >= MAX_BATCH || this.requests.length >= MAX_BATCH;
  }

  add(report: FlagReport, handlers: ReportHandlers): void {
    const reporting = this.sender.freshReporting;
    if (reporting === null || (reporting && !isListed(report, reporting))) return;
    const key = knownKey(report);
    if (key !== null && this.isKnown(key, report.at)) return;
    if (this.queue.length >= MAX_QUEUED) {
      this.lost++;
      return;
    }
    if (this.queue.length + this.requests.length >= MAX_QUEUED) this.dropRequests();
    const queued = { report, since: moment(), key, knownMs: KNOWN_MS };
    if (key !== null) {
      // Setting it alone would leave it at the place of the one before.
      this.known.delete(key);
      this.known.set(key, queued);
    }
    this.queue = [...this.queue, queued];
    this.sendSoon(handlers);
  }

  private sendSoon(handlers: ReportHandlers): void {
    this.schedule(DELAY_MS, handlers);
    // There is nothing to wait for with a full request, unless the last one failed.
    if (this.isBatchFull && this.failures === 0 && this.sending === null) void this.send(handlers);
  }

  /** Sends what waits now. It tries once, and not while the API wants no request. */
  async flush(handlers: ReportHandlers): Promise<void> {
    // A request that is under way can have started before the last event came.
    if (this.sending && !(await this.sending)) return;
    if (this.pause === null || remaining(this.pause) <= 0) await this.send(handlers);
  }

  /** Forgets everything about these units that was not sent. */
  forget(units: NonNullable<FlagContext['units']>): void {
    this.queue = this.queue.filter(({ report }) => !isAbout(report, units));
    // Whoever agrees again later is reported again.
    for (const [key, { report }] of this.known) if (isAbout(report, units)) this.known.delete(key);
  }

  /** Whether nothing new is in an exposure. An earlier one is new, because outcomes count from the first one on. */
  private isKnown(key: string, at: number): boolean {
    for (const [oldest, { since }] of this.known) {
      if (this.known.size < MAX_KNOWN && (elapsedSince(since) ?? KNOWN_MS) < KNOWN_MS) break;
      this.known.delete(oldest);
    }
    const known = this.known.get(key);
    return known !== undefined && known.report.at <= at && (elapsedSince(known.since) ?? KNOWN_MS) < known.knownMs;
  }

  /**
   * Hears that a percentage is about to decide for a request, and takes the request into the sample while it is one of
   * the first ones. That happens before the decision and whatever comes of it, because otherwise requests with one
   * variation would be in the sample more often. Returns what takes the report, or null for a decision that turned out
   * to have none. Returns null itself when the request is reported already, is not in the sample, or found no place in the queue.
   * That is no loss.
   */
  decides(flag: string, id: string, handlers: ReportHandlers): ((report: RequestReport | null) => void) | null {
    // Several readers can be about the same request, for example of a layout and a page.
    const decisions = this.sampled.get(id + flag) ?? this.sample(flag, id);
    if (!decisions || decisions.isDone) return null;
    if (!decisions.place && this.isFull) {
      // Asking again must not help either, because not every variation is decided equally fast.
      decisions.isDone = true;
      return null;
    }
    const { reports } = decisions;
    const index = reports.push(undefined) - 1;
    if (!decisions.place) {
      decisions.place = placeOf(flag);
      this.requests = [...this.requests, decisions.place];
      this.sendSoon(handlers);
    }
    return (report) => {
      if (decisions.isDone) return;
      reports[index] = report;
      // A request can be in one group only, so the first decision counts, unless it turns out to have no report.
      const first = reports.find((one) => one !== null);
      if (!first && reports.includes(undefined)) return;
      decisions.place?.settle(first ?? null);
      // Without a report, another decision can still follow, for example one of the page with a fallback that fits.
      decisions.place = null;
      decisions.isDone = first !== undefined;
      reports.length = 0;
    };
  }

  /**
   * Makes room for experiments. All requests go at once, and none of them comes back. Only those stay that are being
   * sent.
   */
  private dropRequests(): void {
    const { taken } = this;
    const kept = this.requests.filter((place) => taken.includes(place));
    if (kept.length === this.requests.length) return;
    this.requests = kept;
    this.endDecisions(({ place }) => !place || !taken.includes(place));
  }

  /** Takes requests out of the queue, also those that are still being decided. */
  private removeRequests(isRemoved: (place: RequestPlace) => boolean): void {
    const removed = this.requests.filter(isRemoved);
    if (removed.length === 0) return;
    this.requests = this.requests.filter((place) => !removed.includes(place));
    this.endDecisions(({ place }) => place !== null && removed.includes(place));
  }

  /** Makes sure that nothing more is reported about these requests. */
  private endDecisions(isEnded: (decisions: RequestDecisions) => boolean): void {
    for (const decisions of this.sampled.values()) {
      if (!isEnded(decisions)) continue;
      decisions.place = null;
      decisions.reports.length = 0;
      decisions.isDone = true;
    }
  }

  /** Whether the queue has no place for another request. */
  private get isFull(): boolean {
    return this.queue.length + this.requests.length >= MAX_QUEUED_REQUESTS;
  }

  /** Takes a request into the sample that nothing was decided for yet, or returns null. */
  private sample(flag: string, id: string): RequestDecisions | null {
    const start = startOf(id);
    const refused = this.refused.get(flag);
    // One that began before the last one that was left out is left out too, also when it asks for the first time.
    // Otherwise those that take longer would have more chances, for example when a layout and a page ask one after the
    // other. Only IDs are compared, because the clock here can be another one than the clock of whoever gave them.
    if (refused && start <= refused.start && !isOver(refused.at, GIVE_UP_REQUEST_MS)) return null;
    for (const [known, { from }] of this.samples) if (isOver(from, REQUESTS_MS)) this.samples.delete(known);
    const running = this.samples.get(flag) ?? { from: moment(), size: 0 };
    if (running.size >= REQUESTS_AT_ONCE || this.isFull) {
      this.refuse(flag, start);
      return null;
    }
    this.samples.set(flag, running);
    running.size++;
    for (const [known, { since }] of this.sampled) {
      const isOld = isOver(since, GIVE_UP_REQUEST_MS);
      if (!isOld && this.sampled.size < MAX_KNOWN) break;
      // Nobody knows any more whether it is reported.
      if (!isOld) this.refuse(known.slice(id.length), startOf(known));
      this.sampled.delete(known);
    }
    const decisions: RequestDecisions = { since: moment(), place: null, reports: [], isDone: false };
    this.sampled.set(id + flag, decisions);
    return decisions;
  }

  /** Remembers the latest request that was left out, for as long as the API takes reports about it. */
  private refuse(flag: string, start: number): void {
    for (const [known, { at }] of this.refused) {
      if (isOver(at, GIVE_UP_REQUEST_MS)) this.refused.delete(known);
    }
    this.refused.set(flag, { start: Math.max(start, this.refused.get(flag)?.start ?? 0), at: moment() });
  }

  /** Gives events up. */
  private lose(isLost: (queued: Queued) => boolean): void {
    this.lost += this.drop(isLost).length;
  }

  /** Takes events away that were not reported, so that they can be reported later. */
  private drop(isDropped: (queued: Queued) => boolean): readonly Queued[] {
    const dropped = this.queue.filter(isDropped);
    this.queue = this.queue.filter((queued) => !dropped.includes(queued));
    for (const queued of dropped) {
      // An earlier one can have taken its place.
      if (queued.key !== null && this.known.get(queued.key) === queued) this.known.delete(queued.key);
    }
    return dropped;
  }

  /** Plans the next request, or keeps the one that is planned. An event in the meantime must not make it earlier. */
  private schedule(delayMs: number, handlers: ReportHandlers, isRetry = false): void {
    this.next ??= this.plan(Math.max(delayMs, this.pause ? remaining(this.pause) : 0), handlers);
    const { next } = this;
    // Nobody stays awake for a retry alone. A process that goes on does it by itself. When another event comes shortly
    // before it, the platform waits for both, because it can be the last one for a long time.
    if (!next.isAwaited && !isRetry && remaining(next) <= AWAKE_MS && handlers.background(next.work)) {
      next.isAwaited = true;
      next.handlers = handlers;
    }
    if (!next.isAwaited) (next.timer as { unref?: () => void }).unref?.();
  }

  private plan(delayMs: number, handlers: ReportHandlers): Scheduled {
    let over = () => {};
    const work = new Promise<void>((resolve) => {
      over = resolve;
    });
    const timer = setTimeout(() => {
      next.isDue = true;
      void this.send(next.handlers);
    }, delayMs);
    const next: Scheduled = { from: moment(), delayMs, timer, isDue: false, handlers, work, over, isAwaited: false };
    return next;
  }

  /** Takes the planned request away, because one is made now or because it has to wait longer. */
  private unschedule(): Scheduled | null {
    const { next } = this;
    this.next = null;
    clearTimeout(next?.timer);
    return next;
  }

  private send(handlers: ReportHandlers): Promise<boolean> {
    // What came during a request is not in it, so the planned one stays until that is over.
    if (this.sending) return this.sending;
    const next = this.unschedule();
    this.sending = this.sendAll(handlers.onResult).then((retryMs) => {
      this.sending = null;
      this.goOn(retryMs, handlers);
      return retryMs === null;
    });
    if (next) void this.sending.then(next.over);
    return this.sending;
  }

  /** Plans the request after one that is over, for what failed or came meanwhile. */
  private goOn(retryMs: number | null, handlers: ReportHandlers): void {
    const isFull = this.isBatchFull;
    // An event that came during the request has planned the next one, which can be too soon or too late now.
    const isInTime = this.next !== null && !this.next.isDue && !isFull && retryMs === null;
    if (isInTime && !this.isEmpty) return;
    const planned = this.unschedule();
    if (this.isEmpty) return planned?.over();
    const isNow = isFull || planned?.isDue;
    this.schedule(retryMs ?? (isNow ? 0 : DELAY_MS), planned?.handlers ?? handlers, true);
    const { next } = this;
    if (!planned || !next) return;
    // Whoever waits for the events that came meanwhile waits for the request that has them, unless it is far away.
    if (remaining(next) > AWAKE_MS) return planned.over();
    void next.work.then(planned.over);
    next.isAwaited = planned.isAwaited;
    if (next.isAwaited) (next.timer as { ref?: () => void }).ref?.();
  }

  /** Sends everything that waits at the start. Returns how long to wait after a failure, or null when there was none. */
  private async sendAll(onResult: ReportHandlers['onResult']): Promise<number | null> {
    this.pause = null;
    // Experiments go first and alone, so that a refused report of a request does not take their events with it. How
    // many batches there are is fixed here. Otherwise requests would never get their turn while new events come.
    const batchesOf = ({ length }: readonly unknown[], send: () => Promise<ReportFailure | null | undefined>) =>
      Array.from({ length: Math.ceil(length / MAX_BATCH) }, () => send);
    const batches = [
      ...batchesOf(this.queue, () => this.sendEvents()),
      ...batchesOf(this.requests, () => this.sendRequests()),
    ];
    for (const sendBatch of batches) {
      this.lose(({ since }) => isOver(since, GIVE_UP_MS));
      this.removeRequests(({ since }) => isOver(since, GIVE_UP_REQUEST_MS));
      const failure = await sendBatch();
      // Nobody asked the API, so nothing is known about it.
      if (failure === undefined) continue;
      onResult(failure?.error ?? null);
      if (failure) {
        const backoff = Math.min(DELAY_MS * 2 ** ++this.failures, MAX_RETRY_MS);
        const retryAfter = Math.min(failure.retryAfterSeconds ?? 0, MAX_RETRY_AFTER_SECONDS) * 1_000;
        if (retryAfter > 0) this.pause = { from: moment(), delayMs: retryAfter };
        // Random, so that processes that failed together do not come back together.
        return retryAfter + backoff / 2 + (Math.random() * backoff) / 2;
      }
      this.failures = 0;
    }
    return null;
  }

  /** Asks what the API takes now, and for which environment. */
  private async readReporting(): Promise<Taken | ReportFailure> {
    // A process that only reports has no rules yet, and an experiment can have started since the last decision.
    const { rules, error } = await this.sender.read({
      timeoutMs: REQUEST_MS,
      background: () => false,
      isFreshNeeded: true,
    });
    if (rules === null || error) return { error: error ?? new FlagsError('unavailable') };
    const { reporting, snapshot } = rules;
    if (reporting === undefined) return { error: new FlagsError('unavailable') };
    return { reporting, environment: snapshot.scope };
  }

  /** Forgets what the API does not take. Whoever chooses a batch does this right before, because more can have come. */
  private dropOthers({ reporting, environment }: Taken): void {
    // A receipt can come from another environment, and whom that decided for is not the business of this one.
    const isElsewhere = (report: FlagReport) => report.kind === 'exposure' && report.environment !== environment;
    this.drop(({ report }) => reporting === null || !isListed(report, reporting) || isElsewhere(report));
    this.removeRequests(({ flag }) => !reporting?.requests.has(flag));
  }

  /** Sends what `eventsOf` returns right before it, together with how many events are lost. */
  private async post(eventsOf: () => readonly object[]): Promise<ReportAnswer> {
    const { lost } = this;
    let isSent = false;
    const answer = await this.sender.post('/flags/events', () => {
      const events = eventsOf();
      isSent = events.length > 0;
      // The API takes whole milliseconds only.
      const sentAt = Math.floor(timeOfDay());
      return isSent ? JSON.stringify({ sentAt, dropped: lost, events }) : null;
    });
    // Without an event there was no request that said how many are lost.
    if (answer.kind === 'done' && isSent) this.lost -= lost;
    return answer;
  }

  /** Sends one batch for experiments. */
  private async sendEvents(): Promise<ReportFailure | null> {
    const taken = await this.readReporting();
    if ('error' in taken) return taken;
    this.dropOthers(taken);
    const batch = this.queue.slice(0, MAX_BATCH);
    if (batch.length === 0) return null;
    // Somebody can withdraw their consent until then.
    const answer = await this.post(() =>
      batch.filter((queued) => this.queue.includes(queued)).map(({ report }) => sentPart(report))
    );
    if (answer.kind === 'failed') return answer;
    if (answer.kind === 'done') {
      this.queue = this.queue.filter((queued) => !batch.includes(queued));
      // It does not say which events it left out.
      if (answer.isRepeatable) for (const queued of batch) queued.knownMs = LEFT_OUT_MS;
      return null;
    }
    // The same events would be refused again.
    this.lose((queued) => batch.includes(queued));
    return answer;
  }

  /**
   * Sends one batch for the health checks. It is chosen by the places, and then waits until all of it is decided. Returns
   * `undefined` when there was nothing to report.
   */
  private async sendRequests(): Promise<ReportFailure | null | undefined> {
    const batch = this.requests.slice(0, MAX_BATCH);
    this.taken = batch;
    try {
      const reports = await this.reportsOf(batch);
      if (reports.length > 0) {
        const taken = await this.readReporting();
        if ('error' in taken) return taken;
        this.dropOthers(taken);
        const answer = await this.post(() => reports.filter(({ flag }) => taken.reporting?.requests.has(flag)));
        if (answer.kind === 'failed') return answer;
        this.requests = this.requests.filter((place) => !batch.includes(place));
        // The same ones would be refused again. That is no loss for experiments.
        return answer.kind === 'done' ? null : answer;
      }
      this.requests = this.requests.filter((place) => !batch.includes(place));
      return undefined;
    } finally {
      this.taken = [];
    }
  }

  /** What these requests have to report, or nothing when one of them is never decided. The others must not wait for it. */
  private async reportsOf(batch: readonly RequestPlace[]): Promise<readonly RequestReport[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<readonly null[]>((resolve) => {
      timer = setTimeout(() => {
        this.endDecisions(({ place }) => place !== null && batch.includes(place));
        resolve([]);
      }, REQUEST_MS);
    });
    const reports = await Promise.race([Promise.all(batch.map(({ report }) => report)), tooLong]);
    clearTimeout(timer);
    return reports.filter((report): report is RequestReport => report !== null);
  }
}
