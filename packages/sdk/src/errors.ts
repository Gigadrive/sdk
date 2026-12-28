/**
 * Base error class for all Gigadrive SDK errors. Every error thrown by the SDK
 * extends this class, so you can catch all SDK errors with a single check.
 *
 * @example
 * ```ts
 * try {
 *   await client.organizations.list();
 * } catch (err) {
 *   if (err instanceof GigadriveError) {
 *     console.error('SDK error:', err.message);
 *   }
 * }
 * ```
 */
export class GigadriveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GigadriveError';
  }
}

/**
 * Thrown when authentication fails. This includes missing or invalid credentials,
 * expired tokens, failed token refresh attempts, and failed token exchanges.
 *
 * Common causes:
 * - No credentials provided and no environment variables set
 * - Invalid `clientId`/`clientSecret` pair
 * - Expired or revoked refresh token
 * - API returned 401 even after an automatic token refresh retry
 *
 * @example
 * ```ts
 * try {
 *   const client = new GigadriveClient(); // no credentials
 * } catch (err) {
 *   if (err instanceof AuthenticationError) {
 *     console.error('Auth failed:', err.message);
 *   }
 * }
 * ```
 */
export class AuthenticationError extends GigadriveError {
  /** HTTP status when the authentication request received an error response. */
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'AuthenticationError';
    this.status = status;
  }
}

/**
 * Thrown when an SDK operation requires local configuration that could not be
 * resolved before making an API request.
 *
 * Storage operations use this error when neither an explicit application ID,
 * `GigadriveClientConfig.applicationId`, nor the workload-provided
 * `GIGADRIVE_APPLICATION_ID` environment variable is available.
 */
export class ConfigurationError extends GigadriveError {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

/**
 * The kind of resource a `404` names in {@link ApiError.entity}. The API can add kinds, so any
 * other string is possible too: treat one you do not recognize as if it were absent.
 */
export type ApiErrorEntity =
  | 'organization'
  | 'application'
  | 'deployment'
  | 'environment'
  | 'env_var'
  | 'bucket'
  | 'object'
  | 'upload_session'
  | 's3_credential'
  | 'api_key'
  | 'request'
  | 'model'
  | 'product'
  | 'microvm'
  | 'image'
  | 'snapshot'
  | 'volume'
  | 'webhook'
  | 'queue'
  | 'message'
  | 'schedule'
  | 'workflow'
  | 'workflow_run'
  | 'database'
  | 'domain'
  | 'domain_ownership'
  | (string & {});

/**
 * Thrown when the Gigadrive API returns a non-2xx HTTP response.
 *
 * Contains the HTTP {@link status} code and an optional machine-readable
 * {@link code} parsed from the response body.
 *
 * @example
 * ```ts
 * try {
 *   await client.deployments.get('non-existent-id');
 * } catch (err) {
 *   if (err instanceof ApiError) {
 *     console.error(`API error ${err.status}: ${err.message}`);
 *     // err.code may contain a machine-readable error code
 *     // err.entity may name the kind of resource a 404 did not find
 *   }
 * }
 * ```
 */
export class ApiError extends GigadriveError {
  /** The HTTP status code of the failed response (e.g. 404, 500). */
  readonly status: number;
  /** An optional machine-readable error code from the API response body. */
  readonly code: string | undefined;
  /**
   * An optional finer-grained reason next to {@link code}, for example `daily_add_limit` with
   * `quota_exceeded`, or `other_organization` with `domain_in_use`.
   */
  readonly reason: string | undefined;
  /**
   * The kind of resource that was not found, for example `environment` when the application exists
   * but the environment does not. Set on most `404`s, `undefined` when the API does not send it.
   */
  readonly entity: ApiErrorEntity | undefined;

  constructor(message: string, status: number, code?: string, reason?: string, entity?: ApiErrorEntity) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.entity = entity;
  }
}

/**
 * Thrown when a file upload fails. The original cause (e.g. a network error or a
 * transport-level error from the resumable upload) is preserved on
 * {@link cause} for inspection.
 *
 * @example
 * ```ts
 * try {
 *   await client.storage.upload({ bucket: 'assets', key, data });
 * } catch (err) {
 *   if (err instanceof UploadError) {
 *     console.error('Upload failed:', err.message, err.cause);
 *   }
 * }
 * ```
 */
export class UploadError extends GigadriveError {
  /** The underlying error that caused the upload to fail, if any. */
  override readonly cause: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'UploadError';
    this.cause = cause;
  }
}

/**
 * Thrown when an upload cannot complete because its session (and the short-lived
 * upload URL it was issued with) expired. Create a new upload to retry.
 *
 * The upload URL is only valid until `session.expiresAt`; very large uploads on
 * slow connections can exceed that window.
 */
export class UploadSessionExpiredError extends UploadError {
  constructor(
    message = 'The upload session expired before the upload completed. Start a new upload to retry.',
    cause?: unknown
  ) {
    super(message, cause);
    this.name = 'UploadSessionExpiredError';
  }
}
