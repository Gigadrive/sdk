import type { ApplicationLogEntry, ListApplicationLogsQuery } from '@gigadrive/sdk';
import { Console, Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import { InvalidLogsOptionsError } from '../../errors';
import { printable, printableJson } from '../../lib/terminal';
import { ApiClientService } from '../../services/api-client';
import { ProjectLinkService } from '../../services/project-link';
import { resolveEnvironment } from '../env';

const MAX_SINCE_MINUTES = 30 * 24 * 60;
const SINCE_UNITS = { m: 1, h: 60, d: 24 * 60 } as const;

/** The logs flags, as the parser hands them over. */
export interface LogsFlags {
  readonly since: Option.Option<string>;
  readonly limit: number;
  readonly kind: 'all' | 'request' | 'runtime';
  readonly stream: Option.Option<'stdout' | 'stderr'>;
  readonly status: Option.Option<string>;
  readonly method: Option.Option<string>;
  readonly path: Option.Option<string>;
  readonly search: Option.Option<string>;
  readonly deployment: Option.Option<string>;
  readonly cursor: Option.Option<string>;
}

/**
 * Turns the flags into the API's filters: `--since 2h` becomes minutes, `--status 5xx` a status
 * family and `--status 404` an exact code. Fails on a value the API would refuse, with the reason.
 */
export const logsQueryFromFlags = (flags: LogsFlags) =>
  Effect.gen(function* () {
    const query: ListApplicationLogsQuery = { limit: flags.limit };
    if (flags.limit < 1 || flags.limit > 200) {
      return yield* new InvalidLogsOptionsError({ message: '--limit must be between 1 and 200.' });
    }
    if (flags.kind !== 'all') query.kind = flags.kind;
    if (Option.isSome(flags.since)) {
      const match = /^(\d+)([mhd]?)$/.exec(flags.since.value.trim());
      const unit = (match?.[2] || 'm') as keyof typeof SINCE_UNITS;
      const minutes = match ? Number(match[1]) * SINCE_UNITS[unit] : NaN;
      if (!(minutes >= 1 && minutes <= MAX_SINCE_MINUTES)) {
        return yield* new InvalidLogsOptionsError({
          message: '--since takes minutes, hours or days up to 30 days, such as 15m, 2h or 7d.',
        });
      }
      query.sinceMinutes = minutes;
    }
    if (Option.isSome(flags.stream)) query.streams = [flags.stream.value];
    if (Option.isSome(flags.status)) {
      const value = flags.status.value.trim().toLowerCase();
      const family = /^([2-5])xx$/.exec(value);
      if (family) {
        query.statusFamilies = [Number(family[1]) as 2 | 3 | 4 | 5];
      } else if (/^[1-5]\d\d$/.test(value)) {
        query.status = Number(value);
      } else {
        return yield* new InvalidLogsOptionsError({
          message: '--status takes a status code such as 404, or a family such as 5xx.',
        });
      }
    }
    if (Option.isSome(flags.method)) query.methods = [flags.method.value.toUpperCase()];
    if (Option.isSome(flags.path)) query.pathPrefix = flags.path.value;
    if (Option.isSome(flags.search)) query.search = flags.search.value;
    if (Option.isSome(flags.deployment)) query.deploymentId = flags.deployment.value;
    if (Option.isSome(flags.cursor)) query.cursor = flags.cursor.value;
    return query;
  });

const timestamp = (iso: string) => iso.slice(0, 19).replace('T', ' ');

/** One line per feed entry: a request with its status and duration, or a runtime line with its stream. */
export const formatLogEntry = (entry: ApplicationLogEntry): string => {
  if (entry.kind === 'runtime') {
    const origin = entry.source ?? entry.deploymentFunction?.name ?? entry.deploymentFunction?.path;
    return `${timestamp(entry.occurredAt)}  ${entry.stream.padEnd(6)}  ${origin ? `[${origin}] ` : ''}${entry.message.trimEnd()}`;
  }
  const { request, response, metrics } = entry.request;
  const duration = metrics.durationMs === null ? '' : `  ${Math.round(metrics.durationMs)}ms`;
  const { count, stderrCount, latest } = entry.messages;
  const logs =
    count === 0
      ? ''
      : `  (${count} log line${count === 1 ? '' : 's'}${stderrCount > 0 ? `, ${stderrCount} stderr` : ''}${latest ? `; latest ${latest.stream}: ${latest.message.trimEnd()}` : ''})`;
  return `${timestamp(entry.occurredAt)}  ${request.method.padEnd(6)}  ${String(response.status ?? '-')}  ${request.hostname}${request.path}${duration}${logs}`;
};

/** Reads one page of the activity feed and prints it oldest first, so the newest entry ends up last. */
export const showLogs = (input: {
  readonly applicationId: string;
  readonly environment: Option.Option<string>;
  readonly json: boolean;
  readonly flags: LogsFlags;
}) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const query = yield* logsQueryFromFlags(input.flags);
    if (Option.isSome(input.environment)) {
      query.environmentId = (yield* resolveEnvironment(input.applicationId, input.environment.value)).id;
    }
    const page = yield* apiClient.request((client) => client.applications.logs.list(input.applicationId, query));
    if (input.json) return yield* Console.log(printableJson(page));
    if (page.items.length === 0) return yield* Console.log('No log entries match.');
    for (const entry of [...page.items].reverse()) yield* Console.log(printable(formatLogEntry(entry)));
    if (page.nextCursor !== null) {
      yield* Console.error(`Older entries: gigadrive logs --cursor ${page.nextCursor} (with the same filters)`);
    }
  });

/** Prints what went wrong while keeping the typed error, so the command still exits non-zero. */
const reportErrors = <A, E extends { readonly _tag: string; readonly message: string }, R>(
  self: Effect.Effect<A, E, R>
) =>
  Effect.tapError(self, (error) =>
    Console.error(
      error._tag === 'NotAuthenticatedError'
        ? 'You are not logged in. Run "gigadrive login" to authenticate.'
        : error._tag === 'ApiRequestError'
          ? `Failed to read logs: ${error.message}`
          : error.message
    )
  );

/** `gigadrive logs` — recent requests and runtime output (stdout/stderr) of the linked application. */
export const logsCommand = Command.make(
  'logs',
  {
    app: Flag.String('app').pipe(
      Flag.withAlias('a'),
      Flag.withDescription('Read this application (overrides the linked application)'),
      Flag.optional
    ),
    environment: Flag.String('env').pipe(
      Flag.withAlias('e'),
      Flag.withDescription('Only this environment, by name, slug or ID'),
      Flag.optional
    ),
    since: Flag.String('since').pipe(
      Flag.withDescription('Only the last 15m, 2h, 7d, ... (default: everything, or 24h with any filter)'),
      Flag.optional
    ),
    limit: Flag.Int('limit').pipe(
      Flag.withAlias('n'),
      Flag.withDescription('Entries to show, 1 to 200 (default: 50)'),
      Flag.withDefault(50)
    ),
    kind: Flag.Literals('kind', ['all', 'request', 'runtime'] as const).pipe(
      Flag.withDescription('request for routed requests, runtime for stdout/stderr lines (default: all)'),
      Flag.withDefault('all' as const)
    ),
    stream: Flag.Literals('stream', ['stdout', 'stderr'] as const).pipe(
      Flag.withDescription('Only runtime lines, and requests with output, on this stream'),
      Flag.optional
    ),
    status: Flag.String('status').pipe(
      Flag.withDescription('Only requests with this status code (404) or family (5xx)'),
      Flag.optional
    ),
    method: Flag.String('method').pipe(Flag.withDescription('Only requests with this HTTP method'), Flag.optional),
    path: Flag.String('path').pipe(Flag.withDescription('Only requests whose path starts with this'), Flag.optional),
    search: Flag.String('search').pipe(
      Flag.withDescription('Only entries whose path or log message contains this text'),
      Flag.optional
    ),
    deployment: Flag.String('deployment').pipe(
      Flag.withDescription('Only entries served by this deployment ID'),
      Flag.optional
    ),
    cursor: Flag.String('cursor').pipe(
      Flag.withDescription('Continue with older entries from a previous page'),
      Flag.optional
    ),
    json: Flag.Boolean('json').pipe(Flag.withDescription('Print the page as JSON'), Flag.withDefault(false)),
  },
  ({ app, environment, json, ...flags }) =>
    Effect.gen(function* () {
      const applicationId = yield* Option.match(app, {
        onSome: (value) => Effect.succeed(value),
        onNone: () =>
          ProjectLinkService.use((projectLink) => projectLink.resolve(process.cwd())).pipe(
            Effect.map((link) => link.applicationId)
          ),
      });
      yield* showLogs({ applicationId, environment, json, flags });
    }).pipe(reportErrors)
).pipe(Command.withDescription('Recent requests and runtime output (stdout/stderr) of the linked application'));
