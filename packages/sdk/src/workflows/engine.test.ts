import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../errors';
import type { WorkflowCheckpoint, WorkflowStepRecord, WorkflowStepReport, WorkflowTurn } from '../resources/workflows';
import { definitionOf } from './definition';
import { executeTurn, type TurnOptions } from './engine';
import { RetryLaterError, workflow } from './index';
import type { WorkflowContext } from './types';

type Saved = Pick<WorkflowCheckpoint, 'steps' | 'outcome'>;

const stepRecord = (step: Partial<WorkflowStepRecord> & { id: string }): WorkflowStepRecord => ({
  type: 'run',
  status: 'completed',
  attempt: 1,
  error: null,
  event: null,
  childRunId: null,
  wakeAt: null,
  startedAt: null,
  finishedAt: null,
  ...step,
});

const turnOf = (steps: WorkflowStepRecord[] = [], attempt = 1): WorkflowTurn => ({
  status: 'execute',
  epoch: 1,
  run: {
    id: 'run-1',
    workflow: 'test',
    status: 'running',
    trigger: 'api',
    schedule: null,
    attempt,
    error: null,
    idempotencyKey: null,
    concurrencyKey: null,
    deploymentId: null,
    parentRunId: null,
    wakeAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
  },
  steps,
});

/** Executes one turn and records what it saves. */
const execute = async (
  handler: (context: WorkflowContext) => unknown,
  {
    steps,
    attempt,
    send = () => Promise.resolve(),
    ...options
  }: Partial<TurnOptions> & { steps?: WorkflowStepRecord[]; attempt?: number } = {}
) => {
  const saved: Saved[] = [];
  const result = await executeTurn({
    definition: definitionOf(workflow({ name: 'test' }, handler)),
    turn: turnOf(steps, attempt),
    api: { start: vi.fn(), startBatch: vi.fn() },
    deadline: null,
    send: async (checkpoint) => {
      await send(checkpoint);
      saved.push(checkpoint);
    },
    ...options,
  });
  const reports = saved.flatMap((checkpoint) => checkpoint.steps ?? []);
  return { result, saved, reports, outcome: saved.at(-1)?.outcome };
};

const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();
const turnLost = () => new ApiError('The turn is lost', 409, 'turn_lost');

afterEach(() => {
  vi.useRealTimers();
});

describe('replay', () => {
  it('hands finished steps out in the order they finished', async () => {
    const order: string[] = [];
    const { outcome } = await execute(
      async ({ step }) => {
        await Promise.all(
          ['a', 'b', 'c'].map(async (name) => {
            await step.run(name, () => 'not called again');
            order.push(name);
            order.push(`${name}: ${await step.run('next', () => name)}`);
          })
        );
      },
      {
        steps: [
          stepRecord({ id: 'c' }),
          stepRecord({ id: 'next', output: 'c' }),
          stepRecord({ id: 'a' }),
          stepRecord({ id: 'b' }),
        ],
      }
    );
    expect(outcome?.type).toBe('complete');
    expect(order).toEqual(['c', 'c: c', 'a', 'b', 'a: a', 'b: b']);
  });

  it('goes on when the code no longer reaches a step that finished', async () => {
    const { outcome } = await execute(
      async ({ step }) => [await step.run('b', () => 0), await step.run('c', () => 3)],
      {
        steps: [stepRecord({ id: 'removed' }), stepRecord({ id: 'b', output: 2 })],
      }
    );
    expect(outcome).toEqual({ type: 'complete', output: [2, 3] });
  });

  it('refuses a step that became another kind of step', async () => {
    const { outcome } = await execute(({ step }) => step.sleep('a', '1h'), { steps: [stepRecord({ id: 'a' })] });
    expect(outcome).toMatchObject({ type: 'fail', error: { name: 'ConfigurationError' } });
  });

  it('never gives two steps the same id', async () => {
    const names = ['a', 'a', 'a#2', 'a', 'b#2', 'b', 'b'];
    const { outcome, reports } = await execute(async ({ step }) => {
      const results: number[] = [];
      for (const [index, name] of names.entries()) results.push(await step.run(name, () => index));
      return results;
    });
    const done = reports.filter(({ status }) => status === 'completed').map(({ id }) => id);
    expect(done).toEqual(['a', 'a#2', 'a#2#2', 'a#3', 'b#2', 'b', 'b#3']);
    expect(outcome).toEqual({ type: 'complete', output: [0, 1, 2, 3, 4, 5, 6] });
  });

  it('counts a step that was running when the Function died as an attempt', async () => {
    const attempts: number[] = [];
    await execute(({ step }) => step.run('a', ({ attempt }) => void attempts.push(attempt)), {
      steps: [stepRecord({ id: 'a', status: 'running', attempt: 1 })],
    });
    expect(attempts).toEqual([2]);
  });

  it('does not run a step with one attempt again after the Function died', async () => {
    const fn = vi.fn();
    const { outcome, reports } = await execute(({ step }) => step.run('charge', { maxAttempts: 1 }, fn), {
      steps: [stepRecord({ id: 'charge', status: 'running', attempt: 1 })],
    });
    expect(fn).not.toHaveBeenCalled();
    expect(reports).toMatchObject([{ id: 'charge', status: 'failed', error: { name: 'StepLostError' } }]);
    expect(outcome).toMatchObject({ type: 'fail', error: { name: 'StepLostError' } });
  });
});

describe('saving', () => {
  it('puts a step with one attempt on record before it runs', async () => {
    const seen: (WorkflowStepReport | undefined)[] = [];
    const sent: Saved[] = [];
    await execute(
      ({ step }) => step.run('charge', { maxAttempts: 1 }, () => void seen.push(...sent.flatMap((s) => s.steps ?? []))),
      { send: async (checkpoint) => void sent.push(checkpoint) }
    );
    expect(seen).toMatchObject([{ id: 'charge', status: 'running', attempt: 1 }]);
  });

  it('does not run a step whose run ended while it was put on record', async () => {
    const charge = vi.fn();
    const { outcome } = await execute(
      async ({ step }) => {
        void step.run('charge', { maxAttempts: 1 }, charge);
        await later(10);
        return 'done';
      },
      { send: () => later(50) }
    );
    await later(100);
    expect(outcome).toEqual({ type: 'complete', output: 'done' });
    expect(charge).not.toHaveBeenCalled();
  });

  it('saves a step before the workflow sees its result', async () => {
    let isSaved = false;
    const seen: boolean[] = [];
    await execute(
      async ({ step }) => {
        await step.run('a', () => 1);
        seen.push(isSaved);
      },
      {
        send: async ({ steps }) => {
          await later(30);
          isSaved ||= steps?.some(({ status }) => status === 'completed') ?? false;
        },
      }
    );
    expect(seen).toEqual([true]);
  });

  it('saves steps that finish while a request is on its way together', async () => {
    const { saved } = await execute(
      ({ step }) => Promise.all(Array.from({ length: 50 }, (_, n) => step.run(`n${String(n)}`, () => later(n % 5)))),
      { send: () => later(30) }
    );
    expect(saved.length).toBeLessThan(6);
  });

  it('keeps every request below the size the platform takes', async () => {
    const bytesOf = (checkpoint: Saved) => new TextEncoder().encode(JSON.stringify(checkpoint)).byteLength;
    // Three bytes per character: 900 kB each.
    const large = '€'.repeat(300_000);
    const target = workflow<{ text: string }>({ name: 'target' }, () => undefined);
    const { saved, reports } = await execute(async ({ step }) => {
      await Promise.all(Array.from({ length: 10 }, (_, n) => step.run(`result ${String(n)}`, () => large)));
      await Promise.all(
        Array.from({ length: 10 }, (_, n) => step.invoke(`input ${String(n)}`, target, { text: large }))
      );
    });
    expect(reports.filter(({ output, invoke }) => output ?? invoke)).toHaveLength(20);
    expect(Math.max(...saved.map(bytesOf))).toBeLessThan(6 * 1024 * 1024);
  });

  it('repeats a request that fails, and goes on', async () => {
    const send = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValue(undefined);
    const { outcome } = await execute(({ step }) => step.run('a', () => 1), { send });
    expect(outcome).toEqual({ type: 'complete', output: 1 });
  });

  it('rejects when nothing can be saved, so that the message comes back', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockRejectedValue(new ApiError('Bad gateway', 502));
    const turn = execute(({ step }) => step.run('a', () => 1), { send });
    const check = expect(turn).rejects.toThrow('Bad gateway');
    await vi.advanceTimersByTimeAsync(60_000);
    await check;
    expect(send).toHaveBeenCalledTimes(7);
  });

  it('stops quietly when another delivery has the turn', async () => {
    const signals: AbortSignal[] = [];
    const after = vi.fn();
    const { result, saved } = await execute(
      async ({ step }) => {
        void step.run('long', ({ signal }) => {
          signals.push(signal);
          return new Promise(() => undefined);
        });
        await step.run('short', () => 1);
        after();
      },
      { send: () => Promise.reject(turnLost()) }
    );
    expect(result).toBe('lost');
    expect(saved).toEqual([]);
    expect(after).not.toHaveBeenCalled();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('gives a sign of life while a step runs, and notices a cancellation by it', async () => {
    vi.useFakeTimers();
    let isCanceled = false;
    const sent: number[] = [];
    const turn = execute(({ step }) => step.run('long', () => new Promise(() => undefined)), {
      send: () => {
        sent.push(Date.now());
        return isCanceled ? Promise.reject(turnLost()) : Promise.resolve();
      },
    });
    const startedAt = Date.now();
    await vi.advanceTimersByTimeAsync(61_500);
    // The step is reported after a second, and every pause after that is 15 seconds.
    expect(sent.map((at) => at - startedAt)).toEqual([1_000, 16_000, 31_000, 46_000, 61_000]);
    isCanceled = true;
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(turn).resolves.toMatchObject({ result: 'lost' });
  });

  it('fails only the step whose report is refused', async () => {
    const send = ({ steps = [] }: Saved) =>
      steps.some(({ invoke }) => invoke)
        ? Promise.reject(new ApiError('No workflow named "test"', 404, 'workflow_not_found'))
        : Promise.resolve();
    const target = workflow({ name: 'missing' }, () => 1);
    const { outcome } = await execute(
      async ({ step }) => {
        const [fine, refused] = await Promise.allSettled([step.run('fine', () => 1), step.invoke('call', target)]);
        return [fine.status, refused.status];
      },
      { send }
    );
    expect(outcome).toEqual({ type: 'complete', output: ['fulfilled', 'rejected'] });
  });
});

describe('what a report says about a step', () => {
  const failing = (times: number) => {
    let calls = 0;
    return () => {
      calls += 1;
      if (calls <= times) throw new Error(`try ${String(calls)}`);
      return 'done';
    };
  };

  it('lists every try that failed with its own times, also those a later report replaced', async () => {
    // The first request is on its way while the step fails twice, so one report has to tell both.
    const { reports } = await execute(
      async ({ step }) => {
        void step.run('first', () => 1);
        await later(5);
        await step.run('flaky', { retryDelay: 0.03 }, failing(2));
      },
      { send: () => later(200) }
    );
    const flaky = reports.filter(({ id }) => id === 'flaky');
    const attempts = flaky.flatMap((report) => report.attempts ?? []);
    expect(attempts).toMatchObject([
      { number: 1, error: { name: 'Error', message: 'try 1' } },
      { number: 2, error: { name: 'Error', message: 'try 2' } },
    ]);
    const [first, second] = attempts.map(({ startedAt, finishedAt }) => [startedAt, finishedAt].map(Date.parse));
    expect(first?.[1]).toBeGreaterThanOrEqual(first?.[0] ?? NaN);
    expect(second?.[0]).toBeGreaterThan(first?.[1] ?? NaN);
    expect(Date.parse(flaky.at(-1)?.startedAt ?? '')).toBeGreaterThan(second?.[1] ?? NaN);
  });

  it('starts every try after the one before, also when all of them fall into one millisecond', async () => {
    let calls = 0;
    const { reports } = await execute(
      ({ step }) =>
        step.run('flaky', () => {
          calls += 1;
          if (calls < 4) throw new RetryLaterError(0);
        }),
      { now: () => 1_000 }
    );
    const attempts = reports.flatMap((report) => report.attempts ?? []);
    const last = reports.at(-1);
    expect(last?.status).toBe('completed');
    const tries = [...attempts, last].map((entry) => [entry?.startedAt, entry?.finishedAt]);
    expect(tries.map((times) => times.map((time) => Date.parse(time ?? '')))).toEqual([
      [1_000, 1_000],
      [1_001, 1_001],
      [1_002, 1_002],
      [1_003, 1_003],
    ]);
  });

  it('lists a failed try once when it was saved, without its stack', async () => {
    const { reports } = await execute(({ step }) => step.run('flaky', { maxAttempts: 1 }, failing(1)));
    const attempts = reports.flatMap((report) => report.attempts ?? []);
    expect(attempts).toEqual([
      expect.objectContaining({ number: 1, error: { name: 'Error', message: 'try 1' } }) as unknown,
    ]);
  });

  it('names the file and line that call a new step, whatever its kind', async () => {
    const target = workflow({ name: 'target' }, () => undefined);
    const { reports } = await execute(
      ({ step }) =>
        Promise.all([
          step.run('a', () => 1),
          step.run('a', { maxAttempts: 1 }, () => 2),
          step.sleep('nap', '1h'),
          step.waitForEvent('go'),
          step.invoke('call', target),
          step.run('known', () => 3),
        ]),
      { steps: [stepRecord({ id: 'known', status: 'running' })] }
    );
    const sources = new Map(reports.map(({ id, source }) => [id, source]));
    const place = /^packages\/sdk\/src\/workflows\/engine\.test\.ts:\d+$/;
    for (const id of ['a', 'a#2', 'nap', 'go', 'call']) expect(sources.get(id)).toMatch(place);
    expect(new Set(['a', 'a#2', 'nap', 'go', 'call'].map((id) => sources.get(id))).size).toBe(5);
    // The platform has the one of the turn that reached it first.
    expect(sources.get('known')).toBeUndefined();
  });
});

describe('ending a turn', () => {
  it('suspends when every branch waits, naming the steps', async () => {
    const { outcome, reports } = await execute(({ step }) =>
      Promise.all([step.sleep('nap', '1h'), step.waitForEvent('go', { timeout: '2h' })])
    );
    expect(outcome).toEqual({ type: 'suspend', pending: ['nap', 'go'] });
    expect(reports).toMatchObject([
      { id: 'nap', type: 'sleep', status: 'waiting' },
      { id: 'go', type: 'event', status: 'waiting', event: 'go' },
    ]);
  });

  it('does not suspend while a step runs', async () => {
    const { outcome } = await execute(({ step }) =>
      Promise.race([step.sleep('nap', '1h'), step.run('a', () => later(80))])
    );
    expect(outcome?.type).toBe('complete');
  });

  it('does not suspend while a step is being saved', async () => {
    const { outcome } = await execute(
      async ({ step }) => {
        void step.sleep('nap', '1h');
        await step.run('a', () => 1);
        return step.run('b', () => 2);
      },
      { send: () => later(80) }
    );
    expect(outcome).toEqual({ type: 'complete', output: 2 });
  });

  it('sits a short wait out', async () => {
    const { outcome, saved } = await execute(async ({ step }) => {
      await step.sleep('blink', 0.2);
      return 'awake';
    });
    expect(outcome).toEqual({ type: 'complete', output: 'awake' });
    expect(saved.filter((checkpoint) => checkpoint.outcome)).toHaveLength(1);
  });

  it('says when a short wait began when its end replaces the report of its start', async () => {
    const { reports } = await execute(
      async ({ step }) => {
        void step.run('first', () => 1);
        await later(5);
        await step.sleep('blink', 0.05);
      },
      { send: () => later(150) }
    );
    const blink = reports.filter(({ id }) => id === 'blink');
    expect(blink).toMatchObject([{ status: 'completed' }]);
    expect(Date.parse(blink[0]?.startedAt ?? '')).toBeLessThan(Date.parse(blink[0]?.finishedAt ?? ''));
  });

  it('parks a step until its retry is due', async () => {
    const wakeAt = inOneHour();
    const { outcome, reports } = await execute(({ step }) => step.run('a', () => 1), {
      steps: [stepRecord({ id: 'a', status: 'retrying', wakeAt })],
    });
    expect(outcome).toEqual({ type: 'suspend', pending: ['a'] });
    expect(reports).toEqual([]);
  });

  it('goes on in a new turn before the request is cut off', async () => {
    const ran: number[] = [];
    const deadline = Date.now() + 1_000;
    const { outcome } = await execute(
      async ({ step }) => {
        for (let n = 1; ; n += 1) {
          await step.run('work', async () => {
            await later(150);
            ran.push(n);
          });
        }
      },
      { deadline }
    );
    expect(outcome).toEqual({ type: 'continue' });
    expect(Date.now()).toBeLessThan(deadline);
    expect(ran.length).toBeGreaterThanOrEqual(3);
  });

  it('fails a step that would be cut off, and says what to change', async () => {
    const { reports } = await execute(
      ({ step }) => step.run('huge', { maxAttempts: 1 }, () => new Promise(() => undefined)),
      {
        deadline: Date.now() + 300,
      }
    );
    expect(reports.at(-1)).toMatchObject({ status: 'failed', error: { name: 'StepTimeoutError' } });
    expect(reports.at(-1)?.error?.message).toContain('max duration');
  });

  it('tries the workflow again after a growing pause, and fails it on its last attempt', async () => {
    const broken = () => Promise.reject(new Error('outside'));
    const [first, second, last] = await Promise.all([1, 2, 3].map((attempt) => execute(broken, { attempt })));
    const delay = (outcome: Saved['outcome']) => (outcome?.type === 'retry' ? outcome.delaySeconds : NaN);
    expect(delay(first?.outcome)).toBeGreaterThanOrEqual(4);
    expect(delay(first?.outcome)).toBeLessThanOrEqual(6);
    expect(delay(second?.outcome)).toBeGreaterThanOrEqual(8);
    expect(last?.outcome).toMatchObject({ type: 'fail', error: { message: 'outside' } });
  });
});
