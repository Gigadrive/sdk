import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GigadriveClient } from '../client';
import { ApiError } from '../errors';
import type { HttpClient } from '../http-client';
import { QueuesResource } from '../resources/queues';
import { signQueueDelivery } from './signature';
import { createWorkflowQueue } from './workflow';

const APP = '0197b2f1-2f4a-7a0b-8a2d-222222222222';
const DEPLOYMENT = '0197b2f1-2f4a-7a0b-8a2d-333333333333';
const SECRET = 'workflow-secret';
const QUEUE = '__wkf_workflow_workflow//src/workflows/signup.ts//handleSignup';

const http = { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() };
const client = { queues: new QueuesResource(http as unknown as HttpClient, APP) } as unknown as GigadriveClient;

const delivery = async (body: string, headers: Record<string, string> = {}, attempt = 3) => {
  const fields = { queue: '__wkf_workflow_', messageId: 'msg-1', attempt, body };
  return new Request('https://app.example/.well-known/workflow/v1/flow', {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-gigadrive-queue-name': fields.queue,
      'x-gigadrive-queue-message-id': fields.messageId,
      'x-gigadrive-queue-attempt': String(fields.attempt),
      'x-gigadrive-queue-created-at': '1767225600000',
      'x-workflow-queue-name': QUEUE,
      'x-gigadrive-queue-signature': await signQueueDelivery({ ...fields, secret: SECRET }),
      ...headers,
    },
  });
};

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
});

/**
 * Answers sends with `sendResult` and queue creation with `create` (success
 * by default); returns the creation bodies.
 */
const routePost = (sendResult: unknown, create: () => Promise<unknown> = () => Promise.resolve({})) => {
  const creates: unknown[] = [];
  http.post.mockImplementation((path: string, body: unknown) => {
    if (path.endsWith('/queues')) {
      creates.push(body);
      return create();
    }
    return Promise.resolve(sendResult);
  });
  return creates;
};

/** The messages sent so far, one by one or in batches. */
const sentMessages = () =>
  http.post.mock.calls
    .filter(([path]: [string]) => path.endsWith('/messages'))
    .flatMap(([, body]: [string, Record<string, unknown> & { messages?: Record<string, unknown>[] }]) =>
      body.messages ? body.messages : [body]
    );

const SENT = { messageId: 'msg-1', deduplicated: false, deliverAt: '2026-01-01T00:00:00.000Z' };

afterEach(() => vi.unstubAllEnvs());

describe('createWorkflowQueue', () => {
  it('reports the deployment from the environment', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', DEPLOYMENT);
    await expect(createWorkflowQueue({ client }).getDeploymentId()).resolves.toBe(DEPLOYMENT);
    await expect(createWorkflowQueue({ client, deploymentId: 'explicit' }).getDeploymentId()).resolves.toBe('explicit');
  });

  it('creates one push queue per prefix, then sends with delay, pinning and deduplication', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', DEPLOYMENT);
    const creates = routePost({ messageId: 'msg-1', deduplicated: false, deliverAt: '2026-01-01T00:00:00.000Z' });
    const world = createWorkflowQueue({ client });
    const message = { runId: 'wrun_1', stepInput: { input: new Uint8Array([104, 105]) } };

    await expect(
      world.queue(QUEUE, message, {
        idempotencyKey: 'step:1',
        delaySeconds: 2.5,
        headers: { traceparent: '00-abc', 'x-gigadrive-queue-name': 'spoofed', 'x-real-ip': '203.0.113.9' },
      })
    ).resolves.toEqual({ messageId: 'msg-1' });
    await world.queue(`${QUEUE}-2`, { runId: 'wrun_2' }, { deploymentId: 'dpl_local@1.0.0' });

    expect(creates).toEqual([
      {
        environment: undefined,
        name: '__wkf_workflow_',
        maxAttempts: 100,
        visibilityTimeoutSeconds: 900,
        retentionSeconds: 604_800,
        retryBackoffMinSeconds: 1,
        retryBackoffMaxSeconds: 120,
        deadLetter: true,
        consumerPath: '/.well-known/workflow/v1/flow',
      },
    ]);
    expect(http.put).not.toHaveBeenCalled();
    const sends = http.post.mock.calls.filter(([path]: [string]) => path.endsWith('/messages'));
    const [path, first] = sends[0]! as [string, Record<string, unknown>];
    expect(path).toBe(`/applications/${APP}/queues/__wkf_workflow_/messages`);
    // Without a deployment from the runtime, the message is pinned to the sending deployment.
    expect(first).toMatchObject({
      autoCreate: false,
      contentType: 'application/json',
      headers: { traceparent: '00-abc', 'x-workflow-queue-name': QUEUE },
      delaySeconds: 3,
      deduplicationKey: 'step:1',
      deploymentId: DEPLOYMENT,
    });
    expect(first.headers).toEqual({ traceparent: '00-abc', 'x-workflow-queue-name': QUEUE });
    expect(JSON.parse(first.body as string)).toEqual({
      runId: 'wrun_1',
      stepInput: { input: { __type: 'Uint8Array', data: 'aGk=' } },
    });
    // A deployment id that is not a Gigadrive UUID (the local World's) pins nothing.
    expect(sends[1]![1]).not.toHaveProperty('deploymentId');
  });

  it('keeps an existing queue untouched without settings', async () => {
    routePost(SENT, () => Promise.reject(new ApiError('exists', 409, 'queue_exists')));
    await expect(createWorkflowQueue({ client }).queue(QUEUE, {})).resolves.toEqual({ messageId: 'msg-1' });
    expect(http.patch).not.toHaveBeenCalled();
  });

  it('creates a queue with explicit settings over the defaults, and applies only those to an existing one', async () => {
    const queueSettings = { concurrency: 5 };
    const creates = routePost(SENT);
    await createWorkflowQueue({ client, queueSettings }).queue(QUEUE, {});
    expect(creates).toEqual([expect.objectContaining({ concurrency: 5, maxAttempts: 100, retentionSeconds: 604_800 })]);
    expect(http.patch).not.toHaveBeenCalled();

    routePost(SENT, () => Promise.reject(new ApiError('exists', 409, 'queue_exists')));
    http.patch.mockResolvedValue({});
    await createWorkflowQueue({ client, queueSettings }).queue(QUEUE, {});
    await createWorkflowQueue({ client, queueSettings, consumerPath: '/custom' }).queue(QUEUE, {});
    const path = `/applications/${APP}/queues/__wkf_workflow_`;
    expect(http.patch.mock.calls).toEqual([
      [path, { environment: undefined, concurrency: 5 }],
      [path, { environment: undefined, concurrency: 5, consumerPath: '/custom' }],
    ]);
  });

  it.each([
    [1, 50],
    [200, 200],
  ])('never gives up before the runtime can record why a run failed (%i attempts)', async (maxAttempts, applied) => {
    const creates = routePost(SENT);
    await createWorkflowQueue({ client, queueSettings: { maxAttempts } }).queue(QUEUE, {});
    expect(creates).toEqual([expect.objectContaining({ maxAttempts: applied })]);
  });

  describe('in an application with a base path', () => {
    const BASE_PATH = Symbol.for('@workflow/core/basePath');
    const mounted = '/docs/.well-known/workflow/v1/flow';
    const queueExists = () => Promise.reject(new ApiError('exists', 409, 'queue_exists'));
    const queuePath = `/applications/${APP}/queues/__wkf_workflow_`;
    afterEach(() => Reflect.deleteProperty(globalThis, BASE_PATH));

    it('delivers to the handler under the base path', async () => {
      Reflect.set(globalThis, BASE_PATH, '/docs');
      const creates = routePost(SENT);
      await createWorkflowQueue({ client }).queue(QUEUE, {});
      expect(creates).toEqual([expect.objectContaining({ consumerPath: mounted })]);
      expect(http.get).not.toHaveBeenCalled();
    });

    it('moves the deliveries of an existing queue when the base path changed, and nothing else', async () => {
      Reflect.set(globalThis, BASE_PATH, '/docs');
      routePost(SENT, queueExists);
      http.get.mockResolvedValue({ consumerPath: '/.well-known/workflow/v1/flow', concurrency: 5 });
      http.patch.mockResolvedValue({});
      const world = createWorkflowQueue({ client });
      await world.queue(QUEUE, {});
      await world.queue(QUEUE, {});
      expect(http.patch.mock.calls).toEqual([[queuePath, { environment: undefined, consumerPath: mounted }]]);
    });

    it.each([
      ['the queue already delivers there', '/docs', undefined],
      ['the handler has not loaded, so the base path is unknown', undefined, undefined],
      ['the application names the path itself', '/docs', '/custom'],
    ])('leaves an existing queue alone when %s', async (_label, basePath, consumerPath) => {
      if (basePath !== undefined) Reflect.set(globalThis, BASE_PATH, basePath);
      routePost(SENT, queueExists);
      http.get.mockResolvedValue({ consumerPath: mounted });
      await expect(createWorkflowQueue({ client, consumerPath }).queue(QUEUE, {})).resolves.toEqual({
        messageId: 'msg-1',
      });
      expect(http.patch).not.toHaveBeenCalled();
    });
  });

  it('hashes idempotency keys longer than a deduplication key allows', async () => {
    routePost({ messageId: 'msg-1', deduplicated: true, deliverAt: '2026-01-01T00:00:00.000Z' });
    const world = createWorkflowQueue({ client });

    await world.queue(QUEUE, {}, { idempotencyKey: 'k'.repeat(300) });
    await world.queue(QUEUE, {}, { idempotencyKey: 'k'.repeat(300) });

    const keys = http.post.mock.calls
      .filter(([path]: [string]) => path.endsWith('/messages'))
      .map(([, body]: [string, { deduplicationKey: string }]) => body.deduplicationKey);
    expect(keys[0]).toMatch(/^wkf:sha256:[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it('sends the wakes of a run in order and leaves everything else parallel', async () => {
    routePost(SENT);
    const world = createWorkflowQueue({ client });
    const run = { runId: 'wrun_1', runSpecVersion: 9 };

    await world.queue(QUEUE, run);
    await world.queue(QUEUE, { runId: 'wrun_2', runInput: { specVersion: 11, input: new Uint8Array(1) } });
    await world.queue(QUEUE, { ...run, stepId: 'step_1', runContext: { specVersion: 9 } });
    await world.queue(QUEUE, { ...run, waitContinuation: { correlationId: 'wait_1', attempt: 0, resumeAtMs: 5 } });
    await world.queue(QUEUE, { runId: 'wrun_1', runSpecVersion: 8 });
    await world.queue(QUEUE, { runId: 'wrun_1' });
    await world.queue(QUEUE, { __healthCheck: true, runId: 'wrun_1', runSpecVersion: 9 });

    expect(sentMessages().map((message) => message.groupKey)).toEqual([
      'wrun_1',
      'wrun_2',
      ...Array(5).fill(undefined),
    ]);
  });

  it('keeps a delayed wake out of the group until it is due', async () => {
    routePost(SENT);
    const world = createWorkflowQueue({ client, signingSecret: SECRET });
    const message = { runId: 'wrun_1', runSpecVersion: 9, waitContinuation: { correlationId: 'wait_1', attempt: 0 } };

    await world.queue(QUEUE, message, { delaySeconds: 3_600, idempotencyKey: 'wait:1' });
    const [timer] = sentMessages();
    expect(timer).toMatchObject({ delaySeconds: 3_600, deduplicationKey: 'wait:1' });
    expect(timer).not.toHaveProperty('groupKey');

    const handler = vi.fn();
    const response = await world.createQueueHandler(
      '__wkf_workflow_',
      handler
    )(await delivery(timer!.body as string, timer!.headers as Record<string, string>, 1));

    expect(response.status).toBe(200);
    expect(handler).not.toHaveBeenCalled();
    const wake = sentMessages()[1]!;
    expect(wake).toMatchObject({ body: timer!.body, groupKey: 'wrun_1', deduplicationKey: 'wake:msg-1' });
    expect(wake).not.toHaveProperty('delaySeconds');
    // The mark is gone, so the next delivery reaches the runtime.
    expect(wake.headers).toEqual({ 'x-workflow-queue-name': QUEUE });
  });

  it('drops headers the API would refuse, and caps the delay', async () => {
    routePost(SENT);
    await createWorkflowQueue({ client }).queue(
      QUEUE,
      {},
      {
        delaySeconds: 1e9,
        headers: {
          traceparent: '00-abc',
          baggage: 'x'.repeat(2_000),
          'bad name': '1',
          broken: 'a\nb',
          'X-Workflow-Queue-Name': 'spoofed',
          ...Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`x-extra-${String(index)}`, '1'])),
        },
      }
    );
    const [message] = sentMessages();
    const headers = message!.headers as Record<string, string>;
    expect(message!.delaySeconds).toBe(31_536_000);
    expect(Object.keys(headers)).toHaveLength(32);
    expect(headers).toMatchObject({ traceparent: '00-abc', 'x-workflow-queue-name': QUEUE });
    expect(headers).not.toHaveProperty('baggage');
  });

  it('sends again after a transient failure and gives up on a permanent one', async () => {
    vi.useFakeTimers();
    try {
      const answers = [
        () => Promise.reject(new TypeError('fetch failed')),
        () => Promise.reject(new ApiError('busy', 503)),
        () => Promise.resolve(SENT),
        () => Promise.reject(new ApiError('no such thing', 400, 'invalid_request', 'deployment_mismatch')),
      ];
      http.post.mockImplementation((path: string) =>
        path.endsWith('/queues') ? Promise.resolve({}) : answers.shift()!()
      );
      const world = createWorkflowQueue({ client });

      const sent = world.queue(QUEUE, { runId: 'wrun_1' });
      await vi.runAllTimersAsync();
      await expect(sent).resolves.toEqual({ messageId: 'msg-1' });

      const refused = await world.queue(QUEUE, { runId: 'wrun_1' }).catch((error: unknown) => error);
      expect(refused).toMatchObject({ status: 400 });
      expect(world.isDeploymentUnavailableError(refused)).toBe(true);
      expect(world.isDeploymentUnavailableError(new ApiError('busy', 503))).toBe(false);
      expect(answers).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a message the queue cannot hold and says what to do', async () => {
    routePost({ results: [SENT] });
    const world = createWorkflowQueue({ client });
    const large = { runId: 'wrun_1', runInput: { input: new Uint8Array(1_000_000) } };

    await expect(world.queue(QUEUE, large)).rejects.toThrow(/holds at most 1048576.*pass a reference/);
    await expect(world.queueBatch(QUEUE, [{ message: large }, { message: {} }])).resolves.toEqual([
      { messageId: null, error: expect.stringContaining('holds at most') as string, retryable: false },
      { messageId: 'msg-1' },
    ]);
  });

  it('retries creating the queue after a failure and rejects foreign queue names', async () => {
    let failures = 1;
    routePost({ messageId: 'msg-1', deduplicated: false, deliverAt: '2026-01-01T00:00:00.000Z' }, () =>
      failures-- > 0 ? Promise.reject(new Error('unavailable')) : Promise.resolve({})
    );
    const world = createWorkflowQueue({ client });

    await expect(world.queue(QUEUE, {})).rejects.toThrow('unavailable');
    await expect(world.queue(QUEUE, {})).resolves.toEqual({ messageId: 'msg-1' });
    await expect(world.queue('emails', {})).rejects.toThrow('not a Workflow SDK queue name');
  });

  it('publishes batches and reports per-message failures in order', async () => {
    routePost({
      results: [
        { messageId: 'a', deduplicated: false, deliverAt: '2026-01-01T00:00:00.000Z' },
        { messageId: null, error: 'Storage limit reached', code: 'backlog_full', retryable: true },
      ],
    });
    const world = createWorkflowQueue({ client });

    await expect(world.queueBatch(QUEUE, [{ message: { n: 1 } }, { message: { n: 2 } }])).resolves.toEqual([
      { messageId: 'a' },
      { messageId: null, error: 'Storage limit reached', retryable: true },
    ]);
  });

  it('splits batches by count and size, and reports a failed part in place', async () => {
    const batches: number[] = [];
    http.post.mockImplementation((path: string, body: { messages?: { body: string }[] }) => {
      if (!body.messages) return Promise.resolve({});
      batches.push(body.messages.length);
      if (body.messages.some((message) => message.body.includes('refuse'))) {
        return Promise.reject(new ApiError('Not allowed', 403));
      }
      return Promise.resolve({
        results: body.messages.map((message) => ({ ...SENT, messageId: message.body.slice(0, 8) })),
      });
    });
    const world = createWorkflowQueue({ client });

    const many = Array.from({ length: 150 }, (_, n) => ({ message: { n: n < 100 ? n : 'refuse' } }));
    const results = await world.queueBatch(QUEUE, many);
    expect(batches).toEqual([100, 50]);
    expect(results).toHaveLength(150);
    expect(results[7]).toEqual({ messageId: '{"n":7}' });
    expect(results[149]).toEqual({ messageId: null, error: 'Not allowed', retryable: false });

    batches.length = 0;
    await world.queueBatch(QUEUE, Array(6).fill({ message: { data: 'x'.repeat(900_000) } }));
    expect(batches).toEqual([2, 2, 2]);

    await expect(world.queueBatch(QUEUE, [{ message: 'refuse' }])).rejects.toThrow('Not allowed');
  });

  it('serves deliveries to the Workflow handler and turns timeoutSeconds into a deferral', async () => {
    const world = createWorkflowQueue({ client, signingSecret: SECRET });
    const handler = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({ timeoutSeconds: 90.2 });
    const serve = world.createQueueHandler('__wkf_workflow_', handler);
    const body = JSON.stringify({ runId: 'wrun_1', stepInput: { input: { __type: 'Uint8Array', data: 'aGk=' } } });

    const acked = await serve(await delivery(body));
    expect(acked.status).toBe(200);
    expect(acked.headers.get('x-gigadrive-queue-retry-after')).toBeNull();
    expect(handler).toHaveBeenCalledWith(
      { runId: 'wrun_1', stepInput: { input: new Uint8Array([104, 105]) } },
      {
        attempt: 3,
        deliveryCount: 3,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        queueName: QUEUE,
        messageId: 'msg-1',
        requestId: undefined,
        invocationStartedAt: expect.any(Number) as number,
      }
    );

    const deferred = await serve(await delivery(body));
    expect(deferred.status).toBe(200);
    expect(deferred.headers.get('x-gigadrive-queue-retry-after')).toBe('91');
    await expect(deferred.json()).resolves.toEqual({ timeoutSeconds: 90.2 });
  });

  it('spends an attempt on the first deferral, so that the next delivery is not taken for the first', async () => {
    const world = createWorkflowQueue({ client, signingSecret: SECRET });
    const serve = (timeoutSeconds: number) =>
      world.createQueueHandler('__wkf_workflow_', () => Promise.resolve({ timeoutSeconds }));
    const step = JSON.stringify({ runId: 'wrun_1', stepId: 'step_1', runContext: { specVersion: 9 } });
    const wake = JSON.stringify({ runId: 'wrun_1', runSpecVersion: 9 });

    const first = await serve(30)(await delivery(step, {}, 1));
    expect([first.status, first.headers.get('retry-after')]).toEqual([503, '30']);
    // A step retries as often as it says, so later deferrals are free.
    const later = await serve(30)(await delivery(step, {}, 2));
    expect([later.status, later.headers.get('x-gigadrive-queue-retry-after')]).toEqual([200, '30']);
    // An orchestrator that stands down is counted every time.
    const standDown = await serve(1)(await delivery(wake, {}, 7));
    expect([standDown.status, standDown.headers.get('retry-after')]).toEqual([503, '1']);
    // A delay that is not a number never acknowledges the message.
    const nonsense = await serve(Number.NaN)(await delivery(wake, {}, 7));
    expect([nonsense.status, nonsense.headers.get('retry-after')]).toEqual([503, '86400']);
  });

  it('hands a run over to a new message that does not start it again', async () => {
    routePost(SENT);
    const world = createWorkflowQueue({ client, signingSecret: SECRET });
    const handoff = world.createQueueHandler('__wkf_workflow_', () => Promise.resolve({ timeoutSeconds: 0 }));
    const start = JSON.stringify({ runId: 'wrun_1', traceCarrier: { a: '1' }, runInput: { specVersion: 11 } });

    const response = await handoff(await delivery(start, {}, 1));
    expect(response.status).toBe(200);
    expect(response.headers.get('x-gigadrive-queue-retry-after')).toBeNull();
    const [next] = sentMessages();
    expect(next).toMatchObject({ groupKey: 'wrun_1', deduplicationKey: 'handoff:msg-1:1' });
    expect(JSON.parse(next!.body as string)).toEqual({ runId: 'wrun_1', traceCarrier: { a: '1' }, runSpecVersion: 11 });

    // Without the new message the run would end here, so the old one is retried.
    http.post.mockRejectedValue(new ApiError('Not allowed', 403));
    expect((await handoff(await delivery(start, {}, 1))).status).toBe(500);
  });

  it('answers invocations with the result and maps failures', async () => {
    const world = createWorkflowQueue({ client, signingSecret: SECRET });

    const invoked = await world.createQueueHandler('__wkf_workflow_', () => Promise.resolve({ value: 42 }))(
      await delivery(JSON.stringify({ runId: 'wrun_1', invoke: true }))
    );
    await expect(invoked.json()).resolves.toEqual({ result: { value: 42 } });

    const failed = await world.createQueueHandler('__wkf_workflow_', () => Promise.reject(new Error('replay failed')))(
      await delivery('{"runId":"wrun_1"}')
    );
    expect(failed.status).toBe(500);

    const malformed = await world.createQueueHandler('__wkf_workflow_', vi.fn())(await delivery('{oops'));
    expect(malformed.status).toBe(422);
    expect(malformed.headers.get('x-gigadrive-queue-action')).toBe('dead-letter');
  });

  it('refuses a delivery whose signed queue is not the Workflow queue', async () => {
    const world = createWorkflowQueue({ client, signingSecret: SECRET });
    const handler = vi.fn();
    const fields = { queue: 'emails', messageId: 'msg-1', attempt: 1, body: '{"runId":"wrun_1"}' };
    // A genuine delivery of another queue, replayed here with a Workflow queue header.
    const replayed = new Request('https://app.example/.well-known/workflow/v1/flow', {
      method: 'POST',
      body: fields.body,
      headers: {
        'x-gigadrive-queue-name': 'emails',
        'x-gigadrive-queue-message-id': fields.messageId,
        'x-gigadrive-queue-attempt': '1',
        'x-workflow-queue-name': QUEUE,
        'x-gigadrive-queue-signature': await signQueueDelivery({ ...fields, secret: SECRET }),
      },
    });
    expect((await world.createQueueHandler('__wkf_workflow_', handler)(replayed)).status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects unsigned requests, other prefixes and requests missing headers', async () => {
    const world = createWorkflowQueue({ client, signingSecret: SECRET });
    const handler = vi.fn();

    const forged = await delivery('{"runId":"wrun_1"}', { 'x-gigadrive-queue-signature': 't=1,v1=00' });
    expect((await world.createQueueHandler('__wkf_workflow_', handler)(forged)).status).toBe(401);
    expect((await world.createQueueHandler('__team_wkf_workflow_', handler)(await delivery('{}'))).status).toBe(400);
    expect(
      (
        await world.createQueueHandler(
          '__wkf_workflow_',
          handler
        )(new Request('https://app.example/.well-known/workflow/v1/flow', { method: 'POST', body: '{}' }))
      ).status
    ).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });
});
