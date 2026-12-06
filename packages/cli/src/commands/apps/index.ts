import { Console, Effect, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import { ApiClientService } from '../../services/api-client';

const listOrgOption = Flag.String('org').pipe(
  Flag.withAlias('o'),
  Flag.withDescription('Only list applications belonging to this organization ID'),
  Flag.optional
);

const createOrgOption = Flag.String('org').pipe(
  Flag.withAlias('o'),
  Flag.withDescription('Organization ID that will own the application')
);

const nameOption = Flag.String('name').pipe(Flag.withAlias('n'), Flag.withDescription('Application display name'));

const slugOption = Flag.String('slug').pipe(Flag.withDescription('Optional lowercase application slug'), Flag.optional);

const rootDirectoryOption = Flag.String('root-directory').pipe(
  Flag.withDescription('Optional project directory relative to the repository root'),
  Flag.optional
);

const appsListCommand = Command.make('list', { org: listOrgOption }, ({ org }) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const organizationId = Option.getOrUndefined(org);
    const { items, total } = yield* apiClient.request((client) => client.applications.list({ organizationId }));

    if (items.length === 0) {
      yield* Console.log('No applications found.');
      return;
    }

    for (const app of items) {
      yield* Console.log(`${app.id}  ${app.name}  (${app.organization.name})`);
    }
    yield* Console.log(`\n${total} application(s).`);
  }).pipe(
    Effect.catchTags({
      NotAuthenticatedError: (err) =>
        Console.error('You are not logged in. Run "gigadrive login" to authenticate.').pipe(
          Effect.andThen(Effect.fail(err))
        ),
      ApiRequestError: (err) =>
        Console.error(`Failed to list applications: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
    })
  )
);

const appsCreateCommand = Command.make(
  'create',
  { org: createOrgOption, name: nameOption, slug: slugOption, rootDirectory: rootDirectoryOption },
  ({ org, name, slug, rootDirectory }) =>
    Effect.gen(function* () {
      const apiClient = yield* ApiClientService;
      const application = yield* apiClient.request((client) =>
        client.applications.create({
          organizationId: org,
          name,
          ...Option.match(slug, { onNone: () => ({}), onSome: (value) => ({ slug: value }) }),
          ...Option.match(rootDirectory, {
            onNone: () => ({}),
            onSome: (value) => ({ rootDirectory: value }),
          }),
        })
      );

      yield* Console.log(`Created application ${application.name} (${application.id}).`);
      yield* Console.log(`Run "gigadrive link --app ${application.id}" to link the current directory.`);
    }).pipe(
      Effect.catchTags({
        NotAuthenticatedError: (err) =>
          Console.error('You are not logged in. Run "gigadrive login" to authenticate.').pipe(
            Effect.andThen(Effect.fail(err))
          ),
        ApiRequestError: (err) =>
          Console.error(`Failed to create application: ${err.message}`).pipe(Effect.andThen(Effect.fail(err))),
      })
    )
);

const appsBase = Command.make('apps', {}, () => Effect.void);

/** `gigadrive apps` — create and inspect applications the authenticated actor can access. */
export const appsCommand = appsBase.pipe(Command.withSubcommands([appsListCommand, appsCreateCommand]));
