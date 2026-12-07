import type { NetworkRequestSummary } from './application-requests';
import { BaseResource } from './base-resource';

/** The output stream a runtime log line was written to. */
export type RuntimeLogStream = 'stdout' | 'stderr';

/** A routed request in the activity feed, with a summary of the runtime output it produced. */
export interface ApplicationRequestLogEntry {
  kind: 'request';
  /** The request record ID, accepted by `client.applications.requests.get`. */
  id: string;
  /** ISO 8601 time the request started. */
  occurredAt: string;
  request: NetworkRequestSummary;
  /** Runtime output correlated with the request. */
  messages: {
    /** Lines the request logged. */
    count: number;
    /** How many of them went to stderr. */
    stderrCount: number;
    /** The most recent line, or `null` when the request logged nothing. */
    latest: {
      message: string;
      stream: RuntimeLogStream;
      loggedAt: string;
      /** `runtime` for the function's output, `platform` for a platform event. */
      source: 'runtime' | 'platform';
      /** The sidecar that wrote the line, or `null` for the function's own process. */
      sidecar: string | null;
      code: string | null;
    } | null;
  };
}

/** A runtime stdout/stderr line that is not tied to a routed request. */
export interface ApplicationRuntimeLogEntry {
  kind: 'runtime';
  id: string;
  /** ISO 8601 time the line was logged. */
  occurredAt: string;
  stream: RuntimeLogStream;
  message: string;
  networkRequestId: string | null;
  /** The sidecar that wrote the line, or `null` for the function's own process. */
  source: string | null;
  deploymentFunction: { id: string; name: string; path: string } | null;
}

/** One entry of an application's activity feed. */
export type ApplicationLogEntry = ApplicationRequestLogEntry | ApplicationRuntimeLogEntry;

/** A newest-first page of the activity feed. */
export interface ApplicationLogPage {
  items: ApplicationLogEntry[];
  /** Cursor for the next (older) page, or `null` when there is none. */
  nextCursor: string | null;
}

/**
 * Filters for {@link ApplicationLogsResource.list}. Any filter limits the read to
 * the last 24 hours unless {@link sinceMinutes} says otherwise; `search`,
 * `streams` and `kind: 'runtime'` always read at most the last 24 hours.
 */
export interface ListApplicationLogsQuery {
  /** Opaque `nextCursor` from a previous page, to read older entries. */
  cursor?: string;
  /** Page size, 1 to 200. Defaults to 50. */
  limit?: number;
  /** `all` (default), `request` for routed requests, or `runtime` for stdout/stderr lines. */
  kind?: 'all' | 'request' | 'runtime';
  /** Only entries from the last N minutes, 1 to 43,200. */
  sinceMinutes?: number;
  /** Only entries from this environment UUID. */
  environmentId?: string;
  /** Case-insensitive substring match on paths and log messages. */
  search?: string;
  /** Runtime streams to keep. */
  streams?: RuntimeLogStream[];
  /** Runtime processes to keep: sidecar names, or `_function` for the function's own process. */
  sources?: string[];
  deploymentId?: string;
  deploymentFunctionId?: string;
  deploymentAssetId?: string;
  storageBucketId?: string;
  storageObjectId?: string;
  /** HTTP methods, such as `GET`. */
  methods?: string[];
  /** Exact HTTP status code. */
  status?: number;
  /** Status families: `2`, `3`, `4` or `5`. */
  statusFamilies?: Array<2 | 3 | 4 | 5>;
  /** Exact request hostname. */
  hostname?: string;
  /** Request path prefix. */
  pathPrefix?: string;
  /** ISO 3166-1 alpha-2 client country. */
  country?: string;
  region?: string;
  edgeLocation?: string;
  cacheStatuses?: Array<'hit' | 'miss' | 'bypass' | 'revalidated' | 'stale' | 'updating'>;
  cacheHit?: boolean;
}

/**
 * Read an application's activity feed: routed requests with their correlated
 * runtime output, and standalone runtime stdout/stderr lines. Accessed via
 * `client.applications.logs`. Requires the `network:requests:read` scope.
 *
 * @example
 * ```ts
 * // The latest errors written to stderr in the last hour
 * const { items } = await client.applications.logs.list('app-id', {
 *   kind: 'runtime',
 *   streams: ['stderr'],
 *   sinceMinutes: 60,
 * });
 * ```
 */
export class ApplicationLogsResource extends BaseResource {
  /**
   * List a newest-first page of the activity feed.
   *
   * @param applicationId - The application ID (UUID).
   * @param query - Optional filters and pagination.
   * @returns The entries, newest first, and a cursor for older entries.
   */
  async list(applicationId: string, query: ListApplicationLogsQuery = {}): Promise<ApplicationLogPage> {
    const { streams, sources, methods, statusFamilies, cacheStatuses, ...scalars } = query;
    const join = (values: ReadonlyArray<string | number> | undefined) =>
      values && values.length > 0 ? values.join(',') : undefined;
    return this.httpClient.get(`/applications/${applicationId}/logs`, {
      query: {
        ...scalars,
        streams: join(streams),
        sources: join(sources),
        methods: join(methods),
        statusFamilies: join(statusFamilies),
        cacheStatuses: join(cacheStatuses),
      },
    });
  }
}
