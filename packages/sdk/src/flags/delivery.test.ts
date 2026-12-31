import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { requestRules } from './delivery';
import { FLAG_LIMITS } from './wire';

// With real timers, because a check with pauses never needs one while the clock stands still.
const flags = Array.from({ length: 3_000 }, (_, n) => ({
  key: `flag-${n}`,
  id: `id-${n}`,
  state: 'on',
  type: 'boolean',
  unit: 'user',
  variations: [
    { id: 'on', value: true },
    { id: 'off', value: false },
  ],
  offVariation: 'off',
  defaultVariation: 'off',
  deny: [],
  allow: [],
  testGrants: [],
  rules: [],
  rollout: null,
}));
const large = JSON.stringify({ version: 1, scope: 'env-1', epoch: 1, revision: 1, segments: [], flags });

const ask = (snapshot: string, signal = new AbortController().signal) => {
  const digest = createHash('sha256').update(snapshot).digest('hex');
  const body = { version: 1, organizationId: 'org-1', environmentId: 'env-1', epoch: 1, revision: 1, digest, snapshot };
  return requestRules({
    fetch: async () => Response.json({ ...body, expiresAt: null }),
    baseUrl: 'https://api.example',
    token: 'token',
    version: 2,
    etag: null,
    signal,
  });
};

describe('requestRules', () => {
  it('lets others work while it checks thousands of flags', async () => {
    let turns = 0;
    const timer = setInterval(() => turns++);
    const answer = await ask(large);
    clearInterval(timer);
    expect(answer).toMatchObject({ kind: 'rules', rules: { revision: 1 } });
    expect(turns).toBeGreaterThan(1);
  }, 30_000);

  it('ends the check when the request is given up meanwhile', async () => {
    const controller = new AbortController();
    const reason = new Error('Given up');
    const parse = JSON.parse;
    // The check follows once the rules are parsed.
    vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (text === large) controller.abort(reason);
      return parse(text, reviver);
    });
    await expect(ask(large, controller.signal)).rejects.toBe(reason);
    vi.restoreAllMocks();
  }, 30_000);

  it('does not hash rules above the limit', async () => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    expect(await ask(' '.repeat(FLAG_LIMITS.snapshotBytes + 1))).toMatchObject({
      kind: 'failed',
      error: { code: 'invalid_response' },
    });
    expect(digest).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  }, 30_000);
});
