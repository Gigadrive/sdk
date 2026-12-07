import type { ApplicationLogEntry, GigadriveClient } from '@gigadrive/sdk';
import { Console, Effect, Layer, Option, Result } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../errors';
import { ApiClientService } from '../../services/api-client';
import { formatLogEntry, logsQueryFromFlags, showLogs, type LogsFlags } from './index';

const apiLayer = (client: unknown) =>
  Layer.succeed(
    ApiClientService,
    ApiClientService.of({
      getClient: Effect.succeed(client as GigadriveClient),
      request: <A>(run: (client: GigadriveClient) => Promise<A>) =>
        Effect.tryPromise({
          try: () => run(client as GigadriveClient),
          catch: (error) =>
            error instanceof ApiRequestError ? error : new ApiRequestError({ message: String(error) }),
        }),
    })
  );

const captureConsole = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const console: Console.Console = {
    ...globalThis.console,
    log: (...args: ReadonlyArray<unknown>) => void stdout.push(args.join(' ')),
    error: (...args: ReadonlyArray<unknown>) => void stderr.push(args.join(' ')),
  };
  return { stdout, stderr, console };
};

const noFlags: LogsFlags = {
  since: Option.none(),
  limit: 50,
  kind: 'all',
  stream: Option.none(),
  status: Option.none(),
  method: Option.none(),
  path: Option.none(),
  search: Option.none(),
  deployment: Option.none(),
  cursor: Option.none(),
};

const runtimeEntry = (occurredAt: string, message: string): ApplicationLogEntry => ({
  kind: 'runtime',
  id: `log-${occurredAt}`,
  occurredAt,
  stream: 'stderr',
  message,
  networkRequestId: null,
  source: null,
  deploymentFunction: { id: 'fn-1', name: 'api', path: '/api' },
});

const requestEntry: ApplicationLogEntry = {
  kind: 'request',
  id: 'req-1',
  occurredAt: '2026-12-07T10:00:00.000Z',
  request: {
    id: 'req-1',
    application: { id: 'app-1', name: 'Shop' },
    deployment: null,
    deploymentFunction: null,
    deploymentAsset: null,
    storageBucket: null,
    storageObject: null,
    request: {
      method: 'POST',
      hostname: 'shop.example.com',
      path: '/api/checkout',
      query: null,
      protocol: 'https',
      country: null,
      userAgent: null,
      referer: null,
    },
    response: { status: 500, cacheStatus: null, cacheHit: null, region: null, edgeLocation: null },
    metrics: { requestBodyBytes: null, responseBodyBytes: null, bytesSent: null, durationMs: 41.6 },
    startedAt: '2026-12-07T10:00:00.000Z',
    completedAt: null,
  },
  messages: {
    count: 2,
    stderrCount: 1,
    latest: {
      message: 'TypeError: cart is undefined\n',
      stream: 'stderr',
      loggedAt: '2026-12-07T10:00:00.040Z',
      source: 'runtime',
      sidecar: null,
      code: null,
    },
  },
};

describe('logsQueryFromFlags', () => {
  const run = (flags: Partial<LogsFlags>) =>
    Effect.runSync(Effect.result(logsQueryFromFlags({ ...noFlags, ...flags })));

  it('converts --since to minutes', () => {
    expect(run({ since: Option.some('90') })).toEqual(Result.succeed({ limit: 50, sinceMinutes: 90 }));
    expect(run({ since: Option.some('2h') })).toEqual(Result.succeed({ limit: 50, sinceMinutes: 120 }));
    expect(run({ since: Option.some('7d') })).toEqual(Result.succeed({ limit: 50, sinceMinutes: 7 * 24 * 60 }));
  });

  it('refuses a --since the API would refuse', () => {
    for (const since of ['0m', '31d', 'yesterday', '1w']) {
      const result = run({ since: Option.some(since) });
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidLogsOptionsError');
    }
  });

  it('reads --status as an exact code or a family', () => {
    expect(run({ status: Option.some('404') })).toEqual(Result.succeed({ limit: 50, status: 404 }));
    expect(run({ status: Option.some('5XX') })).toEqual(Result.succeed({ limit: 50, statusFamilies: [5] }));
    expect(Result.isFailure(run({ status: Option.some('error') }))).toBe(true);
  });

  it('maps the remaining filters onto the API query', () => {
    expect(
      run({
        kind: 'runtime',
        stream: Option.some('stderr'),
        method: Option.some('post'),
        path: Option.some('/api'),
        search: Option.some('timeout'),
        deployment: Option.some('dep-1'),
        cursor: Option.some('cursor-1'),
        limit: 10,
      })
    ).toEqual(
      Result.succeed({
        limit: 10,
        kind: 'runtime',
        streams: ['stderr'],
        methods: ['POST'],
        pathPrefix: '/api',
        search: 'timeout',
        deploymentId: 'dep-1',
        cursor: 'cursor-1',
      })
    );
  });

  it('refuses a --limit outside 1 to 200', () => {
    expect(Result.isFailure(run({ limit: 0 }))).toBe(true);
    expect(Result.isFailure(run({ limit: 201 }))).toBe(true);
  });
});

describe('formatLogEntry', () => {
  it('prints a request with its status, duration and latest log line', () => {
    expect(formatLogEntry(requestEntry)).toBe(
      '2026-12-07 10:00:00  POST    500  shop.example.com/api/checkout  42ms  (2 log lines, 1 stderr; latest stderr: TypeError: cart is undefined)'
    );
  });

  it('prints a runtime line with its stream and function', () => {
    expect(formatLogEntry(runtimeEntry('2026-12-07T10:00:01.000Z', 'connection reset\n'))).toBe(
      '2026-12-07 10:00:01  stderr  [api] connection reset'
    );
  });
});

describe('showLogs', () => {
  it('resolves --env to an environment ID and prints the page oldest first', async () => {
    const list = vi.fn().mockResolvedValue({
      items: [runtimeEntry('2026-12-07T10:00:02.000Z', 'second'), runtimeEntry('2026-12-07T10:00:01.000Z', 'first')],
      nextCursor: 'older',
    });
    const client = {
      applications: {
        environments: vi.fn().mockResolvedValue({
          items: [
            {
              id: 'env-prod',
              name: 'Production',
              slug: 'production',
              type: 'production',
              branchPatterns: [],
              createdAt: '',
              updatedAt: '',
            },
          ],
          total: 1,
        }),
        logs: { list },
      },
    };
    const output = captureConsole();

    await showLogs({
      applicationId: 'app-1',
      environment: Option.some('Production'),
      json: false,
      flags: { ...noFlags, kind: 'runtime' },
    }).pipe(
      Effect.provideService(Console.Console, output.console),
      Effect.provide(apiLayer(client)),
      Effect.runPromise
    );

    expect(list).toHaveBeenCalledWith('app-1', { limit: 50, kind: 'runtime', environmentId: 'env-prod' });
    expect(output.stdout).toEqual([
      '2026-12-07 10:00:01  stderr  [api] first',
      '2026-12-07 10:00:02  stderr  [api] second',
    ]);
    expect(output.stderr.join('\n')).toContain('--cursor older');
  });

  it('prints exactly the API page with --json', async () => {
    const page = { items: [requestEntry], nextCursor: null };
    const client = { applications: { logs: { list: vi.fn().mockResolvedValue(page) } } };
    const output = captureConsole();

    await showLogs({ applicationId: 'app-1', environment: Option.none(), json: true, flags: noFlags }).pipe(
      Effect.provideService(Console.Console, output.console),
      Effect.provide(apiLayer(client)),
      Effect.runPromise
    );

    expect(output.stdout).toHaveLength(1);
    expect(JSON.parse(output.stdout[0])).toEqual(page);
  });
});
