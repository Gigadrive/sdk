import type { MessageId, Queue } from '@workflow/world';
import { afterEach, describe, expect, it, vi } from 'vitest';
import createWorldByDefault, { createWorld } from './index.js';
import { recordingQueue } from './test-support/world.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const DEPLOYMENT_ID = '00000000-0000-4000-8000-000000000002';

describe('createWorld', () => {
  it('needs no arguments and no environment, and connects to nothing', () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', undefined);
    const fetch = vi.spyOn(globalThis, 'fetch');
    expect(createWorldByDefault).toBe(createWorld);
    expect(createWorld()).toMatchObject({ queue: expect.any(Function) as unknown, streamFlushIntervalMs: 25 });
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });

  it('takes a queue whose methods are those of a class', async () => {
    class AppQueue implements Queue {
      readonly #sent: string[] = [];
      getDeploymentId = () => Promise.resolve('app');
      queue(queueName: string) {
        this.#sent.push(queueName);
        return Promise.resolve({ messageId: `msg_${String(this.#sent.length)}` as MessageId });
      }
      createQueueHandler() {
        return () => Promise.resolve(Response.json({ sent: this.#sent }));
      }
    }
    const world = createWorld({ queue: new AppQueue() });
    await world.queue('__wkf_workflow_a', { runId: 'wrun_1' });
    expect(await world.getDeploymentId()).toBe('app');
    expect(world.queueBatch).toBeUndefined();
    expect(await answer(world)).toEqual({ sent: ['__wkf_workflow_a'] });
  });

  it('creates runs of the newest spec version, unless the app opts out', () => {
    expect(createWorld().specVersion).toBe(11);
    vi.stubEnv('WORKFLOW_SPEC_VERSION', '8');
    expect(createWorld().specVersion).toBe(8);
  });

  it('keeps runs on their deployment only where there is one', () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', DEPLOYMENT_ID);
    expect(createWorld().capabilities).toMatchObject({ deploymentAffinity: true });
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'local');
    expect(createWorld().capabilities).not.toHaveProperty('deploymentAffinity');
  });

  it('keeps nothing in the module that a second copy of it would not see', async () => {
    vi.resetModules();
    const copy = (await import('./world.js')) as typeof import('./world.js');
    expect(copy.createWorld).not.toBe(createWorld);
    const inside = createWorld({ queue: { ...recordingQueue(), createQueueHandler: () => () => deadlineIn(copy) } });
    const deadlineIn = async (module: typeof copy) => {
      const deadline = await module.createWorld().getRuntimeDeadline!();
      return Response.json({ deadline: deadline?.getTime() });
    };
    const at = Date.now() + 60_000;
    expect(await answer(inside, { 'x-gigadrive-queue-deadline': String(at) })).toEqual({ deadline: at });
  });
});

const answer = async (
  world: ReturnType<typeof createWorld>,
  headers: Record<string, string> = {}
): Promise<unknown> => {
  const handler = world.createQueueHandler('__wkf_workflow_', () => Promise.resolve());
  const response = await handler(new Request('https://example.com', { method: 'POST', headers }));
  return response.json();
};

describe('getRuntimeDeadline', () => {
  const worldThatAnswers = () => {
    const world = createWorld({
      queue: {
        ...recordingQueue(),
        createQueueHandler: () => async () => Response.json({ deadline: await world.getRuntimeDeadline!() }),
      },
    });
    return world;
  };

  it('is the end of the lease or of the function, whichever is first', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    const lease = { 'x-gigadrive-queue-deadline': String(1_000_000 + 60_000) };
    vi.stubEnv('GIGADRIVE_TIMEOUT_MS', '300000');
    expect(await answer(worldThatAnswers(), lease)).toEqual({ deadline: new Date(1_060_000).toJSON() });
    vi.stubEnv('GIGADRIVE_TIMEOUT_MS', '30000');
    expect(await answer(worldThatAnswers(), lease)).toEqual({ deadline: new Date(1_030_000).toJSON() });
  });

  it('is unknown outside of a delivery and without limits', async () => {
    vi.stubEnv('GIGADRIVE_TIMEOUT_MS', undefined);
    expect(await createWorld().getRuntimeDeadline!()).toBeUndefined();
    expect(await answer(worldThatAnswers())).toEqual({});
  });
});
