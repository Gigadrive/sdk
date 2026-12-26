import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { startApp, type App } from '../test-support/app.js';
import { startPlatform, type Platform } from '../test-support/platform.js';

let platform: Platform;
let app: App;

beforeAll(async () => {
  platform = await startPlatform();
  app = await startApp(platform.world, platform.env);
});
afterAll(async () => {
  await app.kill();
  await platform.close();
});

it('goes on in another process after the one that started the run died', { timeout: 30_000 }, async () => {
  const { runId } = await app.invoke('workflows/inline-execution.ts', 'sleepWorkflow', []);
  await vi.waitFor(
    async () => {
      const types = (await app.getEvents(runId)).map(({ eventType }) => eventType);
      expect(types).toContain('wait_created');
    },
    { timeout: 10_000 }
  );
  await app.kill();
  // The timer is due while nobody is there to take it.
  await vi.waitFor(() => expect(platform.queue.deliveries.some(({ status }) => status === 0)).toBe(true), {
    timeout: 10_000,
  });

  app = await startApp(platform.world, platform.env, app.port);
  expect(await app.outputOf(runId)).toBe(3);
  expect(platform.queue.deadLetters).toEqual([]);
});
