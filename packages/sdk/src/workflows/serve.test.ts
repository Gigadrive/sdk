import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../errors';
import { signQueueDelivery } from '../queues/signature';
import type { WorkflowTurnResult } from '../resources/workflows';
import { serve, type ServeOptions, type StandardSchema, workflow } from './index';

const SECRET = 'test-signing-secret';

const greet = workflow(
  {
    name: 'greet',
    description: 'Says hello',
    maxAttempts: 4,
    timeout: '10m',
    concurrency: { limit: 5, key: ({ name }) => name, perKey: 2 },
    rateLimit: { count: 10, period: '1m' },
    schedule: [{ cron: '0 8 * * *', timezone: 'Europe/Berlin', input: { name: 'everyone' } }],
  },
  async ({ input, step }: { input: { name: string }; step: import('./index').WorkflowSteps }) =>
    step.run('greet', () => `Hello ${input.name}`)
);

const urlSchema: StandardSchema<{ url: string }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) =>
      typeof (value as { url?: unknown } | undefined)?.url === 'string'
        ? { value: value as { url: string } }
        : { issues: [{ message: 'Required', path: ['url'] }] },
  },
};

const turnResult = (): WorkflowTurnResult => ({
  status: 'execute',
  epoch: 7,
  run: {
    id: 'run-1',
    workflow: 'greet',
    status: 'running',
    trigger: 'api',
    schedule: null,
    attempt: 1,
    error: null,
    idempotencyKey: null,
    concurrencyKey: null,
    deploymentId: null,
    parentRunId: null,
    wakeAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    input: { name: 'Jane' },
  },
  steps: [],
});

const api = {
  start: vi.fn(),
  startBatch: vi.fn(),
  beginTurn: vi.fn(),
  checkpoint: vi.fn(),
};

/** Sends a request the way the platform does. */
const deliver = async (
  message: unknown,
  {
    queue = 'workflow.greet',
    signedQueue = queue,
    headers = {},
    options = {},
  }: { queue?: string; signedQueue?: string; headers?: Record<string, string>; options?: ServeOptions } = {}
) => {
  const body = typeof message === 'string' ? message : JSON.stringify(message);
  const signature = await signQueueDelivery({
    secret: SECRET,
    queue: signedQueue,
    messageId: 'message-1',
    attempt: 1,
    body: new TextEncoder().encode(body),
  });
  const { POST } = serve([greet], { client: { workflows: api }, signingSecret: SECRET, ...options });
  return POST(
    new Request('https://app.example.com/api/workflows', {
      method: 'POST',
      body,
      headers: {
        'x-gigadrive-queue-name': queue,
        'x-gigadrive-queue-message-id': 'message-1',
        'x-gigadrive-queue-attempt': '1',
        'x-gigadrive-queue-signature': signature,
        ...headers,
      },
    })
  );
};

const turn = { v: 1, kind: 'turn', runId: 'run-1', turn: 3 };

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  api.start.mockResolvedValue({ runId: 'run-2', created: true });
  api.beginTurn.mockResolvedValue(turnResult());
  api.checkpoint.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const mock of Object.values(api)) mock.mockReset();
});

describe('serve', () => {
  it('lists its workflows for the platform, without needing credentials', async () => {
    const response = await deliver(
      { v: 1, kind: 'manifest' },
      { queue: '$workflows-manifest', options: { client: undefined } }
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      protocol: 1,
      workflows: [
        {
          name: 'greet',
          description: 'Says hello',
          maxAttempts: 4,
          timeoutSeconds: 600,
          concurrency: 5,
          concurrencyPerKey: 2,
          rateLimit: { count: 10, periodSeconds: 60 },
          schedules: [{ name: 'default', cron: '0 8 * * *', timezone: 'Europe/Berlin', input: { name: 'everyone' } }],
        },
      ],
    });
  });

  it.each([
    [
      'the schema refuses',
      workflow({ name: 'crawl', input: urlSchema, schedule: '0 3 * * *' }, () => undefined),
      'Invalid input for workflow "crawl": url: Required',
    ],
    [
      'the concurrency key cannot be read from',
      workflow<{ url: string }>(
        { name: 'crawl', concurrency: { key: ({ url }) => new URL(url).hostname }, schedule: '0 3 * * *' },
        () => undefined
      ),
      'Cannot destructure',
    ],
    [
      'the concurrency key complains about at length',
      workflow<{ url: string }>(
        {
          name: 'crawl',
          concurrency: {
            key: () => {
              throw new Error('x'.repeat(100_000));
            },
          },
          schedule: '0 3 * * *',
        },
        () => undefined
      ),
      /^x{1000}$/,
    ],
  ])('leaves out a schedule with an input %s, and says why', async (_name, crawl, reason) => {
    const { POST } = serve([greet, crawl], { allowUnsigned: true });
    const response = await POST(
      new Request('https://app.example.com/api/workflows', {
        method: 'POST',
        body: JSON.stringify({ v: 1, kind: 'manifest' }),
        headers: { 'x-gigadrive-queue-name': '$workflows-manifest', 'x-gigadrive-queue-message-id': 'message-1' },
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      protocol: 1,
      workflows: [
        expect.objectContaining({ name: 'greet', schedules: [expect.objectContaining({ name: 'default' })] }),
        expect.objectContaining({ name: 'crawl', schedules: [] }),
      ],
      problems: [{ workflow: 'crawl', schedule: 'default', message: expect.stringMatching(reason) as string }],
    });
  });

  it('executes a turn and saves it under the numbers it was given', async () => {
    const response = await deliver(turn, {
      headers: {
        'x-gigadrive-queue-deployment-id': 'deployment-1',
        'x-gigadrive-queue-group-key': 'jane',
        'x-request-id': 'request-1',
      },
      options: { environment: 'staging' },
    });
    expect(response.status).toBe(200);
    expect(api.beginTurn).toHaveBeenCalledWith(
      'run-1',
      {
        turn: 3,
        messageId: 'message-1',
        grouped: true,
        maxAttempts: 4,
        deploymentId: 'deployment-1',
        requestId: 'request-1',
      },
      { environment: 'staging' }
    );
    expect(api.checkpoint).toHaveBeenLastCalledWith(
      'run-1',
      expect.objectContaining({ turn: 3, epoch: 7, outcome: { type: 'complete', output: 'Hello Jane' } }),
      { environment: 'staging' }
    );
  });

  it('names no request when the delivery does not', async () => {
    await deliver(turn);
    expect(api.beginTurn.mock.lastCall?.[1]).not.toHaveProperty('requestId');
  });

  it('defers a message whose turn is still being executed', async () => {
    api.beginTurn.mockResolvedValue({ status: 'busy', retryAfterSeconds: 31 });
    const response = await deliver(turn);
    expect([response.status, response.headers.get('x-gigadrive-queue-retry-after')]).toEqual([200, '31']);
    expect(api.checkpoint).not.toHaveBeenCalled();
  });

  it('acknowledges a message there is nothing to do for', async () => {
    api.beginTurn.mockResolvedValue({ status: 'skip', reason: 'finished' });
    const response = await deliver(turn);
    expect(response.status).toBe(200);
    expect(api.checkpoint).not.toHaveBeenCalled();
  });

  it('acknowledges a turn another delivery took over', async () => {
    api.checkpoint.mockRejectedValue(new ApiError('The turn is lost', 409, 'turn_lost'));
    const response = await deliver(turn);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'lost' });
  });

  it('asks for the message again when the platform cannot be reached', async () => {
    api.beginTurn.mockRejectedValue(new ApiError('Unavailable', 503, 'unavailable'));
    const response = await deliver(turn);
    expect(response.status).toBe(500);
  });

  it('starts one run per message of a schedule', async () => {
    const response = await deliver({ v: 1, kind: 'schedule', schedule: 'default', input: { name: 'everyone' } });
    expect(response.status).toBe(200);
    expect(api.start).toHaveBeenCalledWith(
      'greet',
      {
        input: { name: 'everyone' },
        concurrencyKey: 'everyone',
        idempotencyKey: '$schedule:message-1',
        schedule: 'default',
      },
      { applicationId: undefined, environment: undefined }
    );
  });

  it.each([
    ['whose input is refused', { uri: 'x' }, 'WorkflowInputError'],
    ['whose concurrency key cannot be told', { url: 'no address' }, 'TypeError'],
  ])('starts the run of a schedule %s, so that it fails where it can be seen', async (_case, input, error) => {
    const crawl = workflow(
      { name: 'crawl', input: urlSchema, maxAttempts: 1, concurrency: { key: ({ url }) => new URL(url).hostname } },
      () => undefined
    );
    const { POST } = serve([crawl], { client: { workflows: api }, allowUnsigned: true });
    const send = (body: unknown) =>
      POST(
        new Request('https://app.example.com/api/workflows', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'x-gigadrive-queue-name': 'workflow.crawl', 'x-gigadrive-queue-message-id': 'message-1' },
        })
      );
    expect((await send({ v: 1, kind: 'schedule', schedule: 'nightly', input })).status).toBe(200);
    expect(api.start).toHaveBeenCalledWith(
      'crawl',
      { input, idempotencyKey: '$schedule:message-1', schedule: 'nightly' },
      expect.anything()
    );

    const begun = turnResult();
    api.beginTurn.mockResolvedValue({
      ...begun,
      run: { ...begun.run, workflow: 'crawl', trigger: 'schedule', schedule: 'nightly', input },
    });
    expect((await send(turn)).status).toBe(200);
    expect(api.checkpoint).toHaveBeenLastCalledWith(
      'run-1',
      expect.objectContaining({ outcome: { type: 'fail', error: expect.objectContaining({ name: error }) } }),
      expect.anything()
    );
  });

  it('gives the handler of a scheduled run the input as it is, also when the key changes its own', async () => {
    const seen: unknown[] = [];
    const merge = workflow<{ ids: string[] }>(
      { name: 'merge', concurrency: { key: ({ ids }) => ids.sort().join() } },
      ({ input }) => void seen.push(input)
    );
    const { POST } = serve([merge], { client: { workflows: api }, allowUnsigned: true });
    const begun = turnResult();
    api.beginTurn.mockResolvedValue({
      ...begun,
      run: { ...begun.run, workflow: 'merge', trigger: 'schedule', schedule: 'nightly', input: { ids: ['b', 'a'] } },
    });
    const response = await POST(
      new Request('https://app.example.com/api/workflows', {
        method: 'POST',
        body: JSON.stringify(turn),
        headers: { 'x-gigadrive-queue-name': 'workflow.merge', 'x-gigadrive-queue-message-id': 'message-1' },
      })
    );
    expect(response.status).toBe(200);
    expect(seen).toEqual([{ ids: ['b', 'a'] }]);
  });

  it('gives a workflow it does not serve up for good', async () => {
    const response = await deliver(turn, { queue: 'workflow.unknown' });
    expect(response.headers.get('x-gigadrive-queue-action')).toBe('dead-letter');
    expect(response.headers.get('x-gigadrive-queue-error')).toContain('"unknown"');
    expect(response.ok).toBe(false);
  });

  it.each([
    ['a foreign secret', { options: { signingSecret: 'other' } }],
    ['a signature for another queue', { signedQueue: 'workflow.other' }],
    ['no signature', { headers: { 'x-gigadrive-queue-signature': '' } }],
    ['another message id', { headers: { 'x-gigadrive-queue-message-id': 'message-2' } }],
  ])('refuses a request with %s', async (_name, delivery) => {
    const response = await deliver(turn, delivery);
    expect(response.status).toBe(401);
    expect(api.beginTurn).not.toHaveBeenCalled();
  });

  it('refuses every request when it has no secret to check with', async () => {
    vi.stubEnv('GIGADRIVE_QUEUE_SIGNING_SECRET', '');
    const response = await deliver(turn, { options: { signingSecret: undefined } });
    expect(response.status).toBe(500);
    expect(api.beginTurn).not.toHaveBeenCalled();
  });

  it.each([
    ['no JSON', '{'],
    ['an unknown kind', { kind: 'other' }],
    ['a turn without a run', { kind: 'turn', turn: 1 }],
    ['a manifest request on a workflow queue', { kind: 'manifest' }],
  ])('refuses %s', async (_name, message) => {
    const response = await deliver(message);
    expect(response.status).toBe(400);
  });

  it('refuses a request that is no delivery', async () => {
    const { POST } = serve([greet], { allowUnsigned: true });
    const response = await POST(new Request('https://app.example.com', { method: 'POST', body: '{}' }));
    expect(response.status).toBe(400);
  });

  it('refuses two workflows of the same name, and anything that is no workflow', () => {
    expect(() => serve([greet, greet])).toThrow('Two workflows are named "greet"');
    expect(() => serve([{ name: 'fake' }])).toThrow('was not created with workflow()');
  });
});
