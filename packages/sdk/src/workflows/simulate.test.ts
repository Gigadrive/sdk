import { describe, expect, it, vi } from 'vitest';

import { NonRetryableError, RetryLaterError, simulateWorkflow, StepFailedError, workflow } from './index';

/** The errors of another entry point of the package, which contains classes of its own. */
const errorsOfAnotherEntryPoint = async () => {
  vi.resetModules();
  const other = await import('../queues/errors');
  expect(other.NonRetryableError).not.toBe(NonRetryableError);
  return other;
};

const failTimes = (times: number, result = 'ok') => {
  const fn = vi.fn(() => {
    if (fn.mock.calls.length <= times) throw new Error(`failure ${String(fn.mock.calls.length)}`);
    return result;
  });
  return fn;
};

describe('steps', () => {
  it('runs every step once, although the workflow function runs again after each wait', async () => {
    const turns = vi.fn();
    const first = vi.fn(() => ({ at: new Date(0), dropped: undefined }));
    const second = vi.fn(() => 2);
    const run = await simulateWorkflow(
      workflow({ name: 'once' }, async ({ step }) => {
        turns();
        const one = await step.run('first', first);
        await step.sleep('pause', '3h');
        const two = await step.run('second', second);
        return { one, two };
      })
    );

    expect(run).toMatchObject({ status: 'completed', output: { one: { at: '1970-01-01T00:00:00.000Z' }, two: 2 } });
    expect(run.steps.map(({ id, status }) => [id, status])).toEqual([
      ['first', 'completed'],
      ['pause', 'completed'],
      ['second', 'completed'],
    ]);
    expect([turns, first, second].map((fn) => fn.mock.calls.length)).toEqual([2, 1, 1]);
  });

  it('returns the same from a step on its first run as on a replay', async () => {
    const seen: unknown[] = [];
    await simulateWorkflow(
      workflow({ name: 'json' }, async ({ step }) => {
        seen.push(await step.run('value', () => ({ at: new Date(0), map: new Map([[1, 2]]) })));
        seen.push(await step.run('nothing', () => undefined));
        await step.sleep('pause', 1);
      })
    );
    const [value, nothing, ...replayed] = seen;
    expect(value).toEqual({ at: '1970-01-01T00:00:00.000Z', map: {} });
    expect(replayed).toEqual([value, nothing]);
  });

  it('tries a failing step again, and waits longer each time', async () => {
    const fn = failTimes(2);
    const run = await simulateWorkflow(
      workflow({ name: 'step-retry' }, ({ step }) =>
        step.run('flaky', { maxAttempts: 3, retryDelay: { min: '1h', max: '2h' } }, ({ attempt }) => [fn(), attempt])
      )
    );
    expect(run).toMatchObject({ status: 'completed', output: ['ok', 3], steps: [{ id: 'flaky', attempt: 3 }] });
  });

  it('throws StepFailedError once the attempts are used up, which the workflow may catch', async () => {
    const run = await simulateWorkflow(
      workflow({ name: 'step-fails' }, async ({ step }) => {
        try {
          return await step.run('broken', { maxAttempts: 2 }, () => {
            throw new TypeError('no such page');
          });
        } catch (error) {
          if (!(error instanceof StepFailedError)) throw error;
          return [error.stepId, error.cause.name, error.message];
        }
      })
    );
    expect(run.output).toEqual(['broken', 'TypeError', 'Step "broken" failed: no such page']);
    expect(run.steps).toMatchObject([{ status: 'failed', attempt: 2, error: { name: 'TypeError' } }]);
  });

  it('fails the run at once with an uncaught failed step', async () => {
    const handler = vi.fn();
    const run = await simulateWorkflow(
      workflow({ name: 'run-fails', maxAttempts: 5 }, async ({ step }) => {
        handler();
        await step.run('broken', { maxAttempts: 1 }, () => Promise.reject(new Error('nope')));
      })
    );
    expect(run).toMatchObject({ status: 'failed', error: { name: 'Error', message: 'Step "broken" failed: nope' } });
    expect(run.output).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('gives up at once on a NonRetryableError', async () => {
    const fn = vi.fn(() => {
      throw new NonRetryableError('gone');
    });
    const run = await simulateWorkflow(workflow({ name: 'final' }, ({ step }) => step.run('x', fn)));
    expect(run.status).toBe('failed');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('knows the errors of another entry point, also below a class of the app', async () => {
    const other = await errorsOfAnotherEntryPoint();
    class CardDeclined extends other.NonRetryableError {
      override name = 'CardDeclined';
    }
    class RateLimited extends other.RetryLaterError {
      override name = 'RateLimited';
    }
    const attempts: number[] = [];
    const run = await simulateWorkflow(
      workflow({ name: 'other-errors' }, ({ step }) =>
        step.run('charge', ({ attempt }) => {
          attempts.push(attempt);
          throw attempts.length === 1 ? new RateLimited('1m') : new CardDeclined('declined');
        })
      )
    );
    expect(run.steps).toMatchObject([{ status: 'failed', error: { name: 'CardDeclined', message: 'declined' } }]);
    expect(attempts).toEqual([1, 1]);
  });

  it('spends no attempt on a RetryLaterError', async () => {
    const attempts: number[] = [];
    const run = await simulateWorkflow(
      workflow({ name: 'later' }, ({ step }) =>
        step.run('x', { maxAttempts: 1 }, ({ attempt }) => {
          attempts.push(attempt);
          if (attempts.length < 4) throw new RetryLaterError('1h');
          return 'done';
        })
      )
    );
    expect(run.output).toBe('done');
    expect(attempts).toEqual([1, 1, 1, 1]);
  });

  it('fails an attempt that exceeds its timeout, and aborts its signal', async () => {
    const aborted = vi.fn();
    const run = await simulateWorkflow(
      workflow({ name: 'slow' }, ({ step }) =>
        step.run('x', { maxAttempts: 1, timeout: 0.05 }, ({ signal }) => {
          signal.addEventListener('abort', aborted);
          return new Promise(() => undefined);
        })
      )
    );
    expect(run.error).toMatchObject({ name: 'StepTimeoutError' });
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  it('numbers steps that share a name', async () => {
    const run = await simulateWorkflow(
      workflow({ name: 'loop' }, async ({ step }) => {
        const results: number[] = [];
        for (const page of [1, 2, 3]) {
          results.push(await step.run('page', () => page * 10));
          await step.sleep('pause', '1m');
        }
        return results;
      })
    );
    expect(run.output).toEqual([10, 20, 30]);
    expect(run.steps.map(({ id }) => id)).toEqual(['page', 'pause', 'page#2', 'pause#2', 'page#3', 'pause#3']);
  });

  it('gives every attempt of a step the same idempotency key', async () => {
    const keys = new Set<string>();
    await simulateWorkflow(
      workflow({ name: 'keys' }, ({ step }) =>
        Promise.all(
          ['a', 'b'].map((name) =>
            step.run(name, ({ idempotencyKey, attempt }) => {
              keys.add(idempotencyKey);
              if (attempt < 3) throw new Error('again');
            })
          )
        )
      )
    );
    expect(keys.size).toBe(2);
  });

  it('refuses a step inside a step', async () => {
    const run = await simulateWorkflow(
      workflow({ name: 'nested' }, ({ step }) => step.run('outer', () => step.run('inner', () => 1)))
    );
    expect(run.error?.message).toContain('Step "inner" was started inside step "outer"');
  });

  it('refuses a result that JSON cannot carry', async () => {
    const run = await simulateWorkflow(
      workflow({ name: 'bigint' }, ({ step }) => step.run('x', () => ({ id: 1n }) as unknown))
    );
    expect(run).toMatchObject({ status: 'failed', steps: [{ attempt: 1 }], error: { name: 'WorkflowPayloadError' } });
  });
});

describe('parallel steps', () => {
  it('runs them at the same time', async () => {
    let running = 0;
    let most = 0;
    const run = await simulateWorkflow(
      workflow({ name: 'parallel' }, ({ step }) =>
        Promise.all(
          [1, 2, 3].map((n) =>
            step.run(`n${String(n)}`, async () => {
              most = Math.max(most, (running += 1));
              await new Promise((resolve) => setTimeout(resolve, 20));
              running -= 1;
              return n;
            })
          )
        )
      )
    );
    expect(run.output).toEqual([1, 2, 3]);
    expect(most).toBe(3);
  });

  it('takes the same winner of a race on every replay', async () => {
    const winners: unknown[] = [];
    const run = await simulateWorkflow(
      workflow({ name: 'race' }, async ({ step }) => {
        // `slow` comes first in the code and second in time.
        const slow = step.run('slow', () => new Promise((resolve) => setTimeout(resolve, 60, 'slow')));
        const fast = step.run('fast', () => new Promise((resolve) => setTimeout(resolve, 10, 'fast')));
        winners.push(await Promise.race([slow, fast]));
        await Promise.all([slow, fast]);
        await step.sleep('pause', '1h');
        await step.sleep('pause again', '1h');
      })
    );
    expect(run.status).toBe('completed');
    expect(winners).toEqual(['fast', 'fast', 'fast']);
  });

  it('gives steps of the same name in parallel branches the same number on every replay', async () => {
    const calls: string[] = [];
    const run = await simulateWorkflow(
      workflow({ name: 'branches' }, ({ step }) =>
        Promise.all(
          [40, 5].map(async (ms) => {
            await step.run(`wait ${String(ms)}`, () => new Promise((resolve) => setTimeout(resolve, ms)));
            const saved = await step.run('save', () => {
              calls.push(`save ${String(ms)}`);
              return ms;
            });
            await step.sleep('pause', '1h');
            return saved;
          })
        )
      )
    );
    expect(run.output).toEqual([40, 5]);
    expect(calls).toEqual(['save 5', 'save 40']);
  });
});

describe('waiting', () => {
  it('sleeps until a time', async () => {
    const until = new Date(Date.now() + 86_400_000);
    const run = await simulateWorkflow(
      workflow({ name: 'until' }, async ({ step }) => {
        await step.sleepUntil('tomorrow', until);
      })
    );
    expect(Date.parse(run.steps[0]?.finishedAt ?? '')).toBeGreaterThanOrEqual(until.getTime());
  });

  it('returns the payload of an event, and undefined after the timeout', async () => {
    const approval = workflow({ name: 'approval' }, async ({ step }) => {
      const first = await step.waitForEvent<{ by: string }>('approved', { timeout: '3d' });
      const second = await step.waitForEvent('second approval', { event: 'approved' });
      return { first, timedOut: second === undefined };
    });
    const run = await simulateWorkflow(approval, undefined, {
      events: [{ name: 'other' }, { name: 'approved', payload: { by: 'jane' } }],
    });
    expect(run.output).toEqual({ first: { by: 'jane' }, timedOut: true });
  });

  it('tells an event without a payload from a timeout', async () => {
    const run = await simulateWorkflow(
      workflow({ name: 'bare-event' }, async ({ step }) => ({ got: await step.waitForEvent('go') })),
      undefined,
      { events: [{ name: 'go' }] }
    );
    expect(run.output).toEqual({ got: null });
  });
});

describe('other workflows', () => {
  const child = workflow<{ n: number }, number>({ name: 'child', maxAttempts: 1 }, async ({ input, step }) => {
    if (input.n < 0) throw new RangeError('negative');
    await step.sleep('pause', '1h');
    return input.n * 2;
  });

  it('gives an event its payload as the platform would', async () => {
    const waits = workflow({ name: 'waits' }, ({ step }) => step.waitForEvent('go', { timeout: '1h' }));
    const run = await simulateWorkflow(waits, undefined, { events: [{ name: 'go', payload: { at: new Date(0) } }] });
    expect(run.output).toEqual({ at: '1970-01-01T00:00:00.000Z' });
    await expect(simulateWorkflow(waits, undefined, { events: [{ name: 'go', payload: 1n }] })).rejects.toThrow(
      'The payload of event "go" is not JSON'
    );
  });

  it('waits for the output of an invoked one', async () => {
    const run = await simulateWorkflow(
      workflow({ name: 'parent' }, async ({ step }) => {
        const outputs = await Promise.all([1, 2].map((n) => step.invoke(`double ${String(n)}`, child, { n })));
        return outputs.reduce((sum, output) => sum + output, 0);
      })
    );
    expect(run.output).toBe(6);
    expect(run.runs).toMatchObject([
      { workflow: 'child', status: 'completed', trigger: 'workflow', input: { n: 1 }, output: 2 },
      { workflow: 'child', status: 'completed', trigger: 'workflow', input: { n: 2 }, output: 4 },
    ]);
  });

  it('fails the step when the invoked one fails', async () => {
    const run = await simulateWorkflow(
      workflow({ name: 'parent-of-failure' }, ({ step }) => step.invoke('double', child, { n: -1 }))
    );
    expect(run).toMatchObject({
      status: 'failed',
      error: { name: 'RangeError', message: 'Step "double" failed: negative' },
    });
  });

  it('records triggered runs without executing them, once per step', async () => {
    const attempts = vi.fn();
    const run = await simulateWorkflow(
      workflow({ name: 'fan-out' }, async ({ step }) => {
        const one = await step.trigger('one', child, { n: 1 });
        const many = await step.triggerBatch('many', child, [{ input: { n: 2 } }, { input: { n: 3 }, delay: '1h' }]);
        await step.sleep('pause', 1);
        attempts();
        return [one, ...many].map(({ created }) => created);
      })
    );
    expect(run.output).toEqual([true, true, true]);
    expect(run.runs.map(({ input, status }) => [input, status])).toEqual([
      [{ n: 1 }, 'queued'],
      [{ n: 2 }, 'queued'],
      [{ n: 3 }, 'queued'],
    ]);
  });
});

describe('the workflow itself', () => {
  it('is the one given, also when another of its name is simulated at the same time', async () => {
    const outputs = await Promise.all(
      ['first', 'second'].map(async (answer) => {
        const { output } = await simulateWorkflow(workflow({ name: 'twin' }, () => answer));
        return output;
      })
    );
    expect(outputs).toEqual(['first', 'second']);
  });

  it('is tried again when it fails outside a step, and keeps finished steps', async () => {
    const work = vi.fn(() => 1);
    const run = await simulateWorkflow(
      workflow({ name: 'flaky', maxAttempts: 3, retryDelay: '1h' }, async ({ step, run: { attempt } }) => {
        await step.run('work', work);
        if (attempt < 3) throw new Error('outside');
        return attempt;
      })
    );
    expect(run).toMatchObject({ status: 'completed', output: 3, error: null });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('fails when its attempts are used up', async () => {
    const handler = vi.fn(() => {
      throw new Error('always');
    });
    const run = await simulateWorkflow(workflow({ name: 'hopeless', maxAttempts: 2 }, handler));
    expect(run).toMatchObject({ status: 'failed', error: { message: 'always' } });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('fails when its output is no JSON', async () => {
    const run = await simulateWorkflow(workflow({ name: 'bad-output' }, () => ({ id: 1n }) as unknown));
    expect(run).toMatchObject({ status: 'failed', error: { name: 'WorkflowPayloadError' } });
  });

  it('does not wait for a step nobody awaits', async () => {
    const run = await simulateWorkflow(
      workflow({ name: 'floating' }, async ({ step }) => {
        void step.run('broken', { maxAttempts: 1 }, () => Promise.reject(new Error('unheard')));
        await step.run('fine', () => 1);
        return 'done';
      })
    );
    expect(run).toMatchObject({ status: 'completed', output: 'done' });
  });
});
