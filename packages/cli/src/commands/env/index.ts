import { Console, Effect, Option } from 'effect';
import { Argument, Command, Flag, Prompt } from 'effect/cli';
import { EnvVarNotFoundError, InvalidEnvVarFormatError } from '../../errors';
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
  Flag.withDescription('Environment ID for an environment-scoped variable (application scope only)'),
  Flag.optional
);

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

      const apiClient = yield* ApiClientService;
      const scope = yield* resolveScope(app, org);
      const environmentId = Option.getOrUndefined(env);

      const created = yield* apiClient.request((client) =>
        scope.kind === 'organization'
          ? client.organizations.envVars.create(scope.id, { key, value, sensitive })
          : client.applications.envVars.create(scope.id, { key, value, sensitive, environmentId })
      );
      yield* Console.log(`Set ${created.key}.`);
    }).pipe(
      Effect.catchTags({
        InvalidEnvVarFormatError: (err) => Console.error(err.message).pipe(Effect.andThen(Effect.fail(err))),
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

const envBase = Command.make('env', {}, () => Effect.void);

/** `gigadrive env` — manage environment variables for the linked app or an organization. */
export const envCommand = envBase.pipe(
  Command.withSubcommands([envListCommand, envSetCommand, envRmCommand, envPullCommand])
);
