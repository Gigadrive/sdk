import { Console, Effect, Option } from 'effect';
import { Argument, Command, Flag, Prompt } from 'effect/cli';
import { EnvironmentNotFoundError, EnvVarNotFoundError, InvalidEnvVarFormatError } from '../../errors';
import { formatTable } from '../../lib/microvm';
import { printable } from '../../lib/terminal';
import { ApiClientService } from '../../services/api-client';
import { EnvFileService } from '../../services/env-file';
import { LocalCredentialsService } from '../../services/local-credentials';
import { ProjectLinkService } from '../../services/project-link';

const appOption = Flag.String('app').pipe(
  Flag.withAlias('a'),
  Flag.withDescription('Operate on this application (overrides the linked application)'),
  Flag.optional
);

const orgOption = Flag.String('org').pipe(
  Flag.withAlias('o'),
  Flag.withDescription('Operate on this organization instead of an application'),
  Flag.optional
);

const sensitiveOption = Flag.Boolean('sensitive').pipe(
  Flag.withDescription('Store the value as sensitive (hidden in API responses)'),
  Flag.withDefault(false)
);

const envIdOption = Flag.String('env').pipe(
  Flag.withAlias('e'),
  Flag.withDescription(
    'Environment name, slug or ID for an environment-scoped variable (application scope only). See "gigadrive env environments"'
  ),
  Flag.optional
);

const jsonOption = Flag.Boolean('json').pipe(Flag.withDescription('Print the result as JSON'), Flag.withDefault(false));

const keyValueArg = Argument.String('key=value').pipe(
  Argument.withDescription('Variable assignment, e.g. DATABASE_URL=postgres://user:pass@host/db')
);

const keyOrIdArg = Argument.String('key-or-id').pipe(Argument.withDescription('Variable key or ID to remove'));

const fileArg = Argument.String('file').pipe(
  Argument.withDescription('Output file to write (default: .env.local)'),
  Argument.optional
);

const environmentOption = Flag.String('environment').pipe(
  Flag.withAlias('e'),
  Flag.withDescription('Environment slug to resolve overrides for (e.g. preview). Omit for the local baseline'),
  Flag.optional
);

const yesOption = Flag.Boolean('yes').pipe(
  Flag.withAlias('y'),
  Flag.withDescription('Overwrite an existing file without confirmation'),
  Flag.withDefault(false)
);

const withCredentialsOption = Flag.Boolean('with-credentials').pipe(
  Flag.withDescription('Also provision API-key credentials so the local app can call the API as this application'),
  Flag.withDefault(false)
);

const rotateOption = Flag.Boolean('rotate').pipe(
  Flag.withDescription('Force a fresh API key when provisioning credentials, revoking the previous one'),
  Flag.withDefault(false)
);

/**
 * Resolve which resource the command operates on: an explicit `--org` selects
 * organization scope; otherwise application scope using `--app` or the linked
 * application. Fails with `ProjectNotLinkedError` when neither is available.
 */
const resolveScope = (app: Option.Option<string>, org: Option.Option<string>) =>
  Effect.gen(function* () {
    if (Option.isSome(org)) {
      return { kind: 'organization' as const, id: org.value };
    }
    const projectLink = yield* ProjectLinkService;
    const id = yield* Option.match(app, {
      onSome: (value) => Effect.succeed(value),
      onNone: () => projectLink.resolve(process.cwd()).pipe(Effect.map((link) => link.applicationId)),
    });
    return { kind: 'application' as const, id };
  });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Finds an environment of the application by ID, slug or name, so `--env production`,
 * `--env Production` and `--env <uuid>` all work. An ID is used as given, without a lookup; a slug
 * is unique and matched exactly; a name (any case) must match a single environment, because names
 * may repeat.
 */
export const resolveEnvironment = (applicationId: string, selector: string) =>
  Effect.gen(function* () {
    const wanted = selector.trim();
    // IDs come back lowercase from the API; compare like with like.
    if (UUID.test(wanted)) return { id: wanted.toLowerCase(), name: undefined };
    const apiClient = yield* ApiClientService;
    const { items } = yield* apiClient.request((client) => client.applications.environments(applicationId));
    const bySlug = items.find((item) => item.slug === wanted);
    if (bySlug !== undefined) return { id: bySlug.id, name: bySlug.name };
    const byName = items.filter((item) => item.name.toLowerCase() === wanted.toLowerCase());
    const [only] = byName;
    if (byName.length === 1 && only !== undefined) return { id: only.id, name: only.name };
    if (byName.length > 1) {
      const choices = byName.map((item) => `${item.slug} (${item.id})`).join(', ');
      return yield* new EnvironmentNotFoundError({
        message: `More than one environment is named "${selector}": ${choices}. Pass its slug or ID instead.`,
      });
    }
    const available = items.map((item) => item.slug).join(', ');
    return yield* new EnvironmentNotFoundError({
      message: `No environment "${selector}" on this application${available ? ` (available: ${available})` : ''}. List them with "gigadrive env environments".`,
    });
  });

/**
 * Creates the variable, or updates the existing one with the same key in the same scope and
 * environment. The API answers 409 for a key that already exists there; the variable to update is
 * found by key and environment in the scope's list. An existing sensitive variable stays sensitive.
 */
export const setEnvVar = (
  scope: { readonly kind: 'organization' | 'application'; readonly id: string },
  input: { readonly key: string; readonly value: string; readonly sensitive: boolean; readonly environmentId?: string }
) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const { key, value, sensitive, environmentId } = input;
    return yield* apiClient
      .request((client) =>
        scope.kind === 'organization'
          ? client.organizations.envVars.create(scope.id, { key, value, sensitive })
          : client.applications.envVars.create(scope.id, { key, value, sensitive, environmentId })
      )
      .pipe(
        Effect.map((envVar) => ({ updated: false, envVar })),
        Effect.catchTag('ApiRequestError', (error) =>
          Effect.gen(function* () {
            if (error.statusCode !== 409) return yield* error;
            const { items } = yield* apiClient.request((client) =>
              scope.kind === 'organization'
                ? client.organizations.envVars.list(scope.id)
                : client.applications.envVars.list(scope.id)
            );
            const existing = items.find(
              (item) => item.key === key && (item.environmentId ?? undefined) === environmentId
            );
            if (existing === undefined) return yield* error;
            // Only ever raise the sensitive flag: the API refuses to clear it, and omitting it keeps it.
            const changes = sensitive ? { value, sensitive } : { value };
            const envVar = yield* apiClient.request((client) =>
              scope.kind === 'organization'
                ? client.organizations.envVars.update(scope.id, existing.id, changes)
                : client.applications.envVars.update(scope.id, existing.id, changes)
            );
            return { updated: true, envVar };
          })
        )
      );
  });

const envListCommand = Command.make('list', { app: appOption, org: orgOption }, ({ app, org }) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const scope = yield* resolveScope(app, org);

    const { items } = yield* apiClient.request((client) =>
      scope.kind === 'organization'
        ? client.organizations.envVars.list(scope.id)
        : client.applications.envVars.list(scope.id)
    );

    if (items.length === 0) {
      yield* Console.log('No environment variables set.');
      return;
    }
    for (const v of items) {
      yield* Console.log(`${v.key}=${v.sensitive ? '***' : (v.value ?? '')}`);
    }
  }).pipe(
    Effect.catchTags({
      NotAuthenticatedError: (err) =>
        Console.error('You are not logged in. Run "gigadrive login" to authenticate.').pipe(
          Effect.andThen(Effect.fail(err))
        ),
      ApiRequestError: (err) =>
        Console.error(`Failed to list environment variables: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
      ProjectNotLinkedError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
      ProjectLinkReadError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
    })
  )
);

const envSetCommand = Command.make(
  'set',
  { keyValue: keyValueArg, app: appOption, org: orgOption, sensitive: sensitiveOption, env: envIdOption },
  ({ keyValue, app, org, sensitive, env }) =>
    Effect.gen(function* () {
      const separator = keyValue.indexOf('=');
      if (separator <= 0) {
        return yield* Effect.fail(
          new InvalidEnvVarFormatError({
            message: 'Invalid format. Use KEY=VALUE, e.g. "gigadrive env set DATABASE_URL=postgres://...".',
          })
        );
      }
      const key = keyValue.slice(0, separator);
      const value = keyValue.slice(separator + 1);

      const scope = yield* resolveScope(app, org);
      if (scope.kind === 'organization' && Option.isSome(env)) {
        return yield* new InvalidEnvVarFormatError({
          message: '--env applies to application variables only; organization variables apply to every environment.',
        });
      }
      const environment = Option.isSome(env) ? yield* resolveEnvironment(scope.id, env.value) : undefined;

      const { updated, envVar } = yield* setEnvVar(scope, { key, value, sensitive, environmentId: environment?.id });
      const where = environment ? ` in ${environment.name ?? environment.id}` : '';
      yield* Console.log(printable(`${updated ? 'Updated' : 'Set'} ${envVar.key}${where}.`));
    }).pipe(
      Effect.catchTags({
        InvalidEnvVarFormatError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        EnvironmentNotFoundError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        NotAuthenticatedError: (err) =>
          Console.error('You are not logged in. Run "gigadrive login" to authenticate.').pipe(
            Effect.andThen(Effect.fail(err))
          ),
        ApiRequestError: (err) =>
          Console.error(`Failed to set environment variable: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        ProjectNotLinkedError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        ProjectLinkReadError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
      })
    )
);

const envRmCommand = Command.make(
  'rm',
  { keyOrId: keyOrIdArg, app: appOption, org: orgOption },
  ({ keyOrId, app, org }) =>
    Effect.gen(function* () {
      const apiClient = yield* ApiClientService;
      const scope = yield* resolveScope(app, org);

      const { items } = yield* apiClient.request((client) =>
        scope.kind === 'organization'
          ? client.organizations.envVars.list(scope.id)
          : client.applications.envVars.list(scope.id)
      );

      const target = items.find((v) => v.id === keyOrId || v.key === keyOrId);
      if (target === undefined) {
        return yield* Effect.fail(
          new EnvVarNotFoundError({ message: `No environment variable matching "${keyOrId}".` })
        );
      }

      yield* apiClient.request((client) =>
        scope.kind === 'organization'
          ? client.organizations.envVars.delete(scope.id, target.id)
          : client.applications.envVars.delete(scope.id, target.id)
      );
      yield* Console.log(`Removed ${target.key}.`);
    }).pipe(
      Effect.catchTags({
        EnvVarNotFoundError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        NotAuthenticatedError: (err) =>
          Console.error('You are not logged in. Run "gigadrive login" to authenticate.').pipe(
            Effect.andThen(Effect.fail(err))
          ),
        ApiRequestError: (err) =>
          Console.error(`Failed to remove environment variable: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        ProjectNotLinkedError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        ProjectLinkReadError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
      })
    )
);

const envPullCommand = Command.make(
  'pull',
  {
    file: fileArg,
    app: appOption,
    environment: environmentOption,
    yes: yesOption,
    withCredentials: withCredentialsOption,
    rotate: rotateOption,
  },
  ({ file, app, environment, yes, withCredentials, rotate }) =>
    Effect.gen(function* () {
      const apiClient = yield* ApiClientService;
      const projectLink = yield* ProjectLinkService;
      const envFile = yield* EnvFileService;

      // `env pull` always targets an application (via --app or the linked project).
      const applicationId = yield* Option.match(app, {
        onSome: (value) => Effect.succeed(value),
        onNone: () => projectLink.resolve(process.cwd()).pipe(Effect.map((link) => link.applicationId)),
      });
      const target = Option.getOrElse(file, () => '.env.local');
      const environmentSlug = Option.getOrUndefined(environment);

      const { items, omittedSensitive } = yield* apiClient.request((client) =>
        client.applications.envVars.pull(applicationId, environmentSlug ? { environment: environmentSlug } : undefined)
      );

      const existing = yield* envFile.read(target);
      if (Option.isSome(existing) && !yes) {
        const overwrite = yield* Prompt.run(
          Prompt.Confirm({ message: `${target} already exists. Overwrite?`, initial: false })
        );
        if (!overwrite) {
          return yield* Console.log('Cancelled.');
        }
      }

      let credentialEntries: { key: string; value: string }[] = [];
      if (withCredentials) {
        const localCredentials = yield* LocalCredentialsService;
        credentialEntries = yield* localCredentials.provision({
          applicationId,
          rotate,
          existingContent: Option.getOrUndefined(existing),
        });
      }

      const entries = [...items.map((v) => ({ key: v.key, value: v.value })), ...credentialEntries];
      yield* envFile.write(target, entries);
      const gitignored = yield* envFile.ensureGitignored(process.cwd(), target);

      yield* Console.log(
        `Pulled ${items.length} environment variable(s)${withCredentials ? ' and API credentials' : ''} to ${target}.`
      );
      if (omittedSensitive > 0) {
        yield* Console.log(
          `Skipped ${omittedSensitive} sensitive variable(s); secrets live only in production/preview environments.`
        );
      }
      if (gitignored) {
        yield* Console.log(`Added ${target} to .gitignore.`);
      }
    }).pipe(
      Effect.catchTags({
        // Ctrl+C during the overwrite prompt is a deliberate cancel — exit 0.
        QuitError: () => Console.log('Cancelled.'),
        NotAuthenticatedError: (err) =>
          Console.error('You are not logged in. Run "gigadrive login" to authenticate.').pipe(
            Effect.andThen(Effect.fail(err))
          ),
        ApiRequestError: (err) =>
          Console.error(`Failed to pull environment variables: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
        ProjectNotLinkedError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        ProjectLinkReadError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        EnvFileReadError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        EnvFileWriteError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        DevCredentialsStoreReadError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
        DevCredentialsStoreWriteError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
      })
    )
);

const envEnvironmentsCommand = Command.make('environments', { app: appOption, json: jsonOption }, ({ app, json }) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const scope = yield* resolveScope(app, Option.none());
    const { items } = yield* apiClient.request((client) => client.applications.environments(scope.id));
    if (json) return yield* Console.log(JSON.stringify(items, null, 2));
    if (items.length === 0) return yield* Console.log('No environments.');
    const rows = items.map((item) => [item.slug, item.name, item.type, item.id]);
    for (const line of formatTable([['SLUG', 'NAME', 'TYPE', 'ID'], ...rows])) yield* Console.log(printable(line));
  }).pipe(
    Effect.catchTags({
      NotAuthenticatedError: (err) =>
        Console.error('You are not logged in. Run "gigadrive login" to authenticate.').pipe(
          Effect.andThen(Effect.fail(err))
        ),
      ApiRequestError: (err) =>
        Console.error(`Failed to list environments: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
      ProjectNotLinkedError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
      ProjectLinkReadError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
    })
  )
).pipe(Command.withDescription('Environments of the application, with the slugs and IDs --env accepts'));

const envBase = Command.make('env', {}, () => Effect.void);

/** `gigadrive env` — manage environment variables for the linked app or an organization. */
export const envCommand = envBase.pipe(
  Command.withSubcommands([envListCommand, envSetCommand, envRmCommand, envPullCommand, envEnvironmentsCommand])
);
