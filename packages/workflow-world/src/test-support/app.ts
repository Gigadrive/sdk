import { createFetcher } from '@workflow/world-testing/dist/src/util.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import type { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { expect, vi } from 'vitest';

/** An app with the conformance suite's workflows, in a process of its own. */
export interface App extends ReturnType<typeof createFetcher> {
  port: number;
  /** Waits until the run has completed, and returns what the workflow returned. */
  outputOf(runId: string): Promise<unknown>;
  /** Ends the process at once, whatever it is doing. */
  kill(): Promise<void>;
}

/**
 * Starts the server of `@workflow/world-testing`. Its own `startServer` ties the process to a test, so it cannot be
 * killed and started again on the same port, which is what a restart looks like to the queue.
 */
export async function startApp(world: string, env: Record<string, string>, port = 0): Promise<App> {
  const server = createRequire(import.meta.url).resolve('@workflow/world-testing/dist/src/server.mjs');
  const { hydrateWorkflowReturnValue } = (await import(
    pathToFileURL(createRequire(server).resolve('@workflow/core/serialization')).href
  )) as { hydrateWorkflowReturnValue: (output: unknown, runId: string, key: undefined) => Promise<unknown> };
  const child = spawn(process.execPath, [server], {
    stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    env: { ...process.env, ...env, WORKFLOW_TARGET_WORLD: world, CONTROL_FD: '3', PORT: String(port) },
  });
  const exited = once(child, 'exit');
  const [line] = (await Promise.race([
    once(child.stdio[3] as Readable, 'data'),
    exited.then(() => {
      throw new Error('The app ended before it was listening');
    }),
  ])) as [Buffer];
  const control = JSON.parse(line.toString()) as { state: 'listening'; info: { port: number } };
  const fetcher = createFetcher(control);
  return {
    ...fetcher,
    port: control.info.port,
    async outputOf(runId) {
      const run = await vi.waitFor(
        async () => {
          const current = await fetcher.getRun(runId);
          expect(current.status).toBe('completed');
          return current;
        },
        { interval: 50, timeout: 20_000 }
      );
      return hydrateWorkflowReturnValue(run.output, runId, undefined);
    },
    async kill() {
      child.kill('SIGKILL');
      await exited;
    },
  };
}
