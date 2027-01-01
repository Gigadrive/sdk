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
  /**
   * OAuth error code of the token endpoint, for example `invalid_client` when it refused the credentials or
   * `temporarily_unavailable` when it could not check them. Absent when something else answered.
   */
  readonly code?: string;
  /** How many seconds to wait before the next attempt, when the server said so. */
  readonly retryAfterSeconds?: number;

  constructor(message: string, status?: number, details: { code?: string; retryAfterSeconds?: number } = {}) {
    super(message);
    this.name = 'AuthenticationError';
    this.status = status;
    this.code = details.code;
    this.retryAfterSeconds = details.retryAfterSeconds;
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
  /** Key of the feature flag that the error is about, when the API names one. */
  readonly flag: string | undefined;
  /** Where in this flag the problem is, for example `rules[2].variation`. */
  readonly flagPath: string | undefined;

  constructor(
    message: string,
    status: number,
    code?: string,
    reason?: string,
    { flag, flagPath }: { flag?: string; flagPath?: string } = {}
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.flag = flag;
    this.flagPath = flagPath;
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
