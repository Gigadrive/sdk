import * as NodeServices from '@effect/platform-node/NodeServices';
import { GigadriveClient, type WorkflowRunRecord } from '@gigadrive/sdk';
import { Console, Effect, Layer, Result } from 'effect';
import { Command } from 'effect/cli';
import { describe, expect, it } from 'vitest';
import { ProjectNotLinkedError } from '../../errors';
import { ApiClientService, toApiRequestError } from '../../services/api-client';
import { ProjectLinkService } from '../../services/project-link';
import { workflowsCommand } from './index';

const RUN_ID = '01989b3c-7d1e-7000-8000-0000000000a1';
const CHILD_ID = '01989b3c-7d1e-7000-8000-0000000000b2';

interface Call {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: unknown;
}

/** Runs `gigadrive workflows <args>` through the real parser and SDK client, against a fake API. */
const run = async (
  args: readonly string[],
  answer: unknown,
  { status = 200, linked = true }: { status?: number; linked?: boolean } = {}
) => {
  const calls: Call[] = [];
  const client = new GigadriveClient({
    baseUrl: 'https://api.test',
    bearerToken: 'token',
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const text = await request.text();
      calls.push({
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: text === '' ? undefined : (JSON.parse(text) as unknown),
      });
      return Response.json(answer, { status });
    },
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const console: Console.Console = {
    ...globalThis.console,
    log: (...lines: readonly unknown[]) => void stdout.push(lines.join(' ')),
    error: (...lines: readonly unknown[]) => void stderr.push(lines.join(' ')),
  };
  const services = Layer.mergeAll(
    Layer.succeed(
      ApiClientService,
      ApiClientService.of({
        getClient: Effect.succeed(client),
        request: <A>(call: (client: GigadriveClient) => Promise<A>) =>
          Effect.tryPromise({ try: () => call(client), catch: toApiRequestError }),
      })
    ),
    Layer.succeed(ProjectLinkService, {
      resolve: () =>
        linked
          ? Effect.succeed({ applicationId: 'linked-app', organizationId: 'org-1' })
          : Effect.fail(new ProjectNotLinkedError({ message: 'This directory is not linked.', directory: '/' })),
    } as unknown as ProjectLinkService['Service']),
    NodeServices.layer
  );
  const cli = Command.runWith(Command.make('gigadrive').pipe(Command.withSubcommands([workflowsCommand])), {
    version: '0.0.0',
  });
  const result = await Effect.runPromise(
    Effect.result(
      cli(['workflows', ...args]).pipe(Effect.provideService(Console.Console, console), Effect.provide(services))
    )
  );
  return { calls, stdout, stderr, failed: Result.isFailure(result) };
};

const summary = {
  id: RUN_ID,
  workflow: 'crawl-site',
  status: 'completed',
  trigger: 'api',
  schedule: null,
  attempt: 1,
  error: null,
  idempotencyKey: null,
  concurrencyKey: null,
  deploymentId: null,
  parentRunId: null,
  wakeAt: null,
  createdAt: '2026-12-01T12:00:00.000Z',
  startedAt: '2026-12-01T12:00:01.000Z',
  finishedAt: '2026-12-01T12:00:03.000Z',
} as const;

const step = {
  id: 'fetch',
  type: 'run',
  status: 'completed',
  attempt: 1,
  error: null,
  event: null,
  childRunId: null,
  wakeAt: null,
  startedAt: '2026-12-01T12:00:01.000Z',
  finishedAt: '2026-12-01T12:00:02.000Z',
} as const;

const schedule = { cron: '0 3 * * *', timezone: 'UTC', enabled: true };
const workflow = {
  name: 'crawl-site',
  schedules: [
    { ...schedule, name: 'late', nextRunAt: '2026-12-03T03:00:00.000Z' },
    { ...schedule, name: 'next', nextRunAt: '2026-12-02T03:00:00.000Z' },
    { ...schedule, name: 'paused', enabled: false, nextRunAt: '2026-12-01T03:00:00.000Z' },
  ],
  runs: { queued: 1, running: 2, waiting: 3, failedLastDay: 4 },
};

describe('workflows list', () => {
  it('shows what is open and the next run of an enabled schedule', async () => {
    const { calls, stdout } = await run(['list'], {
      items: [workflow, { ...workflow, name: 'send-digest', schedules: [] }],
      total: 2,
    });

    expect(calls).toEqual([
      {
        method: 'GET',
        path: '/applications/linked-app/workflows',
        query: { environment: 'production' },
        body: undefined,
      },
    ]);
    expect(stdout).toEqual([
      'NAME         QUEUED  RUNNING  WAITING  FAILED (24H)  NEXT RUN',
      'crawl-site   1       2        3        4             2026-12-02 03:00:00',
      'send-digest  1       2        3        4             -',
    ]);
  });

  it('says when there are none, and reads the application and environment it is told', async () => {
    const { calls, stdout } = await run(
      ['list', '--app', 'app-2', '-e', 'staging'],
      { items: [], total: 0 },
      { linked: false }
    );

    expect(calls[0]).toMatchObject({ path: '/applications/app-2/workflows', query: { environment: 'staging' } });
    expect(stdout).toEqual(['No workflows in staging.']);
  });

  it('explains a directory without a linked application', async () => {
    const { calls, stderr, failed } = await run(['list'], {}, { linked: false });

    expect(calls).toEqual([]);
    expect(stderr).toEqual(['This directory is not linked.']);
    expect(failed).toBe(true);
  });
});

describe('workflows runs', () => {
  it('filters, says why runs failed, and points at older ones', async () => {
    const { calls, stdout, stderr } = await run(
      ['runs', 'crawl-site', '--status', 'failed', '-n', '2', '--cursor', 'before'],
      {
        items: [
          { ...summary, status: 'failed', error: { name: 'TypeError', message: 'fetch\nfailed\u001b[2J' } },
          { ...summary, id: CHILD_ID, trigger: 'schedule', schedule: 'nightly' },
        ],
        nextCursor: 'after',
      }
    );

    expect(calls[0]).toMatchObject({
      path: '/applications/linked-app/workflow-runs',
      query: { environment: 'production', workflow: 'crawl-site', status: 'failed', limit: '2', cursor: 'before' },
    });
    expect(stdout.slice(1)).toEqual([
      // What an application throws cannot drive the terminal.
      `${RUN_ID}  crawl-site  failed     2026-12-01 12:00:00  api (error: TypeError: fetch failed\\x1b[2J)`,
      `${CHILD_ID}  crawl-site  completed  2026-12-01 12:00:00  schedule nightly`,
    ]);
    expect(stderr).toEqual(['Older runs: --cursor after']);
  });

  it('lists the runs of every workflow without filters', async () => {
    const { calls, stdout } = await run(['runs'], { items: [], nextCursor: null });

    expect(calls[0]?.query).toEqual({ environment: 'production', limit: '50' });
    expect(stdout).toEqual(['No runs.']);
  });

  it('refuses a status that does not exist', async () => {
    const { calls, failed } = await run(['runs', '--status', 'stuck'], {});

    expect(calls).toEqual([]);
    expect(failed).toBe(true);
  });
});

describe('workflows get', () => {
  it('prints the facts, the steps with what they wait for, the input and the output', async () => {
    const record: WorkflowRunRecord = {
      ...summary,
      trigger: 'workflow',
      parentRunId: CHILD_ID,
      error: { name: 'Error', message: 'Boom', stack: 'Error: Boom\n    at crawl (crawl.ts:4:9)' },
      input: { url: 'https://example.com' },
      output: null,
      steps: [
        { ...step, output: 1 },
        { ...step, id: 'child', type: 'invoke', status: 'waiting', childRunId: CHILD_ID, wakeAt: summary.createdAt },
        { ...step, id: 'approval', type: 'event', status: 'waiting', event: 'approved', wakeAt: summary.finishedAt },
        { ...step, id: 'store', status: 'failed', attempt: 3, error: { name: 'Error', message: 'Full' } },
      ],
    };
    const { calls, stdout } = await run(['get', RUN_ID], record);

    expect(calls[0]).toMatchObject({ method: 'GET', path: `/applications/linked-app/workflow-runs/${RUN_ID}` });
    const text = stdout.join('\n');
    expect(text).toContain(`Started by: workflow (run ${CHILD_ID})`);
    expect(text).toContain('Error:\n  Error: Boom\n      at crawl (crawl.ts:4:9)');
    expect(text).toContain(
      [
        'STEP      TYPE    STATUS     ATTEMPT  STARTED              NOTE',
        'fetch     run     completed  1        2026-12-01 12:00:01',
        `child     invoke  waiting    1        2026-12-01 12:00:01  run ${CHILD_ID}`,
        'approval  event   waiting    1        2026-12-01 12:00:01  event approved, until 2026-12-01 12:00:03',
        'store     run     failed     3        2026-12-01 12:00:01  error: Error: Full',
      ].join('\n')
    );
    expect(text).toContain('Input:\n{\n  "url": "https://example.com"\n}');
    expect(text.endsWith('Output:\nnull')).toBe(true);
    expect(text).not.toContain('Deployment:');
  });

  it('keeps names, keys and messages of the application from looking like lines of its own', async () => {
    const forged = 'x\nStatus:     completed\u001b[2J\u009b2J';
    const record = {
      ...summary,
      status: 'failed',
      concurrencyKey: forged,
      error: { name: 'Error', message: forged, stack: forged },
      input: forged,
      steps: [{ ...step, id: forged, type: 'event', event: forged, error: { name: 'Error', message: forged } }],
    };
    for (const args of [['get', RUN_ID], ['get', RUN_ID, '--json'], ['runs']]) {
      const { stdout } = await run(args, args[0] === 'runs' ? { items: [record], nextCursor: null } : record);
      const text = stdout.join('\n');

      expect(text).not.toMatch(/^Status:\s+completed/m);
      // eslint-disable-next-line no-control-regex
      expect(text).not.toMatch(/[\u001b\u009b]/);
    }
  });

  it('prints the record as it is with --json', async () => {
    const record = { ...summary, steps: [] };

    expect(JSON.parse((await run(['get', RUN_ID, '--json'], record)).stdout.join('\n'))).toEqual(record);
  });

  it('says what to check when there is no such run', async () => {
    const { stderr, failed } = await run(
      ['get', RUN_ID],
      { error: 'Run not found', code: 'run_not_found' },
      { status: 404 }
    );

    expect(stderr).toEqual(['Failed to read the run: Run not found (check the run ID and --env)']);
    expect(failed).toBe(true);
  });
});

describe('workflows start', () => {
  it('sends the parsed input, the delay in seconds and the keys', async () => {
    const { calls, stdout } = await run(
      [
        ...['start', 'crawl-site', '--input', '{"url":"https://example.com"}', '--delay', '2h'],
        ...['--idempotency-key', 'example.com', '--concurrency-key', 'crawler'],
      ],
      { runId: RUN_ID, created: true }
    );

    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/applications/linked-app/workflows/crawl-site/runs',
        query: {},
        body: {
          environment: 'production',
          input: { url: 'https://example.com' },
          delaySeconds: 7_200,
          idempotencyKey: 'example.com',
          concurrencyKey: 'crawler',
        },
      },
    ]);
    expect(stdout).toEqual([`Started run ${RUN_ID}.`]);
  });

  it('starts without an input, and says when the key already had a run', async () => {
    const { calls, stdout } = await run(['start', 'crawl-site'], { runId: RUN_ID, created: false });

    expect(calls[0]?.body).not.toHaveProperty('input');
    expect(stdout).toEqual([`This key already has a run: ${RUN_ID}.`]);
  });

  it.each([
    [['--input', '{url: 1}'], /^--input must be valid JSON/],
    [['--delay', '90'], /^--delay must be a duration with a unit/],
    [['--delay', 'soon'], /got "soon"/],
  ])('refuses %j before asking the API', async (flags, message) => {
    const { calls, stderr, failed } = await run(['start', 'crawl-site', ...flags], {});

    expect(calls).toEqual([]);
    expect(stderr).toEqual([expect.stringMatching(message)]);
    expect(failed).toBe(true);
  });
});

describe('workflows cancel, retry and event', () => {
  it('cancels a run, or says how it had ended', async () => {
    const canceled = await run(['cancel', RUN_ID], { ...summary, status: 'canceled' });
    expect(canceled.calls[0]).toMatchObject({
      method: 'POST',
      path: `/applications/linked-app/workflow-runs/${RUN_ID}/cancel`,
      body: { environment: 'production' },
    });
    expect(canceled.stdout).toEqual([`Run ${RUN_ID} is canceled.`]);

    expect((await run(['cancel', RUN_ID], summary)).stdout).toEqual([`Run ${RUN_ID} was already over: completed.`]);
  });

  it('retries a run, and passes on why it cannot', async () => {
    const retried = await run(['retry', RUN_ID], { ...summary, status: 'queued' });
    expect(retried.calls[0]?.path).toBe(`/applications/linked-app/workflow-runs/${RUN_ID}/retry`);
    expect(retried.stdout).toEqual([`Run ${RUN_ID} continues after its last finished step.`]);

    const refused = await run(['retry', RUN_ID], { error: 'The run is not over' }, { status: 409 });
    expect(refused.stderr).toEqual(['Failed to retry the run: The run is not over']);
    expect(refused.failed).toBe(true);
  });

  it('sends an event with its payload and id', async () => {
    const { calls, stdout } = await run(['event', RUN_ID, 'approved', '--payload', '{"by":"jane"}', '--id', 'hook-1'], {
      eventId: 'event-1',
    });

    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: `/applications/linked-app/workflow-runs/${RUN_ID}/events`,
      body: { environment: 'production', name: 'approved', payload: { by: 'jane' }, id: 'hook-1' },
    });
    expect(stdout).toEqual([`Sent approved to run ${RUN_ID}.`]);
  });
});
