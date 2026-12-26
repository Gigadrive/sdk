import { randomBytes } from 'node:crypto';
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

it(
  'fails a run whose result does not fit in the database, instead of trying forever',
  { timeout: 40_000 },
  async () => {
    const token = 'large-result';
    const { runId } = await app.invoke('workflows/hooks.ts', 'collectWithHook', [token, 'x']);
    // Random, because the runtime compresses what it stores.
    const data = randomBytes(500_000).toString('base64');
    await vi.waitFor(() => app.resumeHook(token, { data }), { interval: 100, timeout: 10_000 });
    for (const index of [1, 2, 3, 4]) {
      await app.resumeHook(token, { data: randomBytes(500_000).toString('base64'), done: index === 4 });
    }

    const run = await vi.waitFor(
      async () => {
        const current = await app.getRun(runId);
        expect(current.status).toBe('failed');
        return current;
      },
      { interval: 200, timeout: 30_000 }
    );
    expect(run.status).toBe('failed');
  }
);
