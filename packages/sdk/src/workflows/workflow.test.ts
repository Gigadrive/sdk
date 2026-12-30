import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import type { WorkflowRunRecord } from '../resources/workflows';
import { type StandardSchema, type StartedRun, workflow, type WorkflowRun, WorkflowRunFailedError } from './index';
import { LocalWorkflows } from './local';

/** A schema that turns a numeric string into a number, like `z.object({ page: z.coerce.number() })`. */
const pageSchema: StandardSchema<{ page: string }, { page: number }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) => {
      const page = Number((value as { page?: unknown } | undefined)?.page);
      return Number.isNaN(page) ? { issues: [{ message: 'Expected a number', path: ['page'] }] } : { value: { page } };
    },
  },
};

const api = {
  list: vi.fn(),
  get: vi.fn(),
  start: vi.fn(),
  startBatch: vi.fn(),
  listRuns: vi.fn(),
  getRun: vi.fn(),
  cancelRun: vi.fn(),
  retryRun: vi.fn(),
  sendEvent: vi.fn(),
};
const client = { workflows: api };
const scope = { applicationId: undefined, environment: undefined };

beforeEach(() => {
  api.start.mockResolvedValue({ runId: 'run-1', created: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const mock of Object.values(api)) mock.mockReset();
});

describe('workflow()', () => {
  it.each([
    ['an empty name', { name: '' }],
    ['a name with a slash', { name: 'a/b' }],
    ['a name with 129 characters', { name: 'a'.repeat(129) }],
    ['no attempts', { name: 'a', maxAttempts: 0 }],
    ['a timeout over 8 hours', { name: 'a', timeout: '9h' as const }],
    ['a concurrency of 0', { name: 'a', concurrency: 0 }],
    ['a limit per key without a key', { name: 'a', concurrency: { perKey: 2 } }],
    ['a rate limit over more than a day', { name: 'a', rateLimit: { count: 1, period: '2d' as const } }],
    ['two schedules of one name', { name: 'a', schedule: [0, 1].map(() => ({ cron: '* * * * *', name: 'x' })) }],
  ])('refuses %s when it is defined', (_what, options) => {
    expect(() => workflow(options, () => undefined)).toThrow();
  });

  it('takes the types of input and output from the schema and the function', () => {
    const typed = workflow({ name: 'typed', input: pageSchema }, async ({ input, step }) => {
      expectTypeOf(input).toEqualTypeOf<{ page: number }>();
      const loaded = await step.run('load', () => ({ at: new Date(), count: 1 }));
      expectTypeOf(loaded).toEqualTypeOf<{ at: string; count: number }>();
      return loaded;
    });
    expectTypeOf(typed.trigger).parameter(0).toEqualTypeOf<{ page: string }>();
    expectTypeOf(typed.run).returns.toEqualTypeOf<WorkflowRun<{ at: string; count: number }>>();

    // An array keeps the places of values that JSON does not know.
    workflow({ name: 'arrays' }, async ({ step }) => {
      const loaded = await step.run('load', () => ({
        list: [1, undefined] as (number | undefined)[],
        pair: [new Date(), () => 1] as [Date, () => number],
      }));
      expectTypeOf(loaded).toEqualTypeOf<{ list: (number | null)[]; pair: [string, null] }>();
    });

    const bare = workflow({ name: 'bare' }, () => 1);
    expectTypeOf(bare.trigger).toBeCallableWith();
    expectTypeOf<Awaited<ReturnType<typeof bare.trigger>>>().toEqualTypeOf<WorkflowRun<number>>();
    expectTypeOf<WorkflowRun>().toExtend<StartedRun>();
  });
});

describe('trigger', () => {
  it('sends the input as given, with keys and times resolved', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'deployment-1');
    const crawl = workflow(
      {
        name: 'crawl',
        input: pageSchema,
        concurrency: { key: ({ page }) => `page-${String(page + 1)}` },
        client,
        environment: 'staging',
      },
      () => undefined
    );
    const run = await crawl.trigger({ page: '1' }, { idempotencyKey: 'one', delay: '10m' });
    expect([run.id, run.created]).toEqual(['run-1', true]);
    expect(api.start).toHaveBeenCalledWith(
      'crawl',
      {
        input: { page: '1' },
        concurrencyKey: 'page-2',
        idempotencyKey: 'one',
        delaySeconds: 600,
        deploymentId: 'deployment-1',
      },
      { applicationId: undefined, environment: 'staging' }
    );
  });

  it('checks and sends the input as it was at the time of the call, and as JSON keeps it', async () => {
    const seen: unknown[] = [];
    const slow: StandardSchema<{ at: Date; page: number }, { at: string; page: number }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (value) => {
          await Promise.resolve();
          seen.push(value);
          return { value: value as { at: string; page: number } };
        },
      },
    };
    const crawl = workflow(
      { name: 'crawl', input: slow, concurrency: { key: ({ at, page }) => `${at}/${String(page)}` }, client },
      () => undefined
    );
    const input = { at: new Date(0), page: 1 };
    const triggered = crawl.trigger(input);
    input.page = 2;
    await triggered;
    const sent = { at: '1970-01-01T00:00:00.000Z', page: 1 };
    expect(seen).toEqual([sent]);
    expect(api.start).toHaveBeenCalledWith('crawl', { input: sent, concurrencyKey: `${sent.at}/1` }, scope);
  });

  it('starts a run with the input it was given, whatever the schema and the key do to theirs', async () => {
    const schema: StandardSchema<{ ids: string[] }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value) => {
          (value as { ids: string[] }).ids.push('z');
          return { value: value as { ids: string[] } };
        },
      },
    };
    const merge = workflow(
      { name: 'merge', input: schema, concurrency: { key: ({ ids }) => ids.sort().join() }, client },
      () => undefined
    );
    await merge.trigger({ ids: ['b', 'a'] });
    expect(api.start).toHaveBeenCalledWith('merge', { input: { ids: ['b', 'a'] }, concurrencyKey: 'a,b,z' }, scope);
  });

  it('refuses input that does not match the schema before anything is sent', async () => {
    const crawl = workflow({ name: 'crawl', input: pageSchema, client }, () => undefined);
    await expect(crawl.trigger({ page: 'x' })).rejects.toThrow(
      'Invalid input for workflow "crawl": page: Expected a number'
    );
    expect(api.start).not.toHaveBeenCalled();
  });

  it('starts many runs, in order', async () => {
    api.startBatch.mockResolvedValue([
      { runId: 'a', created: true },
      { runId: 'b', created: false },
    ]);
    const crawl = workflow<{ n: number }>({ name: 'crawl', client }, () => undefined);
    const runs = await crawl.triggerBatch([{ input: { n: 1 } }, { input: { n: 2 }, idempotencyKey: 'two' }]);
    expect(runs.map(({ id, created }) => [id, created])).toEqual([
      ['a', true],
      ['b', false],
    ]);
    expect(api.startBatch).toHaveBeenCalledWith(
      'crawl',
      [{ input: { n: 1 } }, { input: { n: 2 }, idempotencyKey: 'two' }],
      scope
    );
  });
});

describe('a run', () => {
  const record = (run: Partial<WorkflowRunRecord>) => run as WorkflowRunRecord;
  const job = workflow({ name: 'job', client }, () => 'done');

  it('is asked until it is over', async () => {
    vi.useFakeTimers();
    api.getRun
      .mockResolvedValueOnce(record({ status: 'queued' }))
      .mockResolvedValueOnce(record({ status: 'waiting' }))
      .mockResolvedValue(record({ status: 'completed', output: 'done' }));
    const result = job.run('run-1').result();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toBe('done');
    expect(api.getRun).toHaveBeenCalledTimes(3);
  });

  it('throws what it failed with', async () => {
    api.getRun.mockResolvedValue(record({ status: 'failed', error: { name: 'TypeError', message: 'broken' } }));
    const failure = await job
      .run('run-1')
      .result()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkflowRunFailedError);
    expect(failure).toMatchObject({
      runId: 'run-1',
      status: 'failed',
      cause: { name: 'TypeError', message: 'broken' },
    });
  });

  it('is given up on after a while, or when the signal aborts', async () => {
    api.getRun.mockResolvedValue(record({ status: 'running' }));
    await expect(job.run('run-1').result({ timeout: 0.1 })).rejects.toThrow('still running');
    const signal = AbortSignal.abort(new Error('enough'));
    await expect(job.run('run-1').result({ signal })).rejects.toThrow('enough');
  });

  it('is given up on in time when the platform does not answer', async () => {
    api.getRun.mockReturnValue(new Promise(() => undefined));
    await expect(job.run('run-1').result({ timeout: 0.05 })).rejects.toThrow(
      'Run run-1 is not known to be over after 0.05. It goes on.'
    );
    const controller = new AbortController();
    const aborted = expect(job.run('run-1').result({ signal: controller.signal })).rejects.toThrow('enough');
    controller.abort(new Error('enough'));
    await aborted;
    expect(api.getRun).toHaveBeenCalledTimes(2);
    await expect(job.run('run-1').result({ signal: controller.signal })).rejects.toThrow('enough');
    expect(api.getRun).toHaveBeenCalledTimes(2);
  });

  it('is looked for once more shortly before the time is up', async () => {
    vi.useFakeTimers();
    const endsAt = Date.now() + 5_000;
    api.getRun.mockImplementation(async () =>
      record(Date.now() < endsAt ? { status: 'running' } : { status: 'completed', output: 'done' })
    );
    const result = job.run('run-1').result({ timeout: '6s' });
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(result).resolves.toBe('done');
  });

  it('is looked for more than once within a short time', async () => {
    vi.useFakeTimers();
    const endsAt = Date.now() + 100;
    api.getRun.mockImplementation(async () =>
      record(Date.now() < endsAt ? { status: 'running' } : { status: 'completed', output: 'done' })
    );
    const result = expect(job.run('run-1').result({ timeout: 0.3 })).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(300);
    await result;
  });

  it.each([
    [0.3, 200],
    [0.3, 270],
    [6, 5_900],
  ])('is waited for until the time is up, with a timeout of %d s and a run of %d ms', async (timeout, ms) => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    api.getRun.mockImplementation(async () =>
      record(Date.now() - startedAt < ms ? { status: 'running' } : { status: 'completed', output: 'done' })
    );
    const result = expect(job.run('run-1').result({ timeout })).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(timeout * 1_000);
    await result;
  });

  it('is still running when the time is up during the last look', async () => {
    vi.useFakeTimers();
    api.getRun.mockResolvedValueOnce(record({ status: 'running' })).mockReturnValue(new Promise(() => undefined));
    const result = expect(job.run('run-1').result({ timeout: 0.3 })).rejects.toThrow(
      'Run run-1 is still running after 0.3. It goes on.'
    );
    await vi.advanceTimersByTimeAsync(300);
    await result;
  });

  it('is given up on in time also when that is later than a timer can be set for', async () => {
    vi.useFakeTimers();
    api.getRun.mockReturnValue(new Promise(() => undefined));
    const over = vi.fn();
    const result = expect(job.run('run-1').result({ timeout: '30d' }).finally(over)).rejects.toThrow('after 30d');
    await vi.advanceTimersByTimeAsync(30 * 86_400_000 - 1);
    expect(over).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(over).toHaveBeenCalled();
    await result;
  });

  it('is given up on without a warning when the time was up before the last look', async () => {
    vi.useFakeTimers();
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    api.getRun.mockResolvedValueOnce(record({ status: 'running' })).mockReturnValue(new Promise(() => undefined));
    const result = expect(job.run('run-1').result({ timeout: 0.3 })).rejects.toThrow('still running after 0.3');
    await vi.advanceTimersByTimeAsync(100);
    // The process was busy until after the deadline.
    vi.setSystemTime(Date.now() + 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await result;
    expect(setTimer.mock.calls.filter(([, delay]) => (delay ?? 0) < 0)).toEqual([]);
  });

  it('cancels the request in flight when it is given up on', async () => {
    api.getRun.mockReturnValue(new Promise(() => undefined));
    const requestSignal = () => (api.getRun.mock.lastCall?.[1] as { signal: AbortSignal }).signal;

    await expect(job.run('run-1').result({ timeout: 0.05 })).rejects.toThrow('after 0.05');
    expect(requestSignal().aborted).toBe(true);

    const controller = new AbortController();
    const aborted = expect(job.run('run-1').result({ signal: controller.signal })).rejects.toThrow('enough');
    expect(requestSignal().aborted).toBe(false);
    controller.abort(new Error('enough'));
    await aborted;
    expect(requestSignal().aborted).toBe(true);
  });

  it('is given up on when the signal aborts while the request is made', async () => {
    const controller = new AbortController();
    api.getRun.mockImplementation(() => {
      controller.abort(new Error('enough'));
      return new Promise(() => undefined);
    });
    await expect(job.run('run-1').result({ signal: controller.signal })).rejects.toThrow('enough');
  });

  it('can be canceled, retried and sent events', async () => {
    const run = job.run('run-1');
    await run.cancel();
    await run.retry();
    await run.sendEvent('approved', { at: new Date(0) }, { id: 'event-1' });
    await run.sendEvent('bare');
    expect(api.cancelRun).toHaveBeenCalledWith('run-1', scope);
    expect(api.retryRun).toHaveBeenCalledWith('run-1', scope);
    expect(api.sendEvent.mock.calls).toEqual([
      ['run-1', { name: 'approved', payload: { at: '1970-01-01T00:00:00.000Z' }, id: 'event-1' }, scope],
      ['run-1', { name: 'bare' }, scope],
    ]);
  });
});

describe('without credentials', () => {
  beforeEach(() => {
    for (const name of ['CLIENT_ID', 'BEARER_TOKEN', 'DEPLOYMENT_ID']) vi.stubEnv(`GIGADRIVE_${name}`, '');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  it('runs workflows in this process, within their limits', async () => {
    let executing = 0;
    let most = 0;
    const job = workflow<{ n: number }, number>(
      { name: 'local-job', concurrency: { limit: 3, key: ({ n }) => String(n % 2), perKey: 1 } },
      async ({ input, step }) => {
        await step.run('work', async () => {
          most = Math.max(most, (executing += 1));
          await new Promise((resolve) => setTimeout(resolve, 10));
          executing -= 1;
        });
        const payload = await step.waitForEvent<number>('go');
        return input.n + (payload ?? 0);
      }
    );
    const runs = await job.triggerBatch([1, 2, 3, 4].map((n) => ({ input: { n } })));
    await Promise.all(runs.map((run) => run.sendEvent('go', 10)));
    await expect(Promise.all(runs.map((run) => run.result()))).resolves.toEqual([11, 12, 13, 14]);
    expect(most).toBe(2);
    await expect(job.listRuns({ status: 'completed', limit: 3 })).resolves.toMatchObject({ items: { length: 3 } });
  });

  it('names what was not found, like the API', async () => {
    const local = new LocalWorkflows();
    await expect(local.getRun('no-such-run')).rejects.toMatchObject({
      status: 404,
      code: 'run_not_found',
      entity: 'workflow_run',
    });
    await expect(local.get('no-such-workflow')).rejects.toMatchObject({
      status: 404,
      code: 'workflow_not_found',
      entity: 'workflow',
    });
  });

  it('takes input that is nested deeper than structuredClone allows', async () => {
    type Nested = { inner?: Nested };
    let input: Nested = {};
    for (let level = 0; level < 2_000; level += 1) input = { inner: input };
    const job = workflow<Nested, Nested>({ name: 'local-nested' }, ({ input }) => input);
    let output: Nested | undefined = await (await job.trigger(input)).result();
    let levels = 0;
    for (; output?.inner; output = output.inner) levels += 1;
    expect(levels).toBe(2_000);
  });

  it('cancels and retries runs, and knows idempotency keys', async () => {
    const attempt = vi.fn();
    const job = workflow({ name: 'local-retry', maxAttempts: 1 }, async ({ step }) => {
      await step.run('once', attempt);
      if (attempt.mock.calls.length > 0 && !(await step.waitForEvent('go', { timeout: '1h' }))) throw new Error('late');
      return 'done';
    });
    const run = await job.trigger(undefined, { idempotencyKey: 'k' });
    await expect(job.trigger(undefined, { idempotencyKey: 'k' })).resolves.toMatchObject({
      id: run.id,
      created: false,
    });
    await vi.waitFor(async () => expect((await run.get()).status).toBe('waiting'));
    await expect(run.cancel()).resolves.toMatchObject({ status: 'canceled', idempotencyKey: 'k' });
    await expect(run.result()).rejects.toThrow('was canceled');
    await expect(run.sendEvent('go')).rejects.toMatchObject({ status: 409, code: 'run_finished' });
    await run.retry();
    await run.sendEvent('go', true);
    await expect(run.result()).resolves.toBe('done');
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('does not cut the pause after an error short', async () => {
    const handler = vi.fn();
    const job = workflow({ name: 'local-pause', maxAttempts: 2, retryDelay: '1h' }, async ({ step }) => {
      handler();
      void step.waitForEvent('go');
      await step.run('work', () => 1);
      throw new Error('rate limited');
    });
    const run = await job.trigger();
    await vi.waitFor(async () => {
      expect(await run.get()).toMatchObject({ status: 'waiting', attempt: 2, steps: [{ id: 'go' }, {}] });
    });
    await run.sendEvent('go');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await run.get()).status).toBe('waiting');
    expect(handler).toHaveBeenCalledTimes(1);
    await run.cancel();
  });

  it('leaves an invoked run alone that was retried after the run that invoked it had gone on', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(new Error('boom'));
    const child = workflow({ name: 'local-child', maxAttempts: 1 }, async ({ step }) => {
      await step.run('work', { maxAttempts: 1 }, attempt);
      await step.waitForEvent('go');
      return 'done';
    });
    const parent = workflow({ name: 'local-parent' }, async ({ step }) => {
      await step.invoke('child', child).catch(() => undefined);
      await step.waitForEvent('go');
    });
    const run = await parent.trigger();
    await vi.waitFor(async () => {
      expect(await run.get()).toMatchObject({ status: 'waiting', steps: [{ status: 'failed' }, { id: 'go' }] });
    });
    const invoked = child.run((await run.get()).steps[0]?.childRunId ?? '');
    await invoked.retry();
    await run.cancel();
    await invoked.sendEvent('go');
    await expect(invoked.result()).resolves.toBe('done');
  });

  it('uses the platform in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await expect(workflow({ name: 'job' }, () => 1).trigger()).rejects.toThrow(/credentials/i);
  });
});
