import { AuthenticationError, GigadriveError } from '../errors';
import { retryAfterSeconds } from '../retry-after';
import { sha256 } from './bucket';
import { isRecord } from './json';
import type { FlagReporting } from './reports';
import { isTooLarge, parseFlagSnapshotAsync, type DecodedFlagSnapshot, type FlagWireVersion } from './wire';

/** Answers that end the access. Each one counts only with its status, so an unknown proxy cannot take rules away. */
const DENIALS = {
  invalid_client: 401,
  invalid_key: 401,
  expired_key: 401,
  revoked_key: 401,
  access_not_granted: 403,
  environment_not_found: 404,
} as const;

/** Answers that a new token can change. */
const RENEWALS = { expired_token: 401, invalid_token: 401, insufficient_scope: 403 } as const;

type Denial = keyof typeof DENIALS;
type Renewal = keyof typeof RENEWALS;

/** Why the rules could not be read or confirmed. */
export type FlagsErrorCode =
  /** There is no credential. */
  | 'not_configured'
  /** The API did not answer in time. */
  | 'timeout'
  /** The API could not be reached. */
  | 'network_error'
  | 'rate_limited'
  /** The API, or something in front of it, could not serve the request. */
  | 'unavailable'
  /** The answer was not what the API sends, or it belongs to another environment. */
  | 'invalid_response'
  /** The answer was older than the rules that this process has already seen. */
  | 'outdated_response'
  /** The API no longer has the version of the rules that this SDK reads. */
  | 'unsupported_version'
  /** The credential is of a kind that never reads flags. */
  | 'forbidden'
  /** The credential may read flags, but not report what happened. */
  | 'reports_not_granted'
  /** A report has an ID that is empty or too long, or the API refused it. It is not sent again. */
  | 'invalid_report'
  | Denial
  | Renewal;

const MESSAGES: Record<FlagsErrorCode, string> = {
  not_configured:
    'There is no credential to read feature flags with. Inside a Gigadrive Function it is there by itself. Anywhere else, set GIGADRIVE_FLAG_KEY or pass `key` to `createFlags`',
  timeout: 'The feature flags API did not answer in time',
  network_error: 'The feature flags API could not be reached',
  rate_limited: 'Too many requests for feature flags with this credential',
  unavailable: 'The feature flags API could not answer',
  invalid_response: 'The feature flags API sent an answer that cannot be used',
  outdated_response: 'The feature flags API sent older rules than it did before, so they were ignored',
  unsupported_version: 'The feature flags API no longer supports this version of @gigadrive/sdk. Update the package',
  invalid_client: 'The credential of this Function is not valid',
  invalid_key: 'The flag key is not valid',
  expired_key: 'The flag key has expired',
  revoked_key: 'The flag key was revoked',
  access_not_granted:
    'Somebody turned off that Functions read the feature flags of this environment. Turn it on again on the Access page of the feature flags',
  forbidden: 'This credential cannot read feature flags. Use the one of a Function or a flag key',
  reports_not_granted:
    'This credential cannot report exposures and conversions. Allow it on the Access page of the feature flags',
  invalid_report: 'A report about feature flags was not valid, so it was dropped',
  environment_not_found: 'The environment of this credential no longer exists, or the deployment has expired',
  expired_token: 'The API did not accept the token, and a new one did not help',
  invalid_token: 'The API did not accept the token. Outside a Function, check that you use a flag key',
  insufficient_scope: 'The token cannot read feature flags, and a new one did not help',
};

/** Passed to `onError` when the rules could not be read or confirmed. Its `code` says why. */
export class FlagsError extends GigadriveError {
  readonly code: FlagsErrorCode;
  /** HTTP status, when there was an answer. */
  readonly status: number | null;

  constructor(code: FlagsErrorCode, status: number | null = null) {
    super(status === null ? MESSAGES[code] : `${MESSAGES[code]} (HTTP ${status})`);
    this.name = 'FlagsError';
    this.code = code;
    this.status = status;
  }
}

/** The rules of an environment, checked, with everything that says which ones they are. */
export interface DeliveredRules {
  readonly organizationId: string;
  readonly environmentId: string;
  readonly epoch: number;
  /** 0 before the first publication. The one in `snapshot` starts at 1. */
  readonly revision: number;
  /** Of `snapshot`. The API can send the same revision in more than one version. */
  readonly version: FlagWireVersion;
  readonly digest: string;
  /** Unix time in milliseconds at which the credential ends, or `null`. */
  readonly expiresAt: number | null;
  readonly snapshot: DecodedFlagSnapshot;
  /**
   * What running experiments want to know, or `null` when this credential cannot report anything. `undefined` when the
   * API could not find that out this time.
   */
  readonly reporting: FlagReporting | null | undefined;
  readonly etag: string | null;
}

/** What one request found out. */
export type DeliveryAnswer =
  | { readonly kind: 'rules'; readonly rules: DeliveredRules; readonly date: number | null }
  /** `date` is the time of day by the API. */
  | { readonly kind: 'unchanged'; readonly date: number | null }
  /** The credential has no access. The rules it was given must not be used any longer. */
  | { readonly kind: 'denied'; readonly error: FlagsError }
  /** The token was refused, which says nothing about the access. */
  | { readonly kind: 'renew'; readonly error: FlagsError }
  /** Nothing is known about the access. */
  | { readonly kind: 'failed'; readonly error: FlagsError; readonly retryAfterSeconds?: number };

const failed = (code: FlagsErrorCode, status: number | null = null, retryAfter?: number): DeliveryAnswer => ({
  kind: 'failed',
  error: new FlagsError(code, status),
  retryAfterSeconds: retryAfter,
});

const has = <T extends object>(codes: T, code: unknown): code is keyof T =>
  typeof code === 'string' && Object.hasOwn(codes, code);

const refusal = (code: unknown, status: number, retryAfter: number | undefined): DeliveryAnswer => {
  if (has(DENIALS, code) && DENIALS[code] === status) return { kind: 'denied', error: new FlagsError(code, status) };
  if (has(RENEWALS, code) && RENEWALS[code] === status) return { kind: 'renew', error: new FlagsError(code, status) };
  if (code === 'unsupported_version' && status === 400) return failed(code, status, retryAfter);
  // Never ends an access: the API says it only to credentials that never had one, and a firewall can say it too.
  if (code === 'forbidden' && status === 403) return failed(code, status, retryAfter);
  return failed(status === 429 ? 'rate_limited' : 'unavailable', status, retryAfter);
};

/** What a failed token request means for the access. */
export const tokenFailure = (error: unknown): DeliveryAnswer => {
  // The endpoint answered with something that is no JSON, such as the page of a proxy.
  if (error instanceof SyntaxError) return failed('invalid_response');
  // Without a status there was an answer that held no token.
  if (!(error instanceof AuthenticationError)) return failed('network_error');
  if (error.status === undefined) return failed('invalid_response');
  return refusal(error.code === 'invalid_client' ? error.code : undefined, error.status, error.retryAfterSeconds);
};

const parse = (json: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
};

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isCount = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && Number(value) >= min;

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** Milliseconds, `null` for no end, or `NaN` for anything that the API does not send. */
const readEnd = (value: unknown): number | null => {
  if (value === null) return null;
  if (typeof value !== 'string' || !DATE_TIME.test(value)) return Number.NaN;
  // `Date` takes February 30 for a day in March.
  const day = value.slice(0, 10);
  const start = Date.parse(day);
  return !Number.isNaN(start) && new Date(start).toISOString().startsWith(day) ? Date.parse(value) : Number.NaN;
};

const readIds = (value: unknown): ReadonlySet<string> | null =>
  Array.isArray(value) && value.every(isId) ? new Set(value) : null;

/** Reports are about decisions, and never a reason to go without rules. */
const readReporting = (value: unknown): FlagReporting | null | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const [allocations, metrics] = [readIds(value.allocations), readIds(value.metrics)];
  // An API from before health checks does not name any flags.
  const requests = readIds(value.requests ?? []) ?? new Set<string>();
  return allocations && metrics ? { allocations, metrics, requests } : null;
};

/** Reads the answer, or returns `null` when any part of it does not fit the others. */
const readRules = async (
  json: string,
  etag: string | null,
  asked: FlagWireVersion,
  signal: AbortSignal
): Promise<DeliveredRules | null> => {
  const body = parse(json);
  if (!body) return null;
  const { organizationId, environmentId, epoch, revision, digest, snapshot: text } = body;
  if (!isId(organizationId) || !isId(environmentId) || !isCount(epoch, 1) || !isCount(revision, 0)) return null;
  if (typeof digest !== 'string' || typeof text !== 'string' || isTooLarge(text)) return null;
  const expiresAt = readEnd(body.expiresAt);
  if (Number.isNaN(expiresAt)) return null;

  const hash = new Uint8Array(await sha256(new TextEncoder().encode(text)));
  if (Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('') !== digest) return null;
  const result = await parseFlagSnapshotAsync(text, { signal });
  if (!result.ok) return null;
  const { snapshot } = result;
  if (body.version !== snapshot.version || snapshot.version > asked) return null;
  // An environment without a publication has empty rules of revision 1.
  if (revision === 0 && snapshot.flags.length + snapshot.segments.length > 0) return null;
  if (snapshot.scope !== environmentId || snapshot.epoch !== epoch || snapshot.revision !== Math.max(revision, 1)) {
    return null;
  }
  return {
    organizationId,
    environmentId,
    epoch,
    revision,
    version: snapshot.version,
    digest,
    expiresAt,
    snapshot,
    reporting: readReporting(body.reporting),
    // The tag of other rules would confirm the wrong ones later. Without a tag, the next request reads them anew.
    etag: etag?.startsWith(`"${digest}.`) ? etag : null,
  };
};

/** A proxy that compresses an answer marks its tag as weak. */
const strong = (etag: string | null): string | null => etag?.replace(/^W\//, '') ?? null;

/**
 * Asks once for the rules. It rejects only when there is no complete answer.
 *
 * @param version - The newest version to accept. The API sends an older one when the rules do not need this one.
 * @param etag - Tag of the rules that the caller holds from the same credential.
 */
export const requestRules = async (input: {
  readonly fetch: typeof globalThis.fetch;
  readonly baseUrl: string;
  /** The `Authorization` header. */
  readonly authorization: string;
  readonly version: FlagWireVersion;
  readonly etag: string | null;
  readonly signal: AbortSignal;
}): Promise<DeliveryAnswer> => {
  const { etag, signal } = input;
  const headers: Record<string, string> = { Authorization: input.authorization, Accept: 'application/json' };
  if (etag !== null) headers['If-None-Match'] = etag;
  const response = await input.fetch(`${input.baseUrl}/flags/snapshot?version=${input.version}`, {
    headers,
    signal,
  });
  const { status } = response;
  const tag = strong(response.headers.get('etag'));
  const sentAt = Date.parse(response.headers.get('date') ?? '');
  const date = Number.isNaN(sentAt) ? null : sentAt;
  if (status === 304) {
    // Only an answer about the rules that the caller holds says that they still apply.
    return etag !== null && tag === etag ? { kind: 'unchanged', date } : failed('invalid_response', status);
  }
  if (status !== 200) {
    // The status counts even when the connection ends before the body does.
    const problem = await response.text().catch(() => '');
    return refusal(parse(problem)?.code, status, retryAfterSeconds(response.headers));
  }
  const rules = await readRules(await response.text(), tag, input.version, signal);
  return rules ? { kind: 'rules', rules, date } : failed('invalid_response', status);
};

export interface ReportFailure {
  readonly error: FlagsError;
  readonly retryAfterSeconds?: number;
}

/** What one request with reports led to. */
export type ReportAnswer =
  /** `isRepeatable` when it left something out that it can take a moment later. */
  | { readonly kind: 'done'; readonly isRepeatable: boolean }
  | ({ readonly kind: 'renew' } & ReportFailure)
  /** The API says that it will never take this. */
  | ({ readonly kind: 'refused' } & ReportFailure)
  | ({ readonly kind: 'failed' } & ReportFailure);

/** How the API answers when it did what it was asked for. A proxy can answer 200 with a page of its own. */
const REPORT_ANSWERS = {
  '/flags/events': (status: number, body: Record<string, unknown> | null) =>
    status === 200 && isCount(body?.accepted, 0),
  '/flags/withdrawals': (status: number) => status === 204,
};
export type ReportPath = keyof typeof REPORT_ANSWERS;

/** Sends reports or a withdrawal once. It rejects only when there is no answer. */
export const sendReport = async (input: {
  readonly fetch: typeof globalThis.fetch;
  readonly baseUrl: string;
  readonly path: ReportPath;
  readonly token: string;
  readonly body: string;
  readonly signal: AbortSignal;
}): Promise<ReportAnswer> => {
  const { fetch, path, token, body, signal } = input;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' };
  const response = await fetch(`${input.baseUrl}${path}`, { method: 'POST', headers, body, signal });
  const { status } = response;
  const answered = parse(await response.text().catch(() => ''));
  if (REPORT_ANSWERS[path](status, answered)) {
    return {
      kind: 'done',
      isRepeatable: [answered?.late, answered?.withdrawn, answered?.ignored].some((count) => isCount(count, 1)),
    };
  }
  if (response.ok) return { kind: 'failed', error: new FlagsError('invalid_response', status) };
  const code = answered?.code;
  if (code === 'reports_not_granted' && status === 403) return { kind: 'refused', error: new FlagsError(code, status) };
  // Only the API says it with a code. A proxy that does not like the request can change its mind.
  if (code === 'invalid_request' && (status === 400 || status === 413 || status === 422)) {
    return { kind: 'refused', error: new FlagsError('invalid_report', status) };
  }
  const answer = refusal(code, status, retryAfterSeconds(response.headers));
  if (answer.kind === 'renew') return answer;
  return 'error' in answer ? { ...answer, kind: 'failed' } : { kind: 'failed', error: new FlagsError('unavailable') };
};
