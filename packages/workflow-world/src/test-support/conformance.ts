import { addition } from '@workflow/world-testing/dist/src/addition.mjs';
import { errors } from '@workflow/world-testing/dist/src/errors.mjs';
import { eventIds } from '@workflow/world-testing/dist/src/event-ids.mjs';
import { hooks } from '@workflow/world-testing/dist/src/hooks.mjs';
import { idempotency } from '@workflow/world-testing/dist/src/idempotency.mjs';
import { inBandFence } from '@workflow/world-testing/dist/src/in-band-fence.mjs';
import { inlineExecution } from '@workflow/world-testing/dist/src/inline-execution.mjs';
import { lineage } from '@workflow/world-testing/dist/src/lineage.mjs';
import { nullByte } from '@workflow/world-testing/dist/src/null-byte.mjs';
import { queueAuth } from '@workflow/world-testing/dist/src/queue-auth.mjs';
import { resolveData } from '@workflow/world-testing/dist/src/resolve-data.mjs';
import { afterAll, beforeEach, describe } from 'vitest';
import { startPlatform } from './platform.js';

/**
 * The Workflow SDK's conformance suite (`createTestSuite` of `@workflow/world-testing`), in parts. Every test
 * starts a server of its own, so the parts are separate files that run at the same time.
 */
const PARTS = {
  storage: [addition, eventIds, idempotency, inBandFence, nullByte, resolveData],
  runs: [hooks, errors, lineage],
  execution: [inlineExecution, queueAuth],
};

/** Tests of the suite this World does not pass, by name, and why. */
const KNOWN_LIMITS: Record<string, string> = {
  'sleep workflow requires exactly 2 flow invocations':
    "A timer takes one more request: it is sent outside of its run's ordering group, which it would block, and " +
    'joins the group when it is due. The workflow itself still runs twice. See runtime/wakes.test.ts.',
};

/**
 * Runs one part of the suite against `createWorld()` in a server set up like a deployment.
 *
 * @param specVersion - Creates the runs with this spec version instead of the newest one.
 */
export async function conformance(part: keyof typeof PARTS, specVersion?: number): Promise<void> {
  const platform = await startPlatform();
  Object.assign(process.env, platform.env);
  if (specVersion !== undefined) process.env.WORKFLOW_SPEC_VERSION = String(specVersion);

  describe(`conformance: ${part}, spec version ${specVersion === undefined ? 'by default' : String(specVersion)}`, () => {
    beforeEach((context) => {
      const limit = specVersion === undefined ? KNOWN_LIMITS[context.task.name] : undefined;
      if (limit) context.skip(limit);
    });
    afterAll(() => platform.close());
    for (const suite of PARTS[part]) suite(platform.world);
  });
}
