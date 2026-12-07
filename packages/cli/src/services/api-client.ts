import { ApiError, GigadriveClient } from '@gigadrive/sdk';
import { Config, Context, Effect, Layer, Option, Redacted } from 'effect';
import { ApiRequestError } from '../errors';
import { AuthService } from './auth';
import { CLI_SCOPES } from './oauth-config';

// ---------------------------------------------------------------------------
// ApiClientService
//
// A single, shared factory for the `@gigadrive/sdk` client. Every command that
// talks to the Gigadrive Network API obtains its client here so authentication
// (a fresh access token from AuthService) and the base URL are configured in
// exactly one place.
// ---------------------------------------------------------------------------

const ApiBaseUrl = Config.String('GIGADRIVE_API_BASE_URL').pipe(Config.withDefault('https://api.gigadrive.network'));
const ServiceCredentials = Config.all({
  bearerToken: Config.Redacted('GIGADRIVE_BEARER_TOKEN').pipe(Config.option),
  clientId: Config.String('GIGADRIVE_CLIENT_ID').pipe(Config.option),
  clientSecret: Config.Redacted('GIGADRIVE_CLIENT_SECRET').pipe(Config.option),
  refreshToken: Config.Redacted('GIGADRIVE_REFRESH_TOKEN').pipe(Config.option),
});

/** Map any error thrown by an SDK call into a tagged {@link ApiRequestError}. */
export const toApiRequestError = (error: unknown): ApiRequestError => {
  if (error instanceof ApiError) {
    return new ApiRequestError({
      message: error.message,
      statusCode: error.status,
      code: error.code,
      reason: error.reason,
    });
  }
  return new ApiRequestError({ message: error instanceof Error ? error.message : String(error) });
};

// The API words it "requires 'x' scope" or "requires x".
const MISSING_SCOPE = /^Insufficient scope: (?:This operation )?requires (?:the )?'?([a-z0-9_:]+)'?/;

/**
 * A sign-in from an older CLI holds fewer scopes than the CLI now requests,
 * and a refresh never widens them: point the user at signing in again, but
 * only for a scope the login asks for, since signing in again grants no other.
 */
const withSignInHint = (error: ApiRequestError): ApiRequestError => {
  const missing = error.statusCode === 403 ? MISSING_SCOPE.exec(error.message)?.[1] : undefined;
  return missing && (CLI_SCOPES as readonly string[]).includes(missing)
    ? new ApiRequestError({
        statusCode: error.statusCode,
        code: error.code,
        reason: error.reason,
        message: `${error.message}. Run "gigadrive login" again to grant the CLI this permission.`,
      })
    : error;
};

export class ApiClientService extends Context.Service<ApiClientService>()('ApiClientService', {
  make: Effect.gen(function* () {
    const baseUrl = yield* ApiBaseUrl;
    const serviceCredentials = yield* ServiceCredentials;
    const authService = yield* AuthService;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

    /**
     * Sends every request with a current access token. A long command (a
     * capacity wait, a large copy) outlives a 5-minute token; this refreshes
     * it before it expires instead of failing with 401 halfway. The token is
     * held in memory, so this costs nothing while it is fresh.
     */
    const fetchWithFreshToken: typeof globalThis.fetch = async (input, init) => {
      if (!new Headers(init?.headers).has('Authorization')) return globalThis.fetch(input, init);
      const authorization = `Bearer ${await runPromise(authService.getAccessToken, { signal: init?.signal ?? undefined })}`;
      const headers = init?.headers;
      // The SDK sends a plain object; keep that shape and replace only the token.
      if (headers && !(headers instanceof Headers) && !Array.isArray(headers)) {
        const rest = Object.fromEntries(
          Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'authorization')
        );
        return globalThis.fetch(input, { ...init, headers: { ...rest, Authorization: authorization } });
      }
      const replaced = new Headers(headers);
      replaced.set('Authorization', authorization);
      return globalThis.fetch(input, { ...init, headers: replaced });
    };
    const hasServiceCredentials =
      Option.isSome(serviceCredentials.bearerToken) ||
      Option.isSome(serviceCredentials.clientId) ||
      Option.isSome(serviceCredentials.clientSecret) ||
      Option.isSome(serviceCredentials.refreshToken);

    /**
     * Build a `GigadriveClient` authenticated with a fresh access token.
     * Fails with `NotAuthenticatedError` when the user is not logged in.
     */
    const getClient = hasServiceCredentials
      ? Effect.succeed(
          new GigadriveClient({
            baseUrl,
            bearerToken: Option.map(serviceCredentials.bearerToken, Redacted.value).pipe(Option.getOrUndefined),
            clientId: Option.getOrUndefined(serviceCredentials.clientId),
            clientSecret: Option.map(serviceCredentials.clientSecret, Redacted.value).pipe(Option.getOrUndefined),
            refreshToken: Option.map(serviceCredentials.refreshToken, Redacted.value).pipe(Option.getOrUndefined),
          })
        )
      : Effect.gen(function* () {
          const token = yield* authService.getAccessToken;
          return new GigadriveClient({ bearerToken: token, baseUrl, fetch: fetchWithFreshToken });
        });

    /**
     * Run an SDK call against an authenticated client, translating rejected
     * promises into a tagged {@link ApiRequestError}. This is the ergonomic
     * entry point for command handlers.
     *
     * @example
     * ```ts
     * const { items } = yield* apiClient.request((client) => client.applications.list());
     * ```
     */
    const request = <A>(f: (client: GigadriveClient) => Promise<A>) =>
      Effect.gen(function* () {
        const client = yield* getClient;
        return yield* Effect.tryPromise({
          try: () => f(client),
          catch: hasServiceCredentials ? toApiRequestError : (error) => withSignInHint(toApiRequestError(error)),
        });
      });

    return { getClient, request };
  }),
}) {
  static readonly Default = Layer.effect(this, this.make);
}
