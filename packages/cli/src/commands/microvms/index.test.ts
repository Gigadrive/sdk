import * as NodeServices from '@effect/platform-node/NodeServices';
import type { MicroVmSnapshot } from '@gigadrive/sdk';
import { GigadriveClient, type MicroVmInfo } from '@gigadrive/sdk';
import { Effect, Layer, Option, References, Result } from 'effect';
import { Command } from 'effect/cli';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeArgv } from '../../lib/argv';
import type { SessionIo } from '../../lib/microvm-session';
import { ApiClientService, toApiRequestError } from '../../services/api-client';
import { ProjectLinkService } from '../../services/project-link';
import {
  addWebhook,
  copyFiles,
  createImage,
  createInput,
  createMicroVm,
  createVolume,
  describeMicroVmMetrics,
  errorMessage,
  execInMicroVm,
  extendMicroVm,
  forkMicroVm,
  isTransientCopyError,
  listMicroVms,
  listSnapshots,
  microvmsCommand,
  parseDuration,
  parseInjectFlags,
  pauseMicroVm,
  removeImage,
  requireId,
  resumeMicroVm,
  snapshotMicroVm,
  updateMicroVmNetwork,
  type CreateFlags,
  type ExecFlags,
} from './index';

// ---------------------------------------------------------------------------
// Fixtures: a real SDK client on a mocked fetch
// ---------------------------------------------------------------------------

const vmInfo = (overrides: Partial<MicroVmInfo> = {}): MicroVmInfo => ({
  id: 'vm-1',
  slug: 'abc',
  applicationId: 'app-1',
  organizationId: 'org-1',
  status: 'running',
  image: { id: 'img', name: 'node22' },
  vcpus: 1,
  memoryMb: 2048,
  diskMb: 10240,
  region: 'fr-par',
  ports: [],
  network: { egress: 'allow' },
  metadata: {},
  timeoutMs: 300_000,
  expiresAt: '2026-10-23T12:05:00.000Z',
  createdAt: '2026-10-23T12:00:00.000Z',
  startedAt: '2026-10-23T12:00:01.000Z',
  stoppedAt: null,
  stopReason: null,
  ...overrides,
});

const commandInfo = (overrides: Record<string, unknown> = {}) => ({
  id: 'cmd_1',
  cmd: 'ls',
  args: [],
  cwd: '/workspace',
  user: 'user',
  status: 'running',
  exitCode: null,
  signal: null,
  timedOut: false,
  pid: 7,
  pty: false,
  startedAt: '2026-10-23T12:00:00.000Z',
  finishedAt: null,
  ...overrides,
});

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const b64 = (text: string) => Buffer.from(text).toString('base64');

const sse = (...events: Array<[string, unknown]>) =>
  new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });

type Route = (url: URL, init: RequestInit | undefined) => Response | Promise<Response> | undefined;

/** A client whose fetch answers from `routes` (first match wins) and records every request. */
const fakeApi = (...routes: Route[]) => {
  const calls: Array<{ method: string; url: URL; body: unknown }> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    let body: unknown = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body) as unknown;
      } catch {
        // A raw text body; keep it as is.
      }
    }
    calls.push({ method: init?.method ?? 'GET', url, body });
    for (const route of routes) {
      const response = await route(url, init);
      if (response) return response;
    }
    return json({ error: `No route for ${init?.method ?? 'GET'} ${url.pathname}` }, 404);
  });
  const client = new GigadriveClient({ bearerToken: 'token', baseUrl: 'https://api.test', fetch });
  const layer = Layer.mergeAll(
    Layer.succeed(
      ApiClientService,
      ApiClientService.of({
        getClient: Effect.succeed(client),
        request: <A>(run: (client: GigadriveClient) => Promise<A>) =>
          Effect.tryPromise({ try: () => run(client), catch: toApiRequestError }),
      })
    ),
    Layer.succeed(
      ProjectLinkService,
      ProjectLinkService.of({
        load: () => Effect.succeed(Option.some({ applicationId: 'app-linked' })),
        resolve: () => Effect.die('ProjectLinkService.resolve is not used by these tests'),
        save: () => Effect.die('ProjectLinkService.save is not used by these tests'),
        remove: () => Effect.die('ProjectLinkService.remove is not used by these tests'),
      })
    ),
    NodeServices.layer,
    Layer.succeed(References.MinimumLogLevel, 'None')
  );
  return { calls, fetch, layer };
};

const route =
  (method: string, path: string | RegExp, respond: (url: URL, init: RequestInit | undefined) => Response): Route =>
  (url, init) =>
    (init?.method ?? 'GET') === method && (typeof path === 'string' ? url.pathname === path : path.test(url.pathname))
      ? respond(url, init)
      : undefined;

const run = <A, E>(
  effect: Effect.Effect<A, E, ApiClientService | ProjectLinkService | NodeServices.NodeServices>,
  layer: Layer.Layer<ApiClientService | ProjectLinkService | NodeServices.NodeServices>
) => Effect.runPromise(Effect.result(effect.pipe(Effect.provide(layer))));

const createFlags = (overrides: Partial<CreateFlags> = {}): CreateFlags => ({
  app: Option.none(),
  image: Option.none(),
  vcpus: Option.none(),
  memory: Option.none(),
  disk: Option.none(),
  timeout: Option.none(),
  ports: [],
  env: [],
  metadata: [],
  denyEgress: false,
  privatePreviews: false,
  allowEgress: [],
  inject: [],
  injectFile: Option.none(),
  pauseOnTimeout: false,
  autoResume: false,
  volumes: [],
  region: Option.none(),
  json: true,
  ...overrides,
});

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

describe('describeMicroVmMetrics', () => {
  const metrics = {
    microvmId: 'vm-1',
    vcpus: 2,
    memoryMb: 4096,
    windowMinutes: 15,
    stepSeconds: 5,
    cpu: [
      { time: '2026-11-01T12:00:00.000Z', cpuPercent: 80 },
      { time: '2026-11-01T12:00:05.000Z', cpuPercent: 25 },
    ],
    current: {
      sampledAt: '2026-11-01T12:00:06.000Z',
      uptimeMs: 60_000,
      memoryUsedBytes: 1_500_000_000,
      memoryTotalBytes: 4_000_000_000,
      diskUsedBytes: 2_000_000_000,
      diskTotalBytes: 10_000_000_000,
    },
  };

  it('prints the latest and peak CPU and the memory and disk in use', () => {
    expect(describeMicroVmMetrics(metrics)).toEqual([
      'CPU (last 15 min, 2 vCPU): 25% at 2026-11-01T12:00:05.000Z, peak 80%',
      'Memory: 1.5 GB of 4.0 GB',
      'Disk:   2.0 GB of 10.0 GB',
    ]);
  });

  it('says when there are no samples and no current reading', () => {
    expect(describeMicroVmMetrics({ ...metrics, cpu: [], current: null })).toEqual([
      'CPU (last 15 min, 2 vCPU): no samples',
      'Memory: unavailable (not running, or no answer)',
      'Disk:   unavailable (not running, or no answer)',
    ]);
  });
});

describe('parseDuration', () => {
  it('accepts unit strings and refuses bare numbers and junk', () => {
    expect(Effect.runSync(parseDuration('--timeout', '10m'))).toBe(600_000);
    expect(Effect.runSync(parseDuration('--timeout', '90s'))).toBe(90_000);
    for (const bad of ['600', '1.5', 'soon', '-5m']) {
      const result = Effect.runSync(Effect.result(parseDuration('--timeout', bad)));
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    }
  });
});

describe('errorMessage', () => {
  const apiError = (code: string) => ({ _tag: 'ApiRequestError', message: 'Refused.', code });

  it('explains microVM error codes', () => {
    expect(errorMessage('x', apiError('microvm_not_running'))).toContain('gigadrive microvms create');
    expect(errorMessage('x', apiError('microvm_busy'))).toContain('try again');
    expect(errorMessage('x', apiError('microvm_unreachable'))).toContain('gigadrive microvms get');
    expect(errorMessage('x', apiError('image_not_ready'))).toContain('gigadrive microvms images ls');
    expect(errorMessage('x', apiError('plan_limit_exceeded'))).toContain('https://console.gigadrive.de');
    expect(errorMessage('list microVMs', apiError('other'))).toBe('Failed to list microVMs: Refused.');
  });
});

describe('createInput', () => {
  it('passes an eight-core request through to the API', async () => {
    const { layer } = fakeApi();
    const flags = createFlags({ vcpus: Option.some('8'), memory: Option.some(16_384) });
    expect(await run(createInput(flags), layer)).toEqual(
      Result.succeed({ applicationId: 'app-linked', vcpus: 8, memoryMb: 16_384 })
    );
  });

  it('maps every flag onto the API body', async () => {
    const { layer } = fakeApi();
    const result = await run(
      createInput(
        createFlags({
          app: Option.some('app-x'),
          image: Option.some('python3.13'),
          vcpus: Option.some('4'),
          memory: Option.some(4096),
          disk: Option.some(20_480),
          timeout: Option.some('1h'),
          ports: ['3000', '8080', '3000'],
          env: ['A=1', 'B=two=2'],
          metadata: ['team=ai'],
          denyEgress: true,
          region: Option.some('fr-par'),
        })
      ),
      layer
    );

    expect(result).toEqual(
      Result.succeed({
        applicationId: 'app-x',
        image: 'python3.13',
        vcpus: 4,
        memoryMb: 4096,
        diskMb: 20_480,
        timeoutMs: 3_600_000,
        ports: [3000, 8080],
        env: { A: '1', B: 'two=2' },
        metadata: { team: 'ai' },
        network: { egress: 'deny' },
        region: 'fr-par',
      })
    );
  });

  it('asks for private previews, alone or with blocked egress', async () => {
    const { layer } = fakeApi();

    await expect(run(createInput(createFlags({ privatePreviews: true })), layer)).resolves.toEqual(
      Result.succeed({ applicationId: 'app-linked', network: { egress: 'allow', previews: 'private' } })
    );
    await expect(run(createInput(createFlags({ privatePreviews: true, denyEgress: true })), layer)).resolves.toEqual(
      Result.succeed({ applicationId: 'app-linked', network: { egress: 'deny', previews: 'private' } })
    );
  });

  it('limits egress to the listed destinations, and refuses that together with --deny-egress', async () => {
    const { layer } = fakeApi();

    await expect(
      run(createInput(createFlags({ allowEgress: ['140.82.112.0/20', 'api.openai.com', '*.github.com'] })), layer)
    ).resolves.toEqual(
      Result.succeed({
        applicationId: 'app-linked',
        network: { egress: 'allow', allow: ['140.82.112.0/20', 'api.openai.com', '*.github.com'] },
      })
    );
    for (const flags of [
      createFlags({ allowEgress: ['140.82.112.0/20'], denyEgress: true }),
      createFlags({ allowEgress: ['api.openai.com'], denyEgress: true }),
      createFlags({ allowEgress: ['https://api.openai.com'] }),
      createFlags({ allowEgress: ['api.openai.com:443'] }),
      createFlags({ allowEgress: ['*.com'] }),
      createFlags({ allowEgress: ['localhost'] }),
      createFlags({ allowEgress: ['140.82.112.0'] }),
      createFlags({ allowEgress: Array.from({ length: 33 }, (_, i) => `203.0.113.${i}/32`) }),
    ]) {
      expect(Result.isFailure(await run(createInput(flags), layer))).toBe(true);
    }
  });

  it('asks to pause at the timeout with --pause-on-timeout', async () => {
    const { layer } = fakeApi();

    await expect(run(createInput(createFlags({ pauseOnTimeout: true })), layer)).resolves.toEqual(
      Result.succeed({ applicationId: 'app-linked', onTimeout: 'pause' })
    );
    await expect(run(createInput(createFlags({ pauseOnTimeout: true, autoResume: true })), layer)).resolves.toEqual(
      Result.succeed({ applicationId: 'app-linked', onTimeout: 'pause', autoResume: true })
    );
  });

  it('defaults to the linked application and sends nothing else', async () => {
    const { layer } = fakeApi();

    await expect(run(createInput(createFlags()), layer)).resolves.toEqual(
      Result.succeed({ applicationId: 'app-linked' })
    );
  });

  it('refuses malformed env, metadata, ports and timeouts', async () => {
    const { layer } = fakeApi();
    for (const flags of [
      createFlags({ env: ['NOPE'] }),
      createFlags({ metadata: ['=x'] }),
      createFlags({ ports: ['0'] }),
      createFlags({ ports: ['70000'] }),
      createFlags({ ports: ['abc'] }),
      createFlags({ ports: ['80.5'] }),
      createFlags({ ports: [''] }),
      createFlags({ timeout: Option.some('5') }),
      createFlags({ timeout: Option.some('25h') }),
    ]) {
      const result = await run(createInput(flags), layer);
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    }
  });
});

// ---------------------------------------------------------------------------
// create / ls / extend
// ---------------------------------------------------------------------------

describe('createMicroVm', () => {
  it('creates and prints JSON', async () => {
    const api = fakeApi(route('POST', '/microvms', () => json(vmInfo(), 201)));

    const result = await run(createMicroVm(createFlags({ image: Option.some('bun1') })), api.layer);

    expect(Result.isSuccess(result)).toBe(true);
    expect(api.calls[0]?.body).toEqual({ applicationId: 'app-linked', image: 'bun1' });
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({ id: 'vm-1' });
  });

  it('prints a summary with next steps', async () => {
    const api = fakeApi(route('POST', '/microvms', () => json(vmInfo(), 201)));

    await run(createMicroVm(createFlags({ json: false })), api.layer);

    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(output).toContain('ID:          vm-1');
    expect(output).toContain('gigadrive microvms exec vm-1 -- <command>');
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('Creating a microVM from node22');
  });

  it('surfaces quota errors as ApiRequestError', async () => {
    const api = fakeApi(
      route('POST', '/microvms', () => json({ error: 'Limit reached', code: 'quota_exceeded' }, 402))
    );

    const result = await run(createMicroVm(createFlags()), api.layer);

    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: 'ApiRequestError',
      code: 'quota_exceeded',
    });
  });
});

describe('listMicroVms', () => {
  const page = (url: URL) =>
    url.searchParams.get('cursor')
      ? json({ data: [vmInfo({ id: 'vm-3' })], pagination: {} })
      : json({
          data: [vmInfo({ id: 'vm-1' }), vmInfo({ id: 'vm-2', status: 'stopped' })],
          pagination: { nextCursor: 'next' },
        });

  it('hides stopped microVMs unless --all, across pages', async () => {
    const api = fakeApi(route('GET', '/microvms', page));

    await run(
      listMicroVms({ app: Option.none(), status: Option.none(), all: false, limit: 50, json: true }),
      api.layer
    );
    const shown = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as MicroVmInfo[];

    expect(shown.map((vm) => vm.id)).toEqual(['vm-1', 'vm-3']);
    expect(api.calls[0]?.url.searchParams.get('applicationId')).toBe('app-linked');
  });

  it('shows everything with --all and stops at --limit', async () => {
    const api = fakeApi(route('GET', '/microvms', page));

    await run(
      listMicroVms({ app: Option.some('app-2'), status: Option.none(), all: true, limit: 2, json: true }),
      api.layer
    );
    const shown = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as MicroVmInfo[];

    expect(shown.map((vm) => vm.id)).toEqual(['vm-1', 'vm-2']);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.url.searchParams.get('applicationId')).toBe('app-2');
  });

  it('passes --status to the API and prints a table', async () => {
    const api = fakeApi(
      route('GET', '/microvms', () => json({ data: [vmInfo({ status: 'failed' })], pagination: {} }))
    );

    await run(
      listMicroVms({ app: Option.none(), status: Option.some('failed'), all: false, limit: 50, json: false }),
      api.layer
    );

    expect(api.calls[0]?.url.searchParams.get('status')).toBe('failed');
    expect(String(logSpy.mock.calls[0]?.[0])).toMatch(/^ID\s+STATUS/);
    expect(String(logSpy.mock.calls[1]?.[0])).toContain('failed');
  });

  it('says when nothing runs', async () => {
    const api = fakeApi(route('GET', '/microvms', () => json({ data: [], pagination: {} })));

    await run(
      listMicroVms({ app: Option.none(), status: Option.none(), all: false, limit: 50, json: false }),
      api.layer
    );

    expect(String(logSpy.mock.calls[0]?.[0])).toContain('No running microVMs');
  });
});

describe('extendMicroVm', () => {
  it('sends the new lifetime', async () => {
    const api = fakeApi(route('POST', '/microvms/vm-1/timeout', () => json(vmInfo())));

    await run(extendMicroVm('vm-1', '30m'), api.layer);

    expect(api.calls[0]?.body).toEqual({ timeoutMs: 1_800_000 });
  });

  it('refuses more than 24 hours', async () => {
    const api = fakeApi();

    const result = await run(extendMicroVm('vm-1', '2d' as string), api.layer);

    expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    expect(api.calls).toHaveLength(0);
  });

  it('refuses a bare number', async () => {
    const api = fakeApi();

    const result = await run(extendMicroVm('vm-1', '30'), api.layer);

    expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    expect(api.calls).toHaveLength(0);
  });
});

describe('parseInjectFlags', () => {
  it('groups headers by domain and keeps everything after the first = in the value', async () => {
    const { layer } = fakeApi();
    const result = await run(
      parseInjectFlags([
        'API.openai.com:Authorization=Bearer sk-a=b',
        'api.openai.com:OpenAI-Organization=org-1',
        '*.github.com:Authorization=token ghp_1',
      ]),
      layer
    );

    expect(result).toEqual(
      Result.succeed([
        { domain: 'api.openai.com', headers: { Authorization: 'Bearer sk-a=b', 'OpenAI-Organization': 'org-1' } },
        { domain: '*.github.com', headers: { Authorization: 'token ghp_1' } },
      ])
    );
  });

  it('refuses a missing domain, header or value and more than 8 domains without echoing the value', async () => {
    const { layer } = fakeApi();
    for (const values of [
      ['Authorization=Bearer sk-secret'],
      [':Authorization=Bearer sk-secret'],
      ['api.openai.com:=sk-secret'],
      ['api.openai.com:Authorization='],
      Array.from({ length: 9 }, (_, i) => `api${i}.example.com:X-Key=v`),
    ]) {
      const result = await run(parseInjectFlags(values), layer);
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
      expect(Result.isFailure(result) && result.failure.message).not.toContain('sk-secret');
    }
  });

  it('puts the rules on the create body and refuses them with --deny-egress', async () => {
    const { layer } = fakeApi();
    const created = await run(createInput(createFlags({ inject: ['api.openai.com:Authorization=Bearer k'] })), layer);
    expect(created).toEqual(
      Result.succeed({
        applicationId: 'app-linked',
        network: { egress: 'allow', inject: [{ domain: 'api.openai.com', headers: { Authorization: 'Bearer k' } }] },
      })
    );

    const denied = await run(
      createInput(createFlags({ denyEgress: true, inject: ['api.openai.com:Authorization=Bearer k'] })),
      layer
    );
    expect(Result.isFailure(denied) && denied.failure._tag).toBe('InvalidMicroVmOptionsError');
  });

  describe('--inject-file', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'gn-microvm-inject-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('reads one rule per line, skipping blank lines and comments, next to --inject', async () => {
      const file = join(dir, 'rules');
      await writeFile(
        file,
        '# keys for the agent\r\napi.openai.com:Authorization=Bearer sk-file\n\n  *.github.com:Authorization=token ghp-file  \n'
      );
      const { layer } = fakeApi();

      const created = await run(
        createInput(createFlags({ inject: ['api.anthropic.com:x-api-key=sk-ant'], injectFile: Option.some(file) })),
        layer
      );

      expect(Result.isSuccess(created) && created.success.network?.inject).toEqual([
        { domain: 'api.anthropic.com', headers: { 'x-api-key': 'sk-ant' } },
        { domain: 'api.openai.com', headers: { Authorization: 'Bearer sk-file' } },
        { domain: '*.github.com', headers: { Authorization: 'token ghp-file' } },
      ]);
    });

    it('refuses an unreadable file and a malformed line without echoing its value', async () => {
      const malformed = join(dir, 'malformed');
      await writeFile(malformed, 'api.openai.com Bearer sk-secret\n');
      const { layer } = fakeApi();

      const missing = await run(createInput(createFlags({ injectFile: Option.some(join(dir, 'none')) })), layer);
      const bad = await run(createInput(createFlags({ injectFile: Option.some(malformed) })), layer);

      expect(Result.isFailure(missing) && missing.failure.message).toContain('Could not read --inject-file');
      expect(Result.isFailure(bad) && bad.failure._tag).toBe('InvalidMicroVmOptionsError');
      expect(Result.isFailure(bad) && bad.failure.message).not.toContain('sk-secret');
    });

    it('sends the file rules on a network update', async () => {
      const file = join(dir, 'rules');
      await writeFile(file, 'api.openai.com:Authorization=Bearer sk-file\n');
      const api = fakeApi(route('PATCH', '/microvms/vm-1/network', () => json(vmInfo())));

      await run(
        updateMicroVmNetwork('vm-1', {
          denyEgress: false,
          allowEgress: [],
          allowAllEgress: true,
          inject: [],
          injectFile: Option.some(file),
          clearInject: false,
        }),
        api.layer
      );

      expect(api.calls.map((call) => call.body)).toEqual([
        { egress: 'allow', inject: [{ domain: 'api.openai.com', headers: { Authorization: 'Bearer sk-file' } }] },
      ]);
    });
  });
});

describe('updateMicroVmNetwork', () => {
  const flags = (
    overrides: Partial<{
      denyEgress: boolean;
      allowEgress: string[];
      allowAllEgress: boolean;
      inject: string[];
      injectFile: Option.Option<string>;
      clearInject: boolean;
    }> = {}
  ) => ({
    denyEgress: false,
    allowEgress: [],
    allowAllEgress: false,
    inject: [],
    injectFile: Option.none(),
    clearInject: false,
    ...overrides,
  });

  it('sends injection rules with an allowlist or the whole internet, and clears them', async () => {
    const api = fakeApi(route('PATCH', '/microvms/vm-1/network', () => json(vmInfo())));
    const rule = { domain: 'api.openai.com', headers: { Authorization: 'Bearer k' } };

    await run(
      updateMicroVmNetwork(
        'vm-1',
        flags({ allowEgress: ['registry.npmjs.org'], inject: ['api.openai.com:Authorization=Bearer k'] })
      ),
      api.layer
    );
    await run(
      updateMicroVmNetwork('vm-1', flags({ allowAllEgress: true, inject: ['api.openai.com:Authorization=Bearer k'] })),
      api.layer
    );
    await run(updateMicroVmNetwork('vm-1', flags({ allowAllEgress: true, clearInject: true })), api.layer);

    expect(api.calls.map((call) => call.body)).toEqual([
      { egress: 'allow', allow: ['registry.npmjs.org'], inject: [rule] },
      { egress: 'allow', inject: [rule] },
      { egress: 'allow', inject: [] },
    ]);
  });

  it('sends one of deny, an allowlist or the whole internet', async () => {
    const api = fakeApi(route('PATCH', '/microvms/vm-1/network', () => json(vmInfo())));

    await run(updateMicroVmNetwork('vm-1', flags({ denyEgress: true })), api.layer);
    await run(updateMicroVmNetwork('vm-1', flags({ allowEgress: [' api.openai.com ', '140.82.112.0/20'] })), api.layer);
    await run(updateMicroVmNetwork('vm-1', flags({ allowAllEgress: true })), api.layer);

    expect(api.calls.map((call) => call.body)).toEqual([
      { egress: 'deny' },
      { egress: 'allow', allow: ['api.openai.com', '140.82.112.0/20'] },
      { egress: 'allow' },
    ]);
  });

  it('refuses a missing or double egress choice, conflicting inject flags and a malformed entry', async () => {
    const api = fakeApi();

    for (const choice of [
      flags(),
      flags({ denyEgress: true, allowAllEgress: true }),
      flags({ denyEgress: true, allowEgress: ['api.openai.com'] }),
      flags({ allowEgress: ['https://api.openai.com'] }),
      flags({ denyEgress: true, inject: ['api.openai.com:Authorization=Bearer k'] }),
      flags({ inject: ['api.openai.com:Authorization=Bearer k'] }),
      flags({ clearInject: true }),
      flags({ allowAllEgress: true, clearInject: true, inject: ['api.openai.com:Authorization=Bearer k'] }),
      flags({ denyEgress: true, clearInject: true }),
    ]) {
      const result = await run(updateMicroVmNetwork('vm-1', choice), api.layer);
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    }
    expect(api.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// exec
// ---------------------------------------------------------------------------

const silentIo = () => {
  const written: Array<{ text: string; stream: string }> = [];
  let input: ((chunk: Uint8Array) => void) | undefined;
  let end: (() => void) | undefined;
  const io: SessionIo = {
    onInput: (listener, onEnd) => {
      input = listener;
      end = onEnd;
      return () => undefined;
    },
    write: (data, stream) => written.push({ text: Buffer.from(data).toString(), stream }),
    size: () => undefined,
    onResize: () => () => undefined,
  };
  return { io, written, type: (text: string) => input?.(Buffer.from(text)), end: () => end?.() };
};

const execFlags = (overrides: Partial<ExecFlags> = {}): ExecFlags => ({
  microvmId: 'vm-1',
  command: ['ls', '-la'],
  cwd: Option.none(),
  env: [],
  user: Option.none(),
  sudo: false,
  timeout: Option.none(),
  interactive: false,
  ...overrides,
});

describe('execInMicroVm', () => {
  const execApi = (exit: { exitCode: number | null; signal: string | null }) =>
    fakeApi(
      route('GET', '/microvms/vm-1', () => json(vmInfo())),
      route('POST', '/microvms/vm-1/commands', () => json(commandInfo(), 201)),
      route('GET', '/microvms/vm-1/commands/cmd_1/logs', () =>
        sse(
          ['stdout', { data: b64('file.txt\n'), offset: 0 }],
          ['stderr', { data: b64('warning\n'), offset: 0 }],
          ['exit', exit]
        )
      ),
      route('POST', '/microvms/vm-1/commands/cmd_1/stdin', () => json(null, 204))
    );

  it('streams output to the matching local streams and returns the exit code', async () => {
    const api = execApi({ exitCode: 3, signal: null });
    const local = silentIo();

    const result = await run(
      execInMicroVm(
        execFlags({ cwd: Option.some('/app'), env: ['CI=1'], sudo: true, timeout: Option.some('1m') }),
        local.io
      ),
      api.layer
    );

    expect(result).toEqual(Result.succeed(3));
    expect(local.written).toEqual([
      { text: 'file.txt\n', stream: 'stdout' },
      { text: 'warning\n', stream: 'stderr' },
    ]);
    const start = api.calls.find((call) => call.method === 'POST' && call.url.pathname === '/microvms/vm-1/commands');
    expect(start?.body).toEqual({
      cmd: 'ls',
      args: ['-la'],
      cwd: '/app',
      env: { CI: '1' },
      user: 'root',
      timeoutMs: 60_000,
      wait: false,
    });
  });

  it('passes a single argument as the shell form and maps signals to 128 + n', async () => {
    const api = execApi({ exitCode: null, signal: 'SIGKILL' });

    const result = await run(execInMicroVm(execFlags({ command: ['ls -la | wc -l'] }), silentIo().io), api.layer);

    expect(result).toEqual(Result.succeed(137));
    const start = api.calls.find((call) => call.method === 'POST' && call.url.pathname === '/microvms/vm-1/commands');
    expect(start?.body).toEqual({ cmd: 'ls -la | wc -l', wait: false });
  });

  it('forwards stdin with --interactive and closes it at EOF', async () => {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const api = fakeApi(
      route('GET', '/microvms/vm-1', () => json(vmInfo())),
      route('POST', '/microvms/vm-1/commands', () => json(commandInfo(), 201)),
      route('POST', '/microvms/vm-1/commands/cmd_1/stdin', () => json(null, 204)),
      // The command keeps running until the test has sent its input.
      route(
        'GET',
        '/microvms/vm-1/commands/cmd_1/logs',
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                await released;
                controller.enqueue(new TextEncoder().encode('event: exit\ndata: {"exitCode":0,"signal":null}\n\n'));
                controller.close();
              },
            })
          )
      )
    );
    const local = silentIo();

    const pending = run(execInMicroVm(execFlags({ command: ['cat'], interactive: true }), local.io), api.layer);
    await vi.waitFor(() => expect(api.calls.some((call) => call.url.pathname.endsWith('/logs'))).toBe(true));
    local.type('hello');
    local.end();
    await vi.waitFor(() => {
      const stdin = api.calls.filter((call) => call.url.pathname.endsWith('/stdin'));
      expect(stdin.map((call) => call.url.searchParams.get('eof'))).toEqual([null, 'true']);
      expect(Buffer.from(stdin[0]?.body as Uint8Array).toString()).toBe('hello');
    });
    release();

    await expect(pending).resolves.toEqual(Result.succeed(0));
    const start = api.calls.find((call) => call.method === 'POST' && call.url.pathname === '/microvms/vm-1/commands');
    expect(start?.body).toMatchObject({ cmd: 'cat', stdin: true });
  });

  it('fails with a typed error when the microVM is not running', async () => {
    const api = fakeApi(
      route('GET', '/microvms/vm-1', () => json(vmInfo({ status: 'stopped' }))),
      route('POST', '/microvms/vm-1/commands', () =>
        json({ error: 'The microVM is not running', code: 'microvm_not_running' }, 409)
      )
    );

    const result = await run(execInMicroVm(execFlags(), silentIo().io), api.layer);

    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: 'ApiRequestError',
      code: 'microvm_not_running',
    });
    expect(Result.isFailure(result) && errorMessage('run the command', result.failure)).toContain(
      'gigadrive microvms create'
    );
  });
});

// ---------------------------------------------------------------------------
// cp
// ---------------------------------------------------------------------------

describe('copyFiles', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gn-microvm-cp-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const writeRoute = route('PUT', '/microvms/vm-1/files/content', (url) =>
    json({ path: url.searchParams.get('path'), bytes: 5 })
  );

  it('uploads a file to an exact remote path', async () => {
    await writeFile(join(dir, 'a.txt'), 'hello');
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () => json({ error: 'Not found' }, 404)),
      writeRoute
    );

    const result = await run(copyFiles(join(dir, 'a.txt'), 'vm:vm-1:/app/b.txt'), api.layer);

    expect(result).toEqual(Result.succeed({ files: 1, bytes: 5 }));
    const put = api.calls.find((call) => call.method === 'PUT');
    expect(put?.url.searchParams.get('path')).toBe('/app/b.txt');
    expect(Buffer.from(put?.body as Uint8Array).toString()).toBe('hello');
  });

  it('uploads into an existing remote directory', async () => {
    await writeFile(join(dir, 'a.txt'), 'hello');
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () =>
        json({ path: '/app', name: 'app', type: 'directory', size: 0, mode: '0755', modifiedAt: 0 })
      ),
      writeRoute
    );

    await run(copyFiles(join(dir, 'a.txt'), 'vm:vm-1:/app'), api.layer);

    expect(api.calls.find((call) => call.method === 'PUT')?.url.searchParams.get('path')).toBe('/app/a.txt');
  });

  it('uploads a directory recursively', async () => {
    await mkdir(join(dir, 'site', 'css'), { recursive: true });
    await writeFile(join(dir, 'site', 'index.html'), '<h1>');
    await writeFile(join(dir, 'site', 'css', 'a.css'), 'a{}');
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () => json({ error: 'Not found' }, 404)),
      writeRoute
    );

    const result = await run(copyFiles(join(dir, 'site'), 'vm:vm-1:/srv/www'), api.layer);

    expect(result).toEqual(Result.succeed({ files: 2, bytes: 10 }));
    const paths = api.calls
      .filter((call) => call.method === 'PUT')
      .map((call) => call.url.searchParams.get('path'))
      .sort();
    expect(paths).toEqual(['/srv/www/css/a.css', '/srv/www/index.html']);
  });

  it('downloads a file into an existing local directory', async () => {
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () =>
        json({ path: '/app/out.log', name: 'out.log', type: 'file', size: 3, mode: '0644', modifiedAt: 0 })
      ),
      route('GET', '/microvms/vm-1/files/content', () => new Response('log'))
    );

    const result = await run(copyFiles('vm:vm-1:/app/out.log', dir), api.layer);

    expect(result).toEqual(Result.succeed({ files: 1, bytes: 3 }));
    await expect(readFile(join(dir, 'out.log'), 'utf8')).resolves.toBe('log');
  });

  it('downloads a directory recursively', async () => {
    const entry = (path: string, type: string) => ({ path, name: path, type, size: 1, mode: '0644', modifiedAt: 0 });
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () => json(entry('/app/dist', 'directory'))),
      route('GET', '/microvms/vm-1/files', () =>
        json({
          truncated: false,
          entries: [
            entry('/app/dist/index.js', 'file'),
            entry('/app/dist/lib', 'directory'),
            entry('/app/dist/lib/util.js', 'file'),
            entry('/app/dist/link', 'symlink'),
          ],
        })
      ),
      route('GET', '/microvms/vm-1/files/content', (url) => new Response(`// ${url.searchParams.get('path')}`))
    );

    const result = await run(copyFiles('vm:vm-1:/app/dist', join(dir, 'out')), api.layer);

    expect(Result.isSuccess(result) && result.success.files).toBe(2);
    await expect(readFile(join(dir, 'out', 'lib', 'util.js'), 'utf8')).resolves.toBe('// /app/dist/lib/util.js');
    await expect(readFile(join(dir, 'out', 'index.js'), 'utf8')).resolves.toBe('// /app/dist/index.js');
  });

  it('never writes a listed file outside the download destination', async () => {
    const entry = (path: string, type: string) => ({ path, name: path, type, size: 1, mode: '0644', modifiedAt: 0 });
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () => json(entry('/app/dist', 'directory'))),
      route('GET', '/microvms/vm-1/files', () =>
        json({
          truncated: false,
          entries: [entry('/app/dist/../../escape.js', 'file'), entry('/app/dist/ok.js', 'file')],
        })
      ),
      route('GET', '/microvms/vm-1/files/content', (url) => new Response(`// ${url.searchParams.get('path')}`))
    );

    const result = await run(copyFiles('vm:vm-1:/app/dist', join(dir, 'nested', 'out')), api.layer);

    expect(Result.isSuccess(result) && result.success.files).toBe(1);
    await expect(readFile(join(dir, 'nested', 'out', 'ok.js'), 'utf8')).resolves.toBe('// /app/dist/ok.js');
    await expect(readFile(join(dir, 'escape.js'), 'utf8')).rejects.toThrow();
  });

  it('refuses two local or two remote paths, and malformed remote paths', async () => {
    const api = fakeApi();
    for (const [source, target] of [
      ['a', 'b'],
      ['vm:vm-1:/a', 'vm:vm-2:/b'],
      ['vm:oops', 'b'],
    ] as const) {
      const result = await run(copyFiles(source, target), api.layer);
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidCopyTargetError');
    }
    expect(api.calls).toHaveLength(0);
  });

  it('reports a missing local file', async () => {
    const api = fakeApi(route('GET', '/microvms/vm-1/files/stat', () => json({ error: 'Not found' }, 404)));

    const result = await run(copyFiles(join(dir, 'missing'), 'vm:vm-1:/a'), api.layer);

    expect(Result.isFailure(result) && result.failure._tag).toBe('LocalFileError');
  });
});

// ---------------------------------------------------------------------------
// images
// ---------------------------------------------------------------------------

describe('images', () => {
  const image = {
    id: 'img-9',
    name: 'py-ml',
    builtin: false,
    status: 'building',
    applicationId: 'a',
    organizationId: 'o',
  };

  it('creates from a registry reference', async () => {
    const api = fakeApi(route('POST', '/microvm-images', () => json(image, 202)));

    await run(
      createImage({
        name: 'py-ml',
        app: Option.none(),
        from: Option.some('python:3.13'),
        dockerfile: Option.none(),
        wait: false,
        json: true,
      }),
      api.layer
    );

    expect(api.calls[0]?.body).toEqual({
      applicationId: 'app-linked',
      name: 'py-ml',
      source: { type: 'registry', ref: 'python:3.13' },
    });
  });

  it('creates from a Dockerfile and waits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gn-microvm-img-'));
    const dockerfile = join(dir, 'Dockerfile');
    await writeFile(dockerfile, 'FROM debian:bookworm\nRUN apt-get update');
    let polls = 0;
    const api = fakeApi(
      route('POST', '/microvm-images', () => json(image, 202)),
      route('GET', '/microvm-images/img-9', () => json({ ...image, status: ++polls > 1 ? 'ready' : 'building' }))
    );
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const result = await run(
        createImage({
          name: 'py-ml',
          app: Option.some('app-1'),
          from: Option.none(),
          dockerfile: Option.some(dockerfile),
          wait: true,
          json: false,
        }),
        api.layer
      );
      expect(Result.isSuccess(result) && result.success.status).toBe('ready');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    expect(api.calls[0]?.body).toEqual({
      applicationId: 'app-1',
      name: 'py-ml',
      source: { type: 'dockerfile', dockerfile: 'FROM debian:bookworm\nRUN apt-get update' },
    });
  }, 15_000);

  it('needs exactly one source', async () => {
    const api = fakeApi();
    for (const [from, dockerfile] of [
      [Option.none(), Option.none()],
      [Option.some('a'), Option.some('b')],
    ] as const) {
      const result = await run(
        createImage({ name: 'x', app: Option.none(), from, dockerfile, wait: false, json: true }),
        api.layer
      );
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    }
  });

  it('removes an image by name', async () => {
    const api = fakeApi(
      route('GET', '/microvm-images', () =>
        json({ data: [{ ...image, id: 'builtin-1', name: 'node22', builtin: true }, image] })
      ),
      route('DELETE', '/microvm-images/img-9', () => json(null, 204))
    );

    const result = await run(removeImage('py-ml', Option.none()), api.layer);

    expect(Result.isSuccess(result)).toBe(true);
    expect(api.calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      'GET /microvm-images',
      'DELETE /microvm-images/img-9',
    ]);
  });
});

// ---------------------------------------------------------------------------
// webhooks
// ---------------------------------------------------------------------------

describe('webhooks', () => {
  const webhook = {
    id: 'wh-1',
    applicationId: 'app-linked',
    url: 'https://example.com/hooks',
    description: null,
    events: ['microvm.stopped', 'microvm.failed'],
    enabled: true,
    createdAt: '2026-11-01T12:00:00.000Z',
    updatedAt: '2026-11-01T12:00:00.000Z',
    secret: 'whsec_c2VjcmV0',
  };

  it('adds a webhook for the chosen events, once each', async () => {
    const api = fakeApi(route('POST', '/microvm-webhooks', () => json(webhook, 201)));

    const result = await run(
      addWebhook({
        url: 'https://example.com/hooks',
        events: ['microvm.stopped', 'microvm.failed', 'microvm.stopped'],
        description: Option.some('alerts'),
        app: Option.none(),
        json: true,
      }),
      api.layer
    );

    expect(Result.isSuccess(result) && result.success.secret).toBe('whsec_c2VjcmV0');
    expect(api.calls[0]?.body).toEqual({
      applicationId: 'app-linked',
      url: 'https://example.com/hooks',
      events: ['microvm.stopped', 'microvm.failed'],
      description: 'alerts',
    });
  });

  it('subscribes to every event when none is given', async () => {
    const api = fakeApi(route('POST', '/microvm-webhooks', () => json(webhook, 201)));

    await run(
      addWebhook({
        url: 'https://example.com/hooks',
        events: [],
        description: Option.none(),
        app: Option.some('app-1'),
        json: true,
      }),
      api.layer
    );

    expect(api.calls[0]?.body).toEqual({
      applicationId: 'app-1',
      url: 'https://example.com/hooks',
      events: ['microvm.created', 'microvm.running', 'microvm.paused', 'microvm.stopped', 'microvm.failed'],
    });
  });

  it('refuses an unknown event before calling the API', async () => {
    const api = fakeApi();

    const result = await run(
      addWebhook({
        url: 'https://example.com/hooks',
        events: ['microvm.deleted'],
        description: Option.none(),
        app: Option.none(),
        json: true,
      }),
      api.layer
    );

    expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    expect(api.calls).toHaveLength(0);
  });
});

describe('volumes', () => {
  const volume = {
    id: '0193f2a1-0000-7000-8000-000000000001',
    name: 'cache',
    applicationId: 'app-linked',
    organizationId: 'org-1',
    sizeMb: 10240,
    storedBytes: null,
    status: 'available',
    attachedMicrovmId: null,
    lastSavedAt: null,
    lastSaveError: null,
    createdAt: '2026-11-01T12:00:00.000Z',
    updatedAt: '2026-11-01T12:00:00.000Z',
  };
  const vm = {
    id: 'vm-1',
    slug: 'abc',
    applicationId: 'app-linked',
    organizationId: 'org-1',
    status: 'running',
    image: { id: 'img', name: 'node22' },
    vcpus: 1,
    memoryMb: 2048,
    diskMb: 10240,
    region: 'fr-par',
    ports: [],
    network: { egress: 'allow' },
    metadata: {},
    timeoutMs: 300000,
    expiresAt: null,
    createdAt: '2026-11-01T12:00:00.000Z',
    startedAt: null,
    stoppedAt: null,
    stopReason: null,
  };

  it('attaches volumes by name or ID', async () => {
    const api = fakeApi(
      route('GET', '/microvm-volumes', () =>
        json({ data: [volume], pagination: { nextCursor: null, hasMore: false } })
      ),
      route('POST', '/microvms', () => json(vm, 201))
    );

    await run(
      createMicroVm(createFlags({ volumes: ['cache:/cache', '0193f2a1-0000-7000-8000-000000000002:/data'] })),
      api.layer
    );

    const create = api.calls.find((call) => call.method === 'POST');
    expect(create?.body).toMatchObject({
      volumes: [
        { volumeId: volume.id, mountPath: '/cache' },
        { volumeId: '0193f2a1-0000-7000-8000-000000000002', mountPath: '/data' },
      ],
    });
  });

  it('refuses an unknown volume name, a missing path and more than four volumes', async () => {
    const api = fakeApi(
      route('GET', '/microvm-volumes', () => json({ data: [], pagination: { nextCursor: null, hasMore: false } }))
    );

    const unknown = await run(createMicroVm(createFlags({ volumes: ['nope:/data'] })), api.layer);
    expect(Result.isFailure(unknown) && unknown.failure._tag).toBe('InvalidMicroVmOptionsError');
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);

    for (const volumes of [['cache'], ['cache:data'], [':/data'], ['a:/a', 'b:/b', 'c:/c', 'd:/d', 'e:/e']]) {
      const result = await run(createInput(createFlags({ volumes })), api.layer);
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    }
    const paused = await run(createInput(createFlags({ volumes: ['a:/a'], pauseOnTimeout: true })), api.layer);
    expect(Result.isFailure(paused) && paused.failure._tag).toBe('InvalidMicroVmOptionsError');
  });

  it('creates a volume for the linked application', async () => {
    const api = fakeApi(route('POST', '/microvm-volumes', () => json(volume, 201)));

    await run(createVolume({ name: 'cache', size: Option.some(20480), app: Option.none(), json: true }), api.layer);

    expect(api.calls[0]?.body).toEqual({ applicationId: 'app-linked', name: 'cache', sizeMb: 20480 });
  });
});

// ---------------------------------------------------------------------------
// --port parsing through the real command line (#654)
// ---------------------------------------------------------------------------

const VM_ID = '0197b2f1-2f4a-7a0b-8a2d-000000000001';
const SNAPSHOT_ID = '0197b2f1-2f4a-7a0b-8a2d-000000000002';

/** Runs `gigadrive <args>` with the real parser and the argv rewrites of the entry point. */
const runCli = (args: string[], layer: ReturnType<typeof fakeApi>['layer']) => {
  const cli = Command.runWith(Command.make('gigadrive').pipe(Command.withSubcommands([microvmsCommand])), {
    version: '0.0.0',
  });
  return Effect.runPromise(
    Effect.result(cli(normalizeArgv(['node', 'gigadrive', ...args]).argv.slice(2)).pipe(Effect.provide(layer)))
  );
};

/** A fake stderr for progress lines. */
const fakeStream = () => {
  const writes: string[] = [];
  return { writes, stream: { isTTY: false, write: (text: string) => writes.push(text) } };
};

describe('microvms create --port', () => {
  const createdBodies = (api: ReturnType<typeof fakeApi>) =>
    api.calls.filter((call) => call.method === 'POST' && call.url.pathname === '/microvms').map((call) => call.body);

  it.each([
    [
      ['-p', '3000', '-p', '8080'],
      [3000, 8080],
    ],
    [['--port', '3000'], [3000]],
    [['-p=3000'], [3000]],
    [
      ['--port=3000', '-p', '8080'],
      [3000, 8080],
    ],
  ])('sends %j as ports %j', async (portArgs, ports) => {
    const api = fakeApi(route('POST', '/microvms', () => json(vmInfo(), 201)));

    const result = await runCli(['microvms', 'create', '-a', 'app-x', ...portArgs, '--json'], api.layer);

    expect(Result.isSuccess(result)).toBe(true);
    expect(createdBodies(api)).toEqual([{ applicationId: 'app-x', ports }]);
  });

  it('reads an inline value that starts with a dash', async () => {
    const api = fakeApi(route('POST', '/microvms', () => json(vmInfo(), 201)));

    const result = await runCli(['microvms', 'create', '-a', 'app-x', '--env=-X=1', '--json'], api.layer);

    expect(Result.isSuccess(result)).toBe(true);
    expect(createdBodies(api)).toEqual([{ applicationId: 'app-x', env: { '-X': '1' } }]);
  });

  it.each([['abc'], ['0'], ['65536'], ['80.5']])('refuses --port %s before sending anything', async (value) => {
    const api = fakeApi(route('POST', '/microvms', () => json(vmInfo(), 201)));

    const result = await runCli(['microvms', 'create', '-p', value, '--json'], api.layer);

    expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'InvalidMicroVmOptionsError' });
    expect(String(errorSpy.mock.calls.at(-1)?.[0])).toContain(`--port must be a whole number from 1 to 65535`);
    expect(createdBodies(api)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// create waits for the microVM to run (#655)
// ---------------------------------------------------------------------------

describe('createMicroVm waiting', () => {
  /** Answers GET /microvms/vm-1 with each status in turn, repeating the last. */
  const statuses = (...list: Array<Partial<MicroVmInfo>>) => {
    let index = 0;
    return route('GET', '/microvms/vm-1', () => json(vmInfo(list[Math.min(index++, list.length - 1)])));
  };

  it('polls a pending microVM until it runs, with progress on stderr only', async () => {
    const api = fakeApi(
      route('POST', '/microvms', () => json(vmInfo({ status: 'pending' }), 202)),
      statuses({ status: 'pending' }, { status: 'starting' }, { status: 'running' })
    );
    const { writes, stream } = fakeStream();

    const result = await run(createMicroVm(createFlags(), { stream, pollInterval: 1 }), api.layer);

    expect(Result.isSuccess(result) && result.success.status).toBe('running');
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({ id: 'vm-1', status: 'running' });
    expect(writes.join('')).toContain('Waiting for capacity...');
    expect(writes.join('')).toContain('Starting...');
  });

  it('does not poll a microVM that already runs', async () => {
    const api = fakeApi(route('POST', '/microvms', () => json(vmInfo(), 201)));

    await run(createMicroVm(createFlags(), { stream: fakeStream().stream, pollInterval: 1 }), api.layer);

    expect(api.calls.map((call) => call.method)).toEqual(['POST']);
  });

  it('returns the pending microVM with --no-wait', async () => {
    const api = fakeApi(route('POST', '/microvms', () => json(vmInfo({ status: 'pending' }), 202)));

    const result = await run(createMicroVm(createFlags({ noWait: true })), api.layer);

    expect(Result.isSuccess(result) && result.success.status).toBe('pending');
    expect(api.calls).toHaveLength(1);
  });

  it('fails with the stop reason when the microVM fails, after printing its JSON', async () => {
    const api = fakeApi(
      route('POST', '/microvms', () => json(vmInfo({ status: 'pending' }), 202)),
      statuses({ status: 'failed', stopReason: 'no_capacity' })
    );

    const result = await run(createMicroVm(createFlags(), { stream: fakeStream().stream, pollInterval: 1 }), api.layer);

    expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'MicroVmStateError', status: 'failed' });
    expect(Result.isFailure(result) && result.failure.message).toContain('no_capacity');
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({ status: 'failed' });
  });

  it('gives up after --wait-timeout and says how to follow up', async () => {
    const api = fakeApi(
      route('POST', '/microvms', () => json(vmInfo({ status: 'pending' }), 202)),
      statuses({ status: 'pending' })
    );

    const result = await run(
      createMicroVm(createFlags({ waitTimeout: Option.some('5ms') }), {
        stream: fakeStream().stream,
        pollInterval: 10,
      }),
      api.layer
    );

    expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'MicroVmStateError', status: 'pending' });
    expect(Result.isFailure(result) && result.failure.message).toContain('gigadrive microvms rm vm-1');
  });

  it('still prints the one-time preview token when the wait fails', async () => {
    const api = fakeApi(
      route('POST', '/microvms', () => json({ ...vmInfo({ status: 'pending' }), previewToken: 'tok_123' }, 202)),
      statuses({ status: 'pending' })
    );

    const result = await run(
      createMicroVm(createFlags({ json: false, waitTimeout: Option.some('5ms') }), {
        stream: fakeStream().stream,
        pollInterval: 10,
      }),
      api.layer
    );

    expect(Result.isFailure(result)).toBe(true);
    expect(logSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain('tok_123');
  });

  it('refuses a --wait-timeout without a unit', async () => {
    const api = fakeApi(route('POST', '/microvms', () => json(vmInfo({ status: 'pending' }), 202)));

    const result = await run(createMicroVm(createFlags({ waitTimeout: Option.some('10') })), api.layer);

    expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    // Checked before the create request, so no microVM is left behind.
    expect(api.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// pause / resume / snapshot / snapshots / fork (#658)
// ---------------------------------------------------------------------------

const snapshotInfo = (overrides: Partial<MicroVmSnapshot> = {}): MicroVmSnapshot => ({
  id: SNAPSHOT_ID,
  name: 'after-install',
  applicationId: 'app-of-snapshot',
  organizationId: 'org-1',
  sourceMicrovmId: VM_ID,
  status: 'ready',
  image: { id: 'img', name: 'node22' },
  vcpus: 1,
  memoryMb: 2048,
  diskMb: 10240,
  sizeBytes: 2_000_000,
  error: null,
  expiresAt: '2026-12-01T12:00:00.000Z',
  createdAt: '2026-11-01T12:00:00.000Z',
  readyAt: '2026-11-01T12:00:05.000Z',
  ...overrides,
});

describe('pause and resume', () => {
  const lifecycle = { json: false, waitTimeout: Option.none<string>() };
  const io = () => ({ stream: fakeStream().stream, pollInterval: 1 });

  it('asks the API not to hold the request and polls a 202 until paused', async () => {
    const api = fakeApi(
      route('POST', `/microvms/${VM_ID}/pause`, () => json(vmInfo({ id: VM_ID, status: 'pausing' }), 202)),
      route('GET', `/microvms/${VM_ID}`, () => json(vmInfo({ id: VM_ID, status: 'paused' })))
    );

    const result = await run(pauseMicroVm(VM_ID, lifecycle, io()), api.layer);

    expect(Result.isSuccess(result)).toBe(true);
    expect(api.calls[0]?.url.searchParams.get('wait')).toBe('false');
    expect(String(logSpy.mock.calls[0]?.[0])).toContain(`gigadrive microvms resume ${VM_ID}`);
  });

  it('accepts a pause the API finished at once (200) without polling', async () => {
    const api = fakeApi(route('POST', `/microvms/${VM_ID}/pause`, () => json(vmInfo({ id: VM_ID, status: 'paused' }))));

    const result = await run(pauseMicroVm(VM_ID, { ...lifecycle, json: true }, io()), api.layer);

    expect(Result.isSuccess(result)).toBe(true);
    expect(api.calls).toHaveLength(1);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({ status: 'paused' });
  });

  it('fails when the capture did not take and the microVM keeps running', async () => {
    const api = fakeApi(
      route('POST', `/microvms/${VM_ID}/pause`, () => json(vmInfo({ id: VM_ID, status: 'pausing' }), 202)),
      route('GET', `/microvms/${VM_ID}`, () => json(vmInfo({ id: VM_ID, status: 'running' })))
    );

    const result = await run(pauseMicroVm(VM_ID, lifecycle, io()), api.layer);

    expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'MicroVmStateError', status: 'running' });
  });

  it('resumes through a 202 and fails when it stays paused', async () => {
    const ok = fakeApi(
      route('POST', `/microvms/${VM_ID}/resume`, () => json(vmInfo({ id: VM_ID, status: 'resuming' }), 202)),
      route('GET', `/microvms/${VM_ID}`, () => json(vmInfo({ id: VM_ID, status: 'running' })))
    );
    const stuck = fakeApi(
      route('POST', `/microvms/${VM_ID}/resume`, () => json(vmInfo({ id: VM_ID, status: 'resuming' }), 202)),
      route('GET', `/microvms/${VM_ID}`, () => json(vmInfo({ id: VM_ID, status: 'paused' })))
    );

    expect(Result.isSuccess(await run(resumeMicroVm(VM_ID, lifecycle, io()), ok.layer))).toBe(true);
    const failed = await run(resumeMicroVm(VM_ID, lifecycle, io()), stuck.layer);
    expect(Result.isFailure(failed) && failed.failure).toMatchObject({ _tag: 'MicroVmStateError', status: 'paused' });
  });

  it('maps a paused microVM to a resume hint', () => {
    expect(
      errorMessage('run the command', {
        _tag: 'ApiRequestError',
        message: 'The microVM is paused',
        code: 'microvm_paused',
        statusCode: 409,
      })
    ).toContain('gigadrive microvms resume');
  });
});

describe('snapshot', () => {
  const flags = {
    name: Option.some('after-install'),
    expires: Option.some('24h'),
    json: false,
    waitTimeout: Option.none<string>(),
  };
  const io = () => ({ stream: fakeStream().stream, pollInterval: 1 });

  it('sends the name and expiry and polls a 202 until the snapshot is ready', async () => {
    const api = fakeApi(
      route('POST', `/microvms/${VM_ID}/snapshots`, () => json(snapshotInfo({ status: 'creating' }), 202)),
      route('GET', `/microvm-snapshots/${SNAPSHOT_ID}`, () => json(snapshotInfo()))
    );

    const result = await run(snapshotMicroVm(VM_ID, flags, io()), api.layer);

    expect(Result.isSuccess(result)).toBe(true);
    expect(api.calls[0]?.body).toEqual({ name: 'after-install', expiresInMs: 86_400_000 });
    expect(api.calls[0]?.url.searchParams.get('wait')).toBe('false');
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(output).toContain(`gigadrive microvms fork ${SNAPSHOT_ID}`);
  });

  it('accepts a snapshot the API finished at once (201) and prints JSON', async () => {
    const api = fakeApi(route('POST', `/microvms/${VM_ID}/snapshots`, () => json(snapshotInfo(), 201)));

    await run(snapshotMicroVm(VM_ID, { ...flags, json: true }, io()), api.layer);

    expect(api.calls).toHaveLength(1);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({ id: SNAPSHOT_ID, status: 'ready' });
  });

  it('fails with the error of a failed snapshot', async () => {
    const api = fakeApi(
      route('POST', `/microvms/${VM_ID}/snapshots`, () => json(snapshotInfo({ status: 'creating' }), 202)),
      route('GET', `/microvm-snapshots/${SNAPSHOT_ID}`, () =>
        json(snapshotInfo({ status: 'failed', error: 'capture failed' }))
      )
    );

    const result = await run(snapshotMicroVm(VM_ID, flags, io()), api.layer);

    expect(Result.isFailure(result) && result.failure.message).toContain('capture failed');
  });

  it('refuses a bad --wait-timeout before pausing', async () => {
    const api = fakeApi();

    const result = await run(pauseMicroVm(VM_ID, { json: false, waitTimeout: Option.some('soon') }, io()), api.layer);

    expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    expect(api.calls).toHaveLength(0);
  });

  it('refuses a snapshot list limit under 1', async () => {
    const api = fakeApi();

    const result = await run(listSnapshots({ app: Option.none(), limit: 0, json: false }), api.layer);

    expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    expect(api.calls).toHaveLength(0);
  });

  it('refuses an expiry under a minute or without a unit', async () => {
    const api = fakeApi();
    for (const expires of ['30s', '5']) {
      const result = await run(snapshotMicroVm(VM_ID, { ...flags, expires: Option.some(expires) }, io()), api.layer);
      expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
    }
    expect(api.calls).toHaveLength(0);
  });

  it('lists snapshots of the linked application as a table', async () => {
    const api = fakeApi(
      route('GET', '/microvm-snapshots', () =>
        json({ data: [snapshotInfo()], pagination: { nextCursor: null, hasMore: false } })
      )
    );

    await run(listSnapshots({ app: Option.none(), limit: 50, json: false }), api.layer);

    expect(api.calls[0]?.url.searchParams.get('applicationId')).toBe('app-linked');
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(output).toContain(SNAPSHOT_ID);
    expect(output).toContain('after-install');
  });

  it('forks a snapshot into a new microVM and waits for it', async () => {
    const api = fakeApi(
      route('POST', '/microvms', () => json(vmInfo({ status: 'pending' }), 202)),
      route('GET', '/microvms/vm-1', () => json(vmInfo()))
    );

    const result = await run(
      forkMicroVm(
        SNAPSHOT_ID,
        {
          app: Option.none(),
          disk: Option.none(),
          timeout: Option.some('30m'),
          ports: ['3000'],
          env: [],
          metadata: [],
          denyEgress: false,
          privatePreviews: false,
          allowEgress: [],
          inject: [],
          injectFile: Option.none(),
          pauseOnTimeout: false,
          autoResume: false,
          region: Option.none(),
          json: true,
        },
        io()
      ),
      api.layer
    );

    expect(Result.isSuccess(result) && result.success.status).toBe('running');
    expect(api.calls[0]?.body).toEqual({
      applicationId: 'app-linked',
      snapshotId: SNAPSHOT_ID,
      timeoutMs: 1_800_000,
      ports: [3000],
    });
  });

  it('refuses IDs that cannot be a microVM or snapshot', async () => {
    const microvm = await Effect.runPromise(Effect.result(requireId('microVM', 'nope')));
    const snapshot = await Effect.runPromise(Effect.result(requireId('snapshot', 'nope')));
    expect(Result.isFailure(microvm) && microvm.failure.message).toBe(
      'nope is not a microVM ID. List your microVMs with "gigadrive microvms ls".'
    );
    expect(Result.isFailure(snapshot) && snapshot.failure.message).toContain('gigadrive microvms snapshots ls');
    expect(Result.isSuccess(await Effect.runPromise(Effect.result(requireId('microVM', VM_ID))))).toBe(true);
  });

  it('rejects a malformed ID on the command line without calling the API', async () => {
    const api = fakeApi();

    const result = await runCli(['microvms', 'pause', 'nope'], api.layer);

    expect(Result.isFailure(result)).toBe(true);
    expect(String(errorSpy.mock.calls.at(-1)?.[0])).toBe(
      'nope is not a microVM ID. List your microVMs with "gigadrive microvms ls".'
    );
    expect(api.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// error messages (#659)
// ---------------------------------------------------------------------------

describe('errorMessage hints', () => {
  it('tells how to pick an application', () => {
    expect(
      errorMessage('list microVMs', {
        _tag: 'ApiRequestError',
        message: '`applicationId` is required unless the credential belongs to an application, deployment or function',
        statusCode: 400,
      })
    ).toBe('No application selected. Pass --app <id> or run "gigadrive link" in your project directory.');
  });

  it('explains a malformed ID and a missing resource', () => {
    expect(
      errorMessage('get the microVM', {
        _tag: 'ApiRequestError',
        message: "Property 'id' should be uuid",
        statusCode: 400,
      })
    ).toContain('not in the right format');
    expect(
      errorMessage('get the microVM', { _tag: 'ApiRequestError', message: 'microVM not found', statusCode: 404 })
    ).toContain('gigadrive microvms ls');
  });
});

// ---------------------------------------------------------------------------
// cp concurrency and retries (#657)
// ---------------------------------------------------------------------------

describe('copyFiles concurrency', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gigadrive-cp-concurrency-'));
    await mkdir(join(dir, 'site'));
    for (let index = 0; index < 12; index += 1) await writeFile(join(dir, 'site', `f${index}.txt`), `file ${index}`);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('keeps at most --concurrency uploads in flight and reports progress on stderr', async () => {
    let inFlight = 0;
    let peak = 0;
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () => json({ error: 'Not found' }, 404)),
      async (url, init) => {
        if (init?.method !== 'PUT') return undefined;
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await sleep(5);
        inFlight -= 1;
        return json({ path: url.searchParams.get('path'), bytes: 6 });
      }
    );
    const { writes, stream } = fakeStream();

    const result = await run(
      copyFiles(join(dir, 'site'), 'vm:vm-1:/srv', { concurrency: 3, progress: stream }),
      api.layer
    );

    expect(Result.isSuccess(result) && result.success.files).toBe(12);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect(writes.join('')).toContain('Uploaded 12/12 files');
  });

  it('retries a file after a server error or a dropped connection, but not after a 4xx', async () => {
    const attempts = new Map<string, number>();
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () => json({ error: 'Not found' }, 404)),
      (url, init) => {
        if (init?.method !== 'PUT') return undefined;
        const path = url.searchParams.get('path') ?? '';
        const attempt = (attempts.get(path) ?? 0) + 1;
        attempts.set(path, attempt);
        if (path.endsWith('f1.txt') && attempt === 1) return json({ error: 'Bad gateway' }, 502);
        if (path.endsWith('f2.txt') && attempt === 1) throw new TypeError('fetch failed');
        return json({ path, bytes: 6 });
      }
    );

    const result = await run(
      copyFiles(join(dir, 'site'), 'vm:vm-1:/srv', { progress: fakeStream().stream, retryDelay: '1 millis' }),
      api.layer
    );

    expect(Result.isSuccess(result)).toBe(true);
    expect(attempts.get('/srv/f1.txt')).toBe(2);
    expect(attempts.get('/srv/f2.txt')).toBe(2);
    expect(isTransientCopyError(toApiRequestError(new Error('fetch failed')))).toBe(true);
  });

  it('fails without retrying on a client error', async () => {
    let puts = 0;
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () => json({ error: 'Not found' }, 404)),
      route('PUT', '/microvms/vm-1/files/content', () => {
        puts += 1;
        return json({ error: 'Forbidden' }, 403);
      })
    );

    const result = await run(
      copyFiles(join(dir, 'site', 'f0.txt'), 'vm:vm-1:/srv/f0.txt', { retryDelay: '1 millis' }),
      api.layer
    );

    expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: 'ApiRequestError', statusCode: 403 });
    expect(puts).toBe(1);
  });

  it('refuses a concurrency outside 1 to 64', async () => {
    const result = await run(copyFiles(join(dir, 'site'), 'vm:vm-1:/srv', { concurrency: 0 }), fakeApi().layer);

    expect(Result.isFailure(result) && result.failure._tag).toBe('InvalidMicroVmOptionsError');
  });

  it('downloads a directory with bounded concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const entries = Array.from({ length: 10 }, (_, index) => ({
      path: `/app/dist/f${index}.js`,
      name: `f${index}.js`,
      type: 'file',
      size: 1,
      mode: '0644',
      modifiedAt: '2026-10-23T12:00:00.000Z',
    }));
    const api = fakeApi(
      route('GET', '/microvms/vm-1/files/stat', () =>
        json({ path: '/app/dist', name: 'dist', type: 'directory', size: 0, mode: '0755', modifiedAt: '' })
      ),
      route('GET', '/microvms/vm-1/files', () => json({ entries, truncated: false })),
      async (url, init) => {
        if ((init?.method ?? 'GET') !== 'GET' || url.pathname !== '/microvms/vm-1/files/content') return undefined;
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await sleep(5);
        inFlight -= 1;
        return new Response('x');
      }
    );

    const result = await run(
      copyFiles('vm:vm-1:/app/dist', join(dir, 'out'), { concurrency: 4, progress: fakeStream().stream }),
      api.layer
    );

    expect(Result.isSuccess(result) && result.success.files).toBe(10);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(await readFile(join(dir, 'out', 'f9.js'), 'utf8')).toBe('x');
  });
});
