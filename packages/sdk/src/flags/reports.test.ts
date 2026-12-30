import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlagsError } from './delivery';
import type * as FlagsModule from './index';
import type { FlagReceipt, FlagsOptions } from './index';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const START = Date.parse('2027-01-04T08:00:00Z');
const ANN = { units: { user: 'ann' } };

const snapshot = JSON.stringify({
  version: 1,
  scope: 'env-1',
  epoch: 3,
  revision: 1,
  segments: [],
  flags: [
    {
      key: 'layout',
      id: 'flag-1',
      state: 'on',
      type: 'string',
      unit: 'user',
      variations: [
        { id: 'control', value: 'old' },
        { id: 'new', value: 'new' },
      ],
      offVariation: 'control',
      defaultVariation: 'control',
      deny: ['denied'],
      allow: [{ id: 'team', units: ['allowed'], variation: 'new' }],
      testGrants: [{ id: 'grant', unitId: 'tester', variation: 'new', expiresAt: START + 60 * MINUTE }],
      rules: [{ id: 'rule', conditions: [{ op: 'unit_in', values: ['ruled'] }], variation: 'new' }],
      rollout: {
        id: 'rollout-1',
        allocationId: 'allocation-1',
        conditions: [],
        basisPoints: 9_000,
        split: [
          { variation: 'control', weight: 5_000 },
          { variation: 'new', weight: 5_000 },
        ],
      },
    },
  ],
});

interface Batch {
  readonly sentAt: number;
  readonly dropped: number;
  readonly events: ReadonlyArray<Record<string, unknown>>;
}

/** Stands in for the API: it takes reports about one experiment that measures orders. */
const createApi = () => {
  const digest = createHash('sha256').update(snapshot).digest('hex');
  const api = {
    reporting: { allocations: ['allocation-1'], metrics: ['order'] } as unknown,
    onPost: undefined as undefined | (() => Response | Promise<Response>),
    rules: 0,
    batches: new Array<Batch>(),
    withdrawals: new Array<unknown>(),
    tokens: new Array<string | null>(),
    fetch: vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/oauth2/token')) {
        return Response.json({ access_token: `token-${api.fetch.mock.calls.length}`, expires_in: 300 });
      }
      if (init?.method === 'POST') {
        const body: unknown = JSON.parse(String(init.body));
        api.tokens.push(new Headers(init.headers).get('authorization'));
        if (url.endsWith('/flags/withdrawals')) api.withdrawals.push(body);
        else api.batches.push(body as Batch);
        return (await api.onPost?.()) ?? Response.json({ accepted: 1 });
      }
      api.rules++;
      const etag = `"${digest}.${createHash('md5')
        .update(JSON.stringify(api.reporting) ?? '')
        .digest('hex')}"`;
      if (new Headers(init?.headers).get('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      const expiresAt = new Date(START + 90 * 24 * 60 * MINUTE).toISOString();
      const place = { organizationId: 'org-1', applicationId: 'app-1', environmentId: 'env-1', epoch: 3, revision: 1 };
      return Response.json(
        { version: 1, ...place, digest, expiresAt, snapshot, reporting: api.reporting },
        { headers: { etag } }
      );
    }),
    /** What arrived since the last time. */
    taken: () => api.batches.splice(0).flatMap(({ events }) => events),
  };
  return api;
};

let createFlags: typeof FlagsModule.createFlags;
let secrets = 0;
const withKey = (api: ReturnType<typeof createApi>, options: FlagsOptions = {}) => {
  const errors: string[] = [];
  const onError = (error: FlagsError) => void errors.push(error.code);
  const flags = createFlags({ key: `gdnet_flags_${++secrets}`, fetch: api.fetch, onError, ...options });
  return { flags, errors };
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const problem = (status: number, code?: string, headers: Record<string, string> = {}) =>
  Response.json({ error: 'No', code }, { status, headers });
const receipt = (id: string): FlagReceipt => ({
  flag: 'layout',
  unit: { kind: 'user', id },
  epoch: 3,
  allocation: 'allocation-1',
  variation: 'new',
});

beforeEach(async () => {
  vi.useFakeTimers({ now: START });
  // The clock of a process never starts anew, so each test is a process of its own.
  vi.resetModules();
  ({ createFlags } = await import('./index'));
  vi.spyOn(Math, 'random').mockReturnValue(1);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('receipts', () => {
  it('exist for whoever a percentage gave a variation, also for the control', async () => {
    const { flags } = withKey(createApi());
    const seen = new Set<string | undefined>();
    for (let index = 0; index < 60; index++) {
      const id = `user-${index}`;
      const { reason, variation, receipt: given } = await flags.decide('layout', 'old', { units: { user: id } });
      if (reason === 'default') expect(given).toBeNull();
      else expect(given).toEqual({ ...receipt(id), variation });
      seen.add(given?.variation);
    }
    expect([...seen].toSorted()).toEqual(['control', 'new', undefined]);
  });

  it.each([
    ['denied', { units: { user: 'denied' } }],
    ['allowed', { units: { user: 'allowed' } }],
    ['test_grant', { units: { user: 'tester' } }],
    ['rule', { units: { user: 'ruled' } }],
    ['missing_unit', { units: { organization: 'org' } }],
  ])('do not exist for %s', async (reason, context) => {
    const { flags } = withKey(createApi());
    expect(await flags.decide('layout', 'old', context)).toMatchObject({ reason, receipt: null });
  });

  it('do not exist for fallbacks and stale rules', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    expect(await flags.decide('layout', false, ANN)).toMatchObject({ reason: 'type_mismatch', receipt: null });
    expect(await flags.decide('missing', '', ANN)).toMatchObject({ receipt: null });
    const pinned = await flags.forRequest(ANN);
    expect((await pinned.decide('layout', 'old')).receipt).not.toBeNull();
    vi.setSystemTime(Date.now() + MINUTE);
    expect(await pinned.decide('layout', 'old')).toMatchObject({ freshness: 'stale', receipt: null });
    const { flags: offline } = withKey(api, { fetch: () => Promise.reject(new Error('offline')) });
    expect(await offline.decide('layout', 'old', ANN)).toMatchObject({ reason: 'unavailable', receipt: null });
  });
});

describe('reports', () => {
  it('have times in whole milliseconds, although the clock of the process counts in smaller steps', async () => {
    const steady = performance.now.bind(performance);
    let extra = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => steady() + (extra += 0.3));
    const api = createApi();
    const { flags } = withKey(api);
    const request = await flags.forRequest(ANN);
    request.exposed(await request.decide('layout', 'old'));
    request.converted('order', { id: 'order-1' });
    await flags.flush();
    const [{ sentAt, events }] = api.batches;
    expect(events).toHaveLength(2);
    for (const time of [sentAt, ...events.map(({ at }) => at)]) expect(time).toSatisfy(Number.isInteger);
  });

  it('go together after a moment, and an exposure goes once', async () => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    const request = await flags.forRequest(ANN);
    const decision = await request.decide('layout', 'old');
    for (let index = 0; index < 3; index++) request.exposed(decision);
    request.converted('order', { id: 'order-1' });
    flags.converted('order', { id: 'order-2', units: { user: 'bob', organization: 'acme' }, source: 'client' });
    await pass(1_999);
    expect(api.batches).toEqual([]);
    await pass(1);
    expect(api.batches).toEqual([
      {
        sentAt: expect.any(Number),
        dropped: 0,
        events: [
          { kind: 'exposure', source: 'server', at: expect.any(Number), ...decision.receipt },
          {
            kind: 'conversion',
            source: 'server',
            at: expect.any(Number),
            id: 'order-1',
            metric: 'order',
            units: { user: 'ann' },
          },
          {
            kind: 'conversion',
            source: 'client',
            at: expect.any(Number),
            id: 'order-2',
            metric: 'order',
            units: { user: 'bob', organization: 'acme' },
          },
        ],
      },
    ]);
    api.taken();
    request.exposed(decision);
    // What a browser says is another claim.
    request.exposed(decision, { source: 'client', at: new Date(START - MINUTE) });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ source: 'client', at: START - MINUTE }]);
    await pass(10 * MINUTE);
    request.exposed(decision);
    await flags.flush();
    expect(api.taken()).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('leave out what no experiment asks for, and ask again before they are sent', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    flags.converted('visit', { id: '1', ...ANN });
    flags.exposed({ receipt: { ...receipt('ann'), allocation: 'other' } });
    flags.exposed({ receipt: null });
    await flags.flush();
    expect(api.batches).toEqual([]);
    // Nobody decided anything here lately, and an experiment started meanwhile.
    api.reporting = { allocations: ['other'], metrics: ['visit'] };
    vi.setSystemTime(Date.now() + 15 * SECOND);
    flags.converted('visit', { id: '1', ...ANN });
    flags.converted('order', { id: '1', ...ANN });
    flags.exposed({ receipt: { ...receipt('ann'), allocation: 'other' } });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ metric: 'visit' }, { allocation: 'other' }]);
  });

  it.each([null, undefined, { allocations: 'allocation-1', metrics: [] }])(
    'are dropped when the credential cannot report (%s)',
    async (reporting) => {
      const api = createApi();
      api.reporting = reporting;
      const { flags, errors } = withKey(api);
      flags.converted('order', { id: '1', ...ANN });
      expect(await flags.decide('layout', 'old', ANN)).toMatchObject({ freshness: 'live' });
      flags.converted('order', { id: '2', ...ANN });
      await flags.flush();
      await pass(10 * MINUTE);
      expect([api.batches, errors, api.rules]).toEqual([[], [], 1]);
    }
  );

  it('never hold up a decision or throw while the API is down, and are sent once it is back', async () => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    const decision = await flags.decide('layout', 'old', ANN);
    api.onPost = () => problem(503);
    flags.exposed(decision);
    await pass(2 * SECOND);
    expect(api.batches.splice(0)).toHaveLength(1);
    expect(await flags.decide('layout', 'old', ANN)).toMatchObject({ freshness: 'live', error: null });
    // Two more events do not make it try sooner.
    flags.converted('order', { id: '1', ...ANN });
    await pass(3 * SECOND);
    expect(api.batches).toEqual([]);
    await pass(SECOND);
    expect(api.batches.splice(0)).toHaveLength(1);
    api.onPost = undefined;
    await pass(8 * SECOND);
    expect(api.taken()).toMatchObject([{ kind: 'exposure' }, { kind: 'conversion' }]);
    expect(errors).toEqual(['unavailable', 'unavailable']);
    await pass(10 * MINUTE);
    expect(api.batches).toEqual([]);
  });

  it('wait as long as the API asks for', async () => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    api.onPost = () => problem(429, undefined, { 'retry-after': '30' });
    flags.converted('order', { id: '1', ...ANN });
    await pass(2 * SECOND);
    expect(api.batches.splice(0)).toHaveLength(1);
    await pass(30 * SECOND);
    expect(api.batches).toHaveLength(0);
    await pass(4 * SECOND);
    expect(api.batches).toHaveLength(1);
    expect(errors).toEqual(['rate_limited', 'rate_limited']);
  });

  it('have a limit in number and in time, and say how many are lost', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    for (let index = 0; index < 1_005; index++) flags.converted('order', { id: String(index), ...ANN });
    await flags.flush();
    expect(api.batches.map(({ events, dropped }) => [events.length, dropped])).toEqual([
      [100, 5],
      ...Array.from({ length: 9 }, () => [100, 0]),
    ]);
    expect(new Set(api.taken().map(({ id }) => id)).size).toBe(1_000);
    api.onPost = () => Promise.reject(new Error('offline'));
    flags.converted('order', { id: 'old', ...ANN });
    await pass(20 * MINUTE);
    const attempts = api.batches.splice(0).length;
    expect(attempts).toBeLessThan(20);
    await pass(60 * MINUTE);
    expect(api.batches).toEqual([]);
    api.onPost = undefined;
    flags.converted('order', { id: 'new', ...ANN });
    await flags.flush();
    expect(api.batches).toMatchObject([{ dropped: 1, events: [{ id: 'new' }] }]);
  });

  it.each([
    [400, 'invalid_request', 'invalid_report'],
    [403, 'reports_not_granted', 'reports_not_granted'],
  ])('are not sent again after %s %s', async (status, code, error) => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    api.onPost = () => problem(status, code);
    flags.converted('order', { id: '1', ...ANN });
    await pass(10 * MINUTE);
    expect(api.batches).toHaveLength(1);
    expect(errors).toEqual([error]);
  });

  it('refuse what cannot be an ID', async () => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    flags.converted('order', { id: '', ...ANN });
    flags.converted('order', { id: 'x'.repeat(257), ...ANN });
    flags.converted('order', { id: '1' });
    flags.converted('order', { id: '1', units: { user: '' } });
    flags.converted('order', { id: '1', ...ANN, at: new Date(Number.NaN) });
    flags.exposed({ receipt: { ...receipt('ann'), variation: '' } });
    await flags.flush();
    expect(api.batches).toEqual([]);
    expect(errors).toEqual(Array.from({ length: 6 }, () => 'invalid_report'));
  });

  it('are handed to the platform, which is not kept awake for a retry', async () => {
    const api = createApi();
    const work: Array<Promise<unknown>> = [];
    const { flags } = withKey(api, { waitUntil: (promise) => void work.push(promise) });
    await flags.decide('layout', 'old', ANN);
    const before = work.length;
    api.onPost = () => problem(503);
    flags.converted('order', { id: '1', ...ANN });
    expect(work).toHaveLength(before + 1);
    let isOver = false;
    void work[before].then(() => (isOver = true));
    await pass(SECOND);
    expect(isOver).toBe(false);
    // The end of a flush ends the wait too.
    await flags.flush();
    await pass(0);
    expect(isOver).toBe(true);
    expect(work).toHaveLength(before + 1);
  });

  it('use the credential of a Function, with a new token when one is refused', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'deployment-1');
    vi.stubEnv('GIGADRIVE_CLIENT_ID', 'function-1');
    vi.stubEnv('GIGADRIVE_CLIENT_SECRET', 'secret-1');
    const api = createApi();
    vi.stubGlobal('fetch', api.fetch);
    const flags = createFlags({ onError: () => undefined });
    let refused = 0;
    api.onPost = () => (refused++ ? Response.json({}) : problem(401, 'expired_token'));
    flags.converted('order', { id: '1', ...ANN });
    await flags.flush();
    expect(api.batches).toHaveLength(2);
    expect(new Set(api.tokens).size).toBe(2);
  });

  it('are logged once without a handler', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const api = createApi();
    const { flags } = withKey(api, { onError: undefined });
    await flags.decide('layout', 'old', ANN);
    api.onPost = () => problem(503);
    flags.converted('order', { id: '1', ...ANN });
    await pass(MINUTE);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Decisions are not affected.'));
  });
});

describe('withdraw', () => {
  it('forgets what waits about somebody, and waits for the API', async () => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    const decision = await flags.decide('layout', 'old', ANN);
    flags.exposed(decision);
    flags.exposed({ receipt: receipt('bob') });
    flags.converted('order', { id: '1', units: { user: 'ann', organization: 'acme' } });
    await flags.withdraw(ANN.units);
    expect(api.withdrawals).toEqual([{ units: { user: 'ann' } }]);
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { id: 'bob' } }]);
    // They agreed again.
    flags.exposed(decision);
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { id: 'ann' } }]);
    expect(errors).toEqual([]);
  });

  it('rejects when nobody confirmed it', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    api.onPost = () => problem(503);
    await expect(flags.withdraw(ANN.units)).rejects.toMatchObject({ code: 'unavailable' });
    api.onPost = () => problem(403, 'reports_not_granted');
    await expect(flags.withdraw(ANN.units)).rejects.toMatchObject({ code: 'reports_not_granted' });
    await expect(flags.withdraw({})).rejects.toMatchObject({ code: 'invalid_report' });
    await expect(createFlags({ key: '' }).withdraw(ANN.units)).rejects.toMatchObject({ code: 'not_configured' });
    api.onPost = () => new Promise(() => undefined);
    const waiting = expect(flags.withdraw(ANN.units)).rejects.toMatchObject({ code: 'timeout' });
    await pass(5 * SECOND);
    await waiting;
  });
});
