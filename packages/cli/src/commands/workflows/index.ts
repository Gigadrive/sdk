import type {
  WorkflowErrorRecord,
  WorkflowInfo,
  WorkflowRunRecord,
  WorkflowRunSummary,
  WorkflowStepRecord,
} from '@gigadrive/sdk';
import { Console, Effect, Option } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import { InvalidWorkflowOptionsError } from '../../errors';
import { formatTable } from '../../lib/microvm';
import { printable, printableJson } from '../../lib/terminal';
import { ApiClientService } from '../../services/api-client';
import { ProjectLinkService } from '../../services/project-link';

const RUN_STATUSES = ['queued', 'running', 'waiting', 'completed', 'failed', 'canceled'] as const;

const appOption = Flag.String('app').pipe(
  Flag.withAlias('a'),
  Flag.withDescription('Operate on this application (overrides the linked application)'),
  Flag.optional
);

const envOption = Flag.String('env').pipe(
  Flag.withAlias('e'),
  Flag.withDescription('Environment slug or ID the workflows live in (default: production)'),
  Flag.withDefault('production')
);

const jsonOption = Flag.Boolean('json').pipe(Flag.withDescription('Print the result as JSON'), Flag.withDefault(false));

const scopeOptions = { app: appOption, env: envOption, json: jsonOption };

const workflowArg = Argument.String('workflow').pipe(Argument.withDescription('Workflow name'));
const runArg = Argument.String('run-id').pipe(Argument.withDescription('Run ID'));

/** The application and environment every request names. */
const resolveScope = ({ app, env }: { readonly app: Option.Option<string>; readonly env: string }) =>
  Option.match(app, {
    onSome: (applicationId) => Effect.succeed(applicationId),
    onNone: () =>
      ProjectLinkService.use((projectLink) => projectLink.resolve(process.cwd())).pipe(
        Effect.map((link) => link.applicationId)
      ),
  }).pipe(Effect.map((applicationId) => ({ applicationId, environment: env })));

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** Text on one line. Names, keys and messages come from the application, and must not look like lines of ours. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const formatRows = (rows: readonly (readonly string[])[]) => formatTable(rows.map((row) => row.map(oneLine)));

const time = (iso: string | null) => (iso === null ? '-' : iso.slice(0, 19).replace('T', ' '));

const headline = (error: WorkflowErrorRecord) => `${error.name}: ${error.message}`;

const startedBy = ({ trigger, schedule }: WorkflowRunSummary) =>
  trigger === 'schedule' && schedule !== null ? `schedule ${schedule}` : trigger;

/** The table `workflows list` prints, header included. */
export const formatWorkflowTable = (workflows: readonly WorkflowInfo[]): string[] =>
  formatRows([
    ['NAME', 'QUEUED', 'RUNNING', 'WAITING', 'FAILED (24H)', 'NEXT RUN'],
    ...workflows.map(({ name, runs, schedules }) => [
      name,
      String(runs.queued),
      String(runs.running),
      String(runs.waiting),
      String(runs.failedLastDay),
      time(
        schedules
          .flatMap(({ enabled, nextRunAt }) => (enabled && nextRunAt !== null ? [nextRunAt] : []))
          .sort()
          .at(0) ?? null
      ),
    ]),
  ]);

/** The table `workflows runs` prints, header included. */
export const formatRunTable = (runs: readonly WorkflowRunSummary[]): string[] =>
  formatRows([
    ['ID', 'WORKFLOW', 'STATUS', 'CREATED', 'STARTED BY'],
    ...runs.map((run) => [
      run.id,
      run.workflow,
      run.status,
      time(run.createdAt),
      run.status === 'failed' && run.error ? `${startedBy(run)} (error: ${headline(run.error)})` : startedBy(run),
    ]),
  ]);

/** What a step waits for, what it started, or why it failed. */
const stepNote = (step: WorkflowStepRecord) =>
  [
    step.event === null ? null : `event ${step.event}`,
    step.childRunId === null ? null : `run ${step.childRunId}`,
    // The time a step carries while it waits for a run is only when the platform looks again.
    step.wakeAt === null || step.type === 'invoke' ? null : `until ${time(step.wakeAt)}`,
    step.error === null ? null : `error: ${headline(step.error)}`,
  ]
    .filter((part) => part !== null)
    .join(', ');

const section = (title: string, value: unknown) => (value === undefined ? [] : ['', `${title}:`, printableJson(value)]);

/** Everything known about one run: its facts, its steps, then what went in and out. */
export const formatRun = (run: WorkflowRunRecord): string[] => [
  ...(
    [
      ['ID', run.id],
      ['Workflow', run.workflow],
      ['Status', run.status],
      ['Started by', `${startedBy(run)}${run.parentRunId === null ? '' : ` (run ${run.parentRunId})`}`],
      ['Attempt', String(run.attempt)],
      ['Created', run.createdAt],
      ['Started', run.startedAt],
      ['Finished', run.finishedAt],
      ['Continues', run.wakeAt],
      ['Deployment', run.deploymentId],
      ['Key', run.concurrencyKey],
    ] as const
  ).flatMap(([label, value]) => (value === null ? [] : [`${`${label}:`.padEnd(12)}${oneLine(value)}`])),
  ...(run.error === null
    ? []
    : ['', 'Error:', ...(run.error.stack ?? headline(run.error)).split('\n').map((line) => `  ${line}`)]),
  ...(run.steps.length === 0
    ? []
    : [
        '',
        ...formatRows([
          ['STEP', 'TYPE', 'STATUS', 'ATTEMPT', 'STARTED', 'NOTE'],
          ...run.steps.map((step) => [
            step.id,
            step.type,
            step.status,
            String(step.attempt),
            time(step.startedAt),
            stepNote(step),
          ]),
        ]),
      ]),
  ...section('Input', run.input),
  ...section('Output', run.output),
];

const print = (lines: readonly string[]) =>
  Effect.forEach(lines, (line) => Console.log(printable(line)), { discard: true });
const printJson = (value: unknown) => Console.log(printableJson(value));

/** Prints what went wrong while keeping the typed error, so the command still exits non-zero. */
const reportErrors =
  (action: string, unknownHint: string) =>
  <A, E extends { readonly _tag: string; readonly message: string; readonly statusCode?: number }, R>(
    self: Effect.Effect<A, E, R>
  ) =>
    Effect.tapError(self, (error) =>
      Console.error(
        printable(
          error._tag === 'NotAuthenticatedError'
            ? 'You are not logged in. Run "gigadrive login" to authenticate.'
            : error._tag === 'ApiRequestError'
              ? `Failed to ${action}: ${error.message}${error.statusCode === 404 ? ` (check the ${unknownHint} and --env)` : ''}`
              : error.message
        )
      )
    );

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/** Parses the JSON of `--input` or `--payload`. Without the flag the run or the event gets none. */
const parseJson = (flag: string, text: Option.Option<string>) =>
  Option.match(text, {
    onNone: () => Effect.succeed(undefined),
    onSome: (json) =>
      Effect.try({
        try: () => JSON.parse(json) as unknown,
        catch: () =>
          new InvalidWorkflowOptionsError({
            message: `${flag} must be valid JSON. Put a text in double quotes, such as '"hello"'.`,
          }),
      }),
  });

const DELAY_UNIT_SECONDS = { s: 1, m: 60, h: 3_600, d: 86_400 };

/** Parses `--delay`. A bare number is refused because its unit would be ambiguous. */
const parseDelay = (text: Option.Option<string>) =>
  Option.match(text, {
    onNone: () => Effect.succeed(undefined),
    onSome: (delay) => {
      const [, amount, unit] = /^(\d+)([smhd])$/.exec(delay.trim()) ?? [];
      return amount === undefined || unit === undefined
        ? Effect.fail(
            new InvalidWorkflowOptionsError({
              message: `--delay must be a duration with a unit, such as 90s, 10m, 1h or 7d (got "${delay}").`,
            })
          )
        : Effect.succeed(Number(amount) * DELAY_UNIT_SECONDS[unit as keyof typeof DELAY_UNIT_SECONDS]);
    },
  });

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const listCommand = Command.make('list', scopeOptions, ({ json, ...target }) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const scope = yield* resolveScope(target);
    const { items } = yield* apiClient.request((client) => client.workflows.list(scope));
    if (json) return yield* printJson(items);
    if (items.length === 0) return yield* Console.log(`No workflows in ${target.env}.`);
    yield* print(formatWorkflowTable(items));
  }).pipe(reportErrors('list workflows', 'application'))
).pipe(Command.withDescription('Workflows of the environment with their unfinished runs and next scheduled run'));

const runsCommand = Command.make(
  'runs',
  {
    workflow: workflowArg.pipe(Argument.optional),
    status: Flag.Literals('status', RUN_STATUSES).pipe(Flag.withDescription('Only runs in this state'), Flag.optional),
    limit: Flag.Int('limit').pipe(
      Flag.withAlias('n'),
      Flag.withDescription('Runs to list, 1 to 100 (default: 50)'),
      Flag.withDefault(50)
    ),
    cursor: Flag.String('cursor').pipe(
      Flag.withDescription('Continue with older runs from a previous page'),
      Flag.optional
    ),
    ...scopeOptions,
  },
  ({ workflow, status, limit, cursor, json, ...target }) =>
    Effect.gen(function* () {
      const apiClient = yield* ApiClientService;
      const scope = yield* resolveScope(target);
      const page = yield* apiClient.request((client) =>
        client.workflows.listRuns(
          {
            workflow: Option.getOrUndefined(workflow),
            status: Option.getOrUndefined(status),
            cursor: Option.getOrUndefined(cursor),
            limit,
          },
          scope
        )
      );
      if (json) return yield* printJson(page);
      if (page.items.length === 0) return yield* Console.log('No runs.');
      yield* print(formatRunTable(page.items));
      if (page.nextCursor !== null) yield* Console.error(`Older runs: --cursor ${page.nextCursor}`);
    }).pipe(reportErrors('list runs', 'workflow name'))
).pipe(Command.withDescription('List runs, newest first, of one workflow or of all of them'));

const getCommand = Command.make('get', { runId: runArg, ...scopeOptions }, ({ runId, json, ...target }) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const scope = yield* resolveScope(target);
    const run = yield* apiClient.request((client) => client.workflows.getRun(runId, scope));
    yield* json ? printJson(run) : print(formatRun(run));
  }).pipe(reportErrors('read the run', 'run ID'))
).pipe(Command.withDescription('Print one run with its steps, input and output'));

const startCommand = Command.make(
  'start',
  {
    workflow: workflowArg,
    input: Flag.String('input').pipe(
      Flag.withAlias('i'),
      Flag.withDescription('Input of the run, as JSON'),
      Flag.optional
    ),
    delay: Flag.String('delay').pipe(
      Flag.withDescription('Start this much later: 90s, 10m, 1h, 7d (up to one year)'),
      Flag.optional
    ),
    idempotencyKey: Flag.String('idempotency-key').pipe(
      Flag.withDescription('Starting again with the same key returns the first run'),
      Flag.optional
    ),
    concurrencyKey: Flag.String('concurrency-key').pipe(
      Flag.withDescription('Runs with the same key share the limit per key'),
      Flag.optional
    ),
    ...scopeOptions,
  },
  ({ workflow, input, delay, idempotencyKey, concurrencyKey, json, ...target }) =>
    Effect.gen(function* () {
      const run = {
        input: yield* parseJson('--input', input),
        delaySeconds: yield* parseDelay(delay),
        idempotencyKey: Option.getOrUndefined(idempotencyKey),
        concurrencyKey: Option.getOrUndefined(concurrencyKey),
      };
      const apiClient = yield* ApiClientService;
      const scope = yield* resolveScope(target);
      const started = yield* apiClient.request((client) => client.workflows.start(workflow, run, scope));
      if (json) return yield* printJson(started);
      yield* Console.log(
        started.created ? `Started run ${started.runId}.` : `This key already has a run: ${started.runId}.`
      );
    }).pipe(reportErrors('start a run', 'workflow name'))
).pipe(Command.withDescription('Start a run of a workflow'));

const cancelCommand = Command.make('cancel', { runId: runArg, ...scopeOptions }, ({ runId, json, ...target }) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const scope = yield* resolveScope(target);
    const run = yield* apiClient.request((client) => client.workflows.cancelRun(runId, scope));
    if (json) return yield* printJson(run);
    // A run that was over before keeps the state it ended in.
    yield* Console.log(
      run.status === 'canceled' ? `Run ${run.id} is canceled.` : `Run ${run.id} was already over: ${run.status}.`
    );
  }).pipe(reportErrors('cancel the run', 'run ID'))
).pipe(Command.withDescription('End a run and the runs it waits for'));

const retryCommand = Command.make('retry', { runId: runArg, ...scopeOptions }, ({ runId, json, ...target }) =>
  Effect.gen(function* () {
    const apiClient = yield* ApiClientService;
    const scope = yield* resolveScope(target);
    const run = yield* apiClient.request((client) => client.workflows.retryRun(runId, scope));
    if (json) return yield* printJson(run);
    yield* Console.log(`Run ${run.id} continues after its last finished step.`);
  }).pipe(reportErrors('retry the run', 'run ID'))
).pipe(Command.withDescription('Run a failed or canceled run again from its first unfinished step'));

const eventCommand = Command.make(
  'event',
  {
    runId: runArg,
    name: Argument.String('name').pipe(Argument.withDescription('Name of the event the run waits for')),
    payload: Flag.String('payload').pipe(
      Flag.withAlias('p'),
      Flag.withDescription('Payload of the event, as JSON'),
      Flag.optional
    ),
    id: Flag.String('id').pipe(Flag.withDescription('A second event with the same ID is ignored'), Flag.optional),
    ...scopeOptions,
  },
  ({ runId, name, payload, id, json, ...target }) =>
    Effect.gen(function* () {
      const event = { name, payload: yield* parseJson('--payload', payload), id: Option.getOrUndefined(id) };
      const apiClient = yield* ApiClientService;
      const scope = yield* resolveScope(target);
      const sent = yield* apiClient.request((client) => client.workflows.sendEvent(runId, event, scope));
      if (json) return yield* printJson(sent);
      yield* Console.log(`Sent ${name} to run ${runId}.`);
    }).pipe(reportErrors('send the event', 'run ID'))
).pipe(Command.withDescription('Send an event to a run that waits for one'));

/** `gigadrive workflows`: list workflows and their runs, start runs, and cancel, retry or signal one. */
export const workflowsCommand = Command.make('workflows', {}, () => Effect.void).pipe(
  Command.withDescription('Workflows of the linked application and their runs'),
  Command.withSubcommands([
    listCommand,
    runsCommand,
    getCommand,
    startCommand,
    cancelCommand,
    retryCommand,
    eventCommand,
  ])
);
