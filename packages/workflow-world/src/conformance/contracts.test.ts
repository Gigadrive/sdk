import type { World } from '@workflow/world';
import { atomicStartHookConformance } from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import { streamsConformance } from '@workflow/world/test-support/streams-conformance.js';
import { afterAll, vi } from 'vitest';
import { newRunId, startDatabase } from '../test-support/world.js';

const database = await startDatabase();
const first: World = database.world();
const second: World = database.world();

afterAll(() => database.close());

streamsConformance({
  name: '@gigadrive/workflow-world',
  streams: () => first.streams,
  secondStreams: () => second.streams,
});

inBandFenceConformance({
  name: '@gigadrive/workflow-world',
  events: () => first.events,
  secondEvents: () => second.events,
  capabilities: () => first.capabilities,
  newRunId,
  atRunCreation: 1,
});

atomicStartHookConformance({
  name: '@gigadrive/workflow-world',
  storage: () => first,
  secondEvents: () => second.events,
  capabilities: () => first.capabilities,
  newRunId,
  advanceClock: (ms) => {
    const target = Date.now() + ms;
    vi.useRealTimers();
    if (ms === 0) return;
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(target);
  },
  retentionReadsAdvanceClock: true,
});
