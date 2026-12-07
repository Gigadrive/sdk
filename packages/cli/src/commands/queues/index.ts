import type { QueueMessageRecord } from '@gigadrive/sdk';
import { Console, Effect, Option } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import { formatTable } from '../../lib/microvm';
import { printable } from '../../lib/terminal';
import { ApiClientService } from '../../services/api-client';
import { ProjectLinkService } from '../../services/project-link';

const MESSAGE_STATES = ['ready', 'scheduled', 'inflight', 'dead'] as const;
const PREVIEW_LENGTH = 60;

const appOption = Flag.String('app').pipe(
  Flag.withAlias('a'),
  Flag.withDescription('Operate on this application (overrides the linked application)'),
  Flag.optional
);

const envOption = Flag.String('env').pipe(
  Flag.withAlias('e'),
  Flag.withDescription('Environment slug or ID the queues live in (default: production)'),
  Flag.withDefault('production')
);

const jsonOption = Flag.Boolean('json').pipe(Flag.withDescription('Print the result as JSON'), Flag.withDefault(false));

const limitOption = Flag.Int('limit').pipe(
  Flag.withAlias('n'),
  Flag.withDescription('Messages to list, 1 to 100 (default: 50)'),
  Flag.withDefault(50)
);

const offsetOption = Flag.Int('offset').pipe(
  Flag.withDescription('Skip this many messages, to page through a long list'),
  Flag.withDefault(0)
);

const queueArg = Argument.String('queue').pipe(Argument.withDescription('Queue name'));

const resolveApplication = (app: Option.Option<string>) =>
  Option.match(app, {
    onSome: (value) => Effect.succeed(value),
    onNone: () =>
      ProjectLinkService.use((projectLink) => projectLink.resolve(process.cwd())).pipe(
        Effect.map((link) => link.applicationId)
      ),
  });

/** Text on one line, so a table row stays one row. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * A one-line body preview: text cut to {@link PREVIEW_LENGTH} characters, binary bodies by size.
 * A body the API already cut keeps its `…` even when it ends up shorter than the limit.
 */
const preview = (message: QueueMessageRecord) => {
  if (message.encoding === 'base64') return `<${message.sizeBytes} bytes, ${message.contentType}>`;
  const text = oneLine(message.body);
  if (text.length > PREVIEW_LENGTH) return `${text.slice(0, PREVIEW_LENGTH - 1)}…`;
  return message.bodyTruncated ? `${text}…` : text;
};

/** The table `queues messages` and `queues dead-letters` print, header included. */
export const formatMessageTable = (messages: ReadonlyArray<QueueMessageRecord>): string[] =>
  formatTable([
    ['ID', 'STATE', 'ATTEMPTS', 'CREATED', 'BODY'],
    ...messages.map((message) => [
      message.id,
      message.state,
      String(message.attempts),
      message.createdAt.slice(0, 19).replace('T', ' '),
      message.state === 'dead' && message.lastError
        ? `${preview(message)}  (error: ${oneLine(message.lastError)})`
        : preview(message),
    ]),
  ]);

/** Every field of one message, body last and in full. */
export const formatMessage = (message: QueueMessageRecord): string[] => [
  `ID:           ${message.id}`,
  `State:        ${message.state}`,
  `Attempts:     ${message.attempts}`,
  `Created:      ${message.createdAt}`,
  `Deliver at:   ${message.deliverAt}`,
  ...(message.deadAt ? [`Dead since:   ${message.deadAt}`] : []),
  ...(message.lastError ? [`Last error:   ${message.lastError}`] : []),
  ...(message.groupKey ? [`Group:        ${message.groupKey}`] : []),
  ...(message.source ? [`Source:       ${message.source}`] : []),
  `Content type: ${message.contentType}`,
  ...Object.entries(message.headers).map(([name, value]) => `Header:       ${name}: ${value}`),
  '',
  message.encoding === 'base64' ? `<${message.sizeBytes} bytes, base64>\n${message.body}` : message.body,
];

/** Lists messages in one state, or prints one message in full when an ID is given. */
export const showMessages = (input: {
  readonly applicationId: string;
  readonly environment: string;
  readonly queue: string;
  readonly messageId: Option.Option<string>;
  readonly state: (typeof MESSAGE_STATES)[number];
  readonly limit: number;
  readonly offset: number;
  readonly json: boolean;
}) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const scope = { applicationId: input.applicationId, environment: input.environment };
    if (Option.isSome(input.messageId)) {
      const messageId = input.messageId.value;
      const message = yield* apiClient.request((client) => client.queues.getMessage(input.queue, messageId, scope));
      if (input.json) return yield* Console.log(JSON.stringify(message, null, 2));
      for (const line of formatMessage(message)) yield* Console.log(printable(line));
      return;
    }
    const { items, total } = yield* apiClient.request((client) =>
      client.queues.listMessages(input.queue, { state: input.state, limit: input.limit, offset: input.offset }, scope)
    );
    if (input.json) return yield* Console.log(JSON.stringify({ items, total }, null, 2));
    if (items.length === 0) {
      return yield* Console.log(input.state === 'dead' ? 'No dead letters.' : `No ${input.state} messages.`);
    }
    for (const line of formatMessageTable(items)) yield* Console.log(printable(line));
    if (input.offset + items.length < total) {
      yield* Console.error(
        `Showing ${input.offset + 1}-${input.offset + items.length} of ${total}. Next page: --offset ${input.offset + items.length}`
      );
    }
  });

/** Prints what went wrong while keeping the typed error, so the command still exits non-zero. */
const reportErrors =
  (action: string) =>
  <A, E extends { readonly _tag: string; readonly message: string; readonly statusCode?: number }, R>(
    self: Effect.Effect<A, E, R>
  ) =>
    Effect.tapError(self, (error) =>
      Console.error(
        error._tag === 'NotAuthenticatedError'
          ? 'You are not logged in. Run "gigadrive login" to authenticate.'
          : error._tag === 'ApiRequestError'
            ? `Failed to ${action}: ${error.message}${error.statusCode === 404 ? ' (check the queue name and --env)' : ''}`
            : error.message
      )
    );

const listCommand = Command.make('list', { app: appOption, env: envOption, json: jsonOption }, ({ app, env, json }) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const applicationId = yield* resolveApplication(app);
    const { items } = yield* apiClient.request((client) => client.queues.list({ applicationId, environment: env }));
    if (json) return yield* Console.log(JSON.stringify(items, null, 2));
    if (items.length === 0) return yield* Console.log(`No queues in ${env}.`);
    const count = (value: number | undefined) => String(value ?? '-');
    for (const line of formatTable([
      ['NAME', 'MODE', 'READY', 'SCHEDULED', 'WAITING', 'INFLIGHT', 'DEAD', 'STATUS'],
      ...items.map((queue) => [
        queue.name,
        queue.mode,
        count(queue.stats?.ready),
        count(queue.stats?.scheduled),
        count(queue.stats?.waiting),
        count(queue.stats?.inflight),
        count(queue.stats?.dead),
        queue.paused ? 'paused' : 'active',
      ]),
    ])) {
      yield* Console.log(printable(line));
    }
  }).pipe(reportErrors('list queues'))
).pipe(Command.withDescription('Queues of the environment with their depth and dead letters'));

const messagesCommand = Command.make(
  'messages',
  {
    queue: queueArg,
    messageId: Argument.String('message-id').pipe(
      Argument.withDescription('Print this message in full instead of listing'),
      Argument.optional
    ),
    state: Flag.Literals('state', MESSAGE_STATES).pipe(
      Flag.withDescription('Which messages to list; dead lists the dead letters (default: ready)'),
      Flag.withDefault('ready' as const)
    ),
    limit: limitOption,
    offset: offsetOption,
    app: appOption,
    env: envOption,
    json: jsonOption,
  },
  ({ app, env, ...rest }) =>
    Effect.gen(function* () {
      const applicationId = yield* resolveApplication(app);
      yield* showMessages({ applicationId, environment: env, ...rest });
    }).pipe(reportErrors('read messages'))
).pipe(Command.withDescription('List the messages of a queue in one state, or print one message'));

const deadLettersCommand = Command.make(
  'dead-letters',
  { queue: queueArg, limit: limitOption, offset: offsetOption, app: appOption, env: envOption, json: jsonOption },
  ({ app, env, ...rest }) =>
    Effect.gen(function* () {
      const applicationId = yield* resolveApplication(app);
      yield* showMessages({ applicationId, environment: env, messageId: Option.none(), state: 'dead', ...rest });
    }).pipe(reportErrors('read dead letters'))
).pipe(Command.withDescription('List the dead letters of a queue'));

const redriveCommand = Command.make(
  'redrive',
  {
    queue: queueArg,
    messageIds: Argument.String('message-id').pipe(
      Argument.withDescription('Dead letters to retry (default: all of them)'),
      Argument.atLeast(0)
    ),
    app: appOption,
    env: envOption,
  },
  ({ queue, messageIds, app, env }) =>
    Effect.gen(function* () {
      const apiClient = yield* ApiClientService;
      const applicationId = yield* resolveApplication(app);
      const { redrivenMessages } = yield* apiClient.request((client) =>
        client.queues.redrive(queue, messageIds.length > 0 ? [...messageIds] : undefined, {
          applicationId,
          environment: env,
        })
      );
      yield* Console.log(
        `Moved ${redrivenMessages} dead letter${redrivenMessages === 1 ? '' : 's'} back to ${queue} for another delivery.`
      );
    }).pipe(reportErrors('redrive dead letters'))
).pipe(Command.withDescription('Move dead letters back to the queue for another delivery'));

/** `gigadrive queues` — inspect queues, their messages and dead letters, and retry dead letters. */
export const queuesCommand = Command.make('queues', {}, () => Effect.void).pipe(
  Command.withDescription('Queue messages and dead letters of the linked application'),
  Command.withSubcommands([listCommand, messagesCommand, deadLettersCommand, redriveCommand])
);
