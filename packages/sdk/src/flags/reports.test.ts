import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlagsError, ReportAnswer } from './delivery';
import type * as FlagsModule from './index';
import type { FlagContext, FlagReceipt, FlagsOptions } from './index';
import type { HeldRules } from './source';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const START = Date.parse('2027-01-04T08:00:00Z');
const ANN = { units: { user: 'ann' } };

const rules = {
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
    {
      key: 'for-pro',
      id: 'flag-2',
      state: 'on',
      type: 'string',
      unit: 'user',
      variations: [
        { id: 'control', value: 'old' },
        { id: 'new', value: 'new' },
      ],
      offVariation: 'control',
      defaultVariation: 'control',
      deny: [],
      allow: [],
      testGrants: [],
      rules: [{ id: 'pro', conditions: [{ op: 'equals', attribute: 'plan', value: 'pro' }], variation: 'new' }],
      rollout: null,
    },
  ],
};

interface Batch {
  readonly sentAt: number;
  readonly dropped: number;
  readonly events: ReadonlyArray<Record<string, unknown>>;
}

/** Stands in for the API: it takes reports about one experiment that measures orders. */
const createApi = (snapshot = JSON.stringify(rules)) => {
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
        const done = url.endsWith('/flags/withdrawals')
          ? new Response(null, { status: 204 })
          : Response.json({ accepted: 1 });
        return (await api.onPost?.()) ?? done;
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
        { version: JSON.parse(snapshot).version, ...place, digest, expiresAt, snapshot, reporting: api.reporting },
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
  environment: 'env-1',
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
    const { environment: _environment, ...reported } = receipt('ann');
    const variation = decision.variation;
    expect(api.batches).toEqual([
      {
        sentAt: expect.any(Number),
        dropped: 0,
        events: [
          { kind: 'exposure', source: 'server', at: expect.any(Number), ...reported, variation },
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

  it.each([null, { allocations: 'allocation-1', metrics: [] }])(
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

  it('count every event as lost that gets too old while the others are looked at', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    api.onPost = () => problem(503);
    for (let index = 0; index < 50; index++) flags.converted('order', { id: String(index), ...ANN });
    vi.setSystemTime(Date.now() + 10 * MINUTE - 30);
    await flags.decide('layout', 'old', ANN);
    api.onPost = undefined;
    api.batches.splice(0);
    const { now } = Date;
    let looks = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + ++looks);
    await flags.flush();
    vi.mocked(Date.now).mockRestore();
    flags.converted('order', { id: 'last', ...ANN });
    await flags.flush();
    const arrived = api.batches.flatMap(({ events }) => events).length;
    const dropped = api.batches.reduce((sum, batch) => sum + batch.dropped, 0);
    expect(arrived).toBeGreaterThan(1);
    expect(dropped).toBeGreaterThan(0);
    expect(arrived + dropped).toBe(51);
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

  it.each([
    ['a time before 1970', {}, { at: new Date(-1) }],
    ['a time that is none', {}, { at: 'yesterday' }],
    ['another source', {}, { source: 'browser' }],
    ['another kind of unit', { unit: { kind: 'team', id: 'red' } }, {}],
    ['no unit', { unit: null }, {}],
    ['an epoch below 1', { epoch: 0 }, {}],
    ['a key that no flag has', { flag: 'My flag' }, {}],
  ])('leave out an event with %s, and send the others', async (_, damage, options) => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    // It can come from code without types, or from a stored receipt.
    flags.exposed({ receipt: { ...receipt('ann'), ...(damage as object) } }, options as object);
    flags.converted('order', { id: '1', ...ANN });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ id: '1' }]);
    expect(errors).toEqual(['invalid_report']);
  });

  it('are not kept back by one with a variation that nobody drew', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    flags.exposed({ receipt: { ...receipt('ann'), variation: 'damaged' } });
    flags.exposed({ receipt: receipt('ann') });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ variation: 'damaged' }, { variation: receipt('ann').variation }]);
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
    api.onPost = () => (refused++ ? Response.json({ accepted: 1 }) : problem(401, 'expired_token'));
    flags.converted('order', { id: '1', ...ANN });
    await flags.flush();
    expect(api.batches).toHaveLength(2);
    expect(new Set(api.tokens).size).toBe(2);
  });

  it('try again later when a new token is refused too', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'deployment-1');
    vi.stubEnv('GIGADRIVE_CLIENT_ID', 'function-2');
    vi.stubEnv('GIGADRIVE_CLIENT_SECRET', 'secret-1');
    const api = createApi();
    vi.stubGlobal('fetch', api.fetch);
    const flags = createFlags({ onError: () => undefined });
    api.onPost = () => problem(401, 'invalid_token');
    flags.converted('order', { id: '1', ...ANN });
    await flags.flush();
    expect(api.batches.splice(0)).toHaveLength(2);
    api.onPost = undefined;
    await pass(5 * SECOND);
    expect(api.taken()).toMatchObject([{ id: '1' }]);
  });

  it('wait as long as the API asks for, also when another event comes during the request', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    let answer: (response: Response) => void = () => undefined;
    api.onPost = () => new Promise((resolve) => (answer = resolve));
    flags.converted('order', { id: '1', ...ANN });
    await pass(2 * SECOND);
    flags.converted('order', { id: '2', ...ANN });
    answer(problem(429, undefined, { 'retry-after': '30' }));
    api.onPost = undefined;
    await pass(0);
    expect(api.batches.splice(0)).toHaveLength(1);
    flags.converted('order', { id: '3', ...ANN });
    await flags.flush();
    await pass(29 * SECOND);
    expect(api.batches).toEqual([]);
    await pass(6 * SECOND);
    expect(api.taken()).toMatchObject([{ id: '1' }, { id: '2' }, { id: '3' }]);
  });

  it('keep a platform awake for a retry that is close when another event comes', async () => {
    const api = createApi();
    const work: Array<Promise<unknown>> = [];
    const { flags } = withKey(api, { waitUntil: (promise) => void work.push(promise) });
    await flags.decide('layout', 'old', ANN);
    work.length = 0;
    api.onPost = () => problem(503);
    flags.converted('order', { id: '1', ...ANN });
    await pass(2 * SECOND);
    expect(work.splice(0)).toHaveLength(1);
    api.onPost = undefined;
    flags.converted('order', { id: '2', ...ANN });
    flags.converted('order', { id: '3', ...ANN });
    expect(work).toHaveLength(1);
    api.taken();
    await pass(4 * SECOND);
    await work[0];
    expect(api.taken()).toHaveLength(3);
    // This one is too far away.
    api.onPost = () => problem(429, undefined, { 'retry-after': '60' });
    flags.converted('order', { id: '4', ...ANN });
    await pass(2 * SECOND);
    work.length = 0;
    flags.converted('order', { id: '5', ...ANN });
    expect(work).toEqual([]);
  });

  it('go at once when a request is full', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    for (let index = 0; index < 250; index++) flags.converted('order', { id: String(index), ...ANN });
    await pass(1);
    expect(api.batches.map(({ events }) => events.length)).toEqual([100, 100, 50]);
  });

  it('wait for newer rules before they leave out what the last ones did not ask for', async () => {
    const api = createApi();
    const { flags } = withKey(api, { waitUntil: () => undefined });
    await flags.decide('layout', 'old', ANN);
    api.reporting = { allocations: [], metrics: ['visit'] };
    await pass(16 * SECOND);
    const respond = api.fetch.getMockImplementation();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    api.fetch.mockImplementation(async (...input) => {
      await gate;
      return respond!(...input);
    });
    // This one starts the refresh and does not wait for it.
    expect(await flags.decide('layout', 'old', ANN)).toMatchObject({ reason: 'rollout' });
    flags.converted('visit', { id: '1', ...ANN });
    flags.converted('order', { id: '1', ...ANN });
    const flushed = flags.flush();
    await pass(SECOND);
    release();
    await flushed;
    expect(api.taken()).toMatchObject([{ metric: 'visit' }]);
  });

  it('go to the environment that decided, also when the credential changes during a request', async () => {
    const [first, second] = [createApi(), createApi()];
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      const isFirst = new Headers(init?.headers).get('authorization')?.endsWith('first');
      return (isFirst ? first : second).fetch(input, init);
    });
    vi.stubEnv('GIGADRIVE_FLAG_KEY', 'gdnet_flags_first');
    const flags = createFlags({ onError: () => undefined });
    const request = await flags.forRequest(ANN);
    vi.stubEnv('GIGADRIVE_FLAG_KEY', 'gdnet_flags_second');
    request.exposed(await request.decide('layout', 'old'));
    request.converted('order', { id: '1' });
    flags.converted('order', { id: '2', ...ANN });
    await flags.flush();
    expect(first.taken()).toMatchObject([{ kind: 'exposure' }, { id: '1' }]);
    expect(second.taken()).toMatchObject([{ id: '2' }]);
    // A withdrawal is about everything that waits, whatever it waits for.
    request.converted('order', { id: '3' });
    await flags.withdraw({ user: 'ann' });
    await flags.flush();
    expect(first.taken()).toEqual([]);
  });

  it('fit what a request started with, also when its attributes change', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    const context = { units: { user: 'ann' }, attributes: { plan: 'free' } };
    const request = await flags.forRequest(context);
    context.attributes.plan = 'pro';
    expect(await request.decide('for-pro', 'old')).toMatchObject({ value: 'old', reason: 'default' });
  });

  it('are about whoever the request started with', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    const context = { units: { user: 'ann' } };
    const request = await flags.forRequest(context);
    context.units.user = 'ben';
    request.exposed(await request.decide('layout', 'old'));
    request.converted('order', { id: '1' });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { id: 'ann' } }, { units: { user: 'ann' } }]);
  });

  it('do not throw when the key cannot be found any more', async () => {
    let isGone = false;
    const errors: string[] = [];
    const flags = createFlags({
      get key(): string {
        if (isGone) throw new Error('The vault is closed');
        return 'gdnet_flags_vault';
      },
      fetch: createApi().fetch,
      onError: ({ code }) => errors.push(code),
    });
    isGone = true;
    flags.converted('order', { id: '1', ...ANN });
    flags.exposed({ receipt: receipt('ann') });
    expect(await flags.decide('layout', 'old', ANN)).toMatchObject({ value: 'old', error: 'not_configured' });
    expect(errors).toEqual(['not_configured']);
  });

  it('go on when the error handler cannot be found any more', async () => {
    const api = createApi();
    api.onPost = () => problem(503);
    let isGone = false;
    const flags = createFlags({
      key: 'gdnet_flags_handler',
      fetch: api.fetch,
      get onError(): () => void {
        if (isGone) throw new Error('Outside a request');
        return () => undefined;
      },
    });
    flags.exposed({ receipt: receipt('ann') });
    isGone = true;
    await flags.flush();
    expect(api.taken()).toHaveLength(1);
    api.onPost = undefined;
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { id: 'ann' } }]);
  });

  it('go to the environment that decided, also when each question about the key has another answer', async () => {
    const [first, second] = [createApi(), createApi()];
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      const isFirst = new Headers(init?.headers).get('authorization')?.endsWith('first');
      return (isFirst ? first : second).fetch(input, init);
    });
    const keys = ['gdnet_flags_first', 'gdnet_flags_second'];
    const options = {
      get key() {
        return keys.shift() ?? 'gdnet_flags_second';
      },
    };
    const flags = createFlags(options);
    keys.splice(0, 2, 'gdnet_flags_first', 'gdnet_flags_second');
    const request = await flags.forRequest(ANN);
    request.converted('order', { id: '1' });
    await flags.flush();
    expect([first, second].map(({ rules }) => rules > 0)).toEqual([true, false]);
    expect(first.taken()).toMatchObject([{ id: '1' }]);
  });

  it('go to the environment that decided, also when the credential changes before somebody sees it', async () => {
    const [first, second] = [createApi(), createApi()];
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      const isFirst = new Headers(init?.headers).get('authorization')?.endsWith('first');
      return (isFirst ? first : second).fetch(input, init);
    });
    vi.stubEnv('GIGADRIVE_FLAG_KEY', 'gdnet_flags_first');
    const flags = createFlags();
    const decision = await flags.decide('layout', 'old', ANN);
    vi.stubEnv('GIGADRIVE_FLAG_KEY', 'gdnet_flags_second');
    flags.exposed(decision);
    // Nobody knows any more who decided one that was stored.
    flags.exposed({ receipt: receipt('bob') });
    await flags.flush();
    expect(first.taken()).toMatchObject([{ unit: { id: 'ann' } }]);
    expect(second.taken()).toMatchObject([{ unit: { id: 'bob' } }]);
  });

  it('do not go to another environment than the one that decided', async () => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    flags.exposed({ receipt: { ...receipt('ann'), environment: 'env-2' } });
    flags.exposed({ receipt: receipt('bob') });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { id: 'bob' } }]);
    // It does not stand in the way of the same person here.
    flags.exposed({ receipt: { ...receipt('ann'), environment: 'env-2' } });
    flags.exposed({ receipt: receipt('ann') });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { id: 'ann' } }]);
    expect(errors).toEqual([]);
  });

  it('do not go to another environment either when they come while others are sent', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    for (let turns = 0; turns < 40; turns++) {
      flags.exposed({ receipt: receipt(`here-${turns}`) });
      const flushed = flags.flush();
      for (let turn = 0; turn < turns; turn++) await Promise.resolve();
      flags.exposed({ receipt: { ...receipt(`elsewhere-${turns}`), environment: 'env-2' } });
      await flushed;
      await flags.flush();
      expect(api.taken()).toMatchObject([{ unit: { id: `here-${turns}` } }]);
    }
  });

  it('leave out whoever withdraws while a new token is requested', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'deployment-1');
    vi.stubEnv('GIGADRIVE_CLIENT_ID', 'function-3');
    vi.stubEnv('GIGADRIVE_CLIENT_SECRET', 'secret-1');
    const api = createApi();
    vi.stubGlobal('fetch', api.fetch);
    const flags = createFlags({ onError: () => undefined });
    const withdrawing: Promise<void>[] = [];
    api.onPost = () => {
      api.onPost = undefined;
      withdrawing.push(flags.withdraw(ANN.units));
      return problem(401, 'expired_token');
    };
    for (const id of ['ann', 'bob']) flags.converted('order', { id: `order-${id}`, units: { user: id } });
    await flags.flush();
    await Promise.all(withdrawing);
    expect(api.batches.map(({ events }) => events.map(({ id }) => id))).toEqual([
      ['order-ann', 'order-bob'],
      ['order-bob'],
    ]);
  });

  it('say how many are lost with the next request when everybody in this one withdraws', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'deployment-1');
    vi.stubEnv('GIGADRIVE_CLIENT_ID', 'function-3');
    vi.stubEnv('GIGADRIVE_CLIENT_SECRET', 'secret-1');
    const api = createApi();
    vi.stubGlobal('fetch', api.fetch);
    const flags = createFlags({ onError: () => undefined });
    for (let index = 0; index < 1_005; index++) flags.converted('order', { id: String(index), ...ANN });
    const withdrawing: Promise<void>[] = [];
    api.onPost = () => {
      api.onPost = undefined;
      withdrawing.push(flags.withdraw(ANN.units));
      return problem(401, 'expired_token');
    };
    await flags.flush();
    await Promise.all(withdrawing);
    flags.converted('order', { id: 'order-bob', units: { user: 'bob' } });
    await flags.flush();
    expect(api.batches.map(({ events, dropped }) => [events.length, dropped])).toEqual([
      [100, 5],
      [1, 5],
    ]);
  });

  it('are not sent again by a flush when the request under way fails', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    api.onPost = () => problem(503);
    for (let index = 0; index < 100; index++) flags.converted('order', { id: String(index), ...ANN });
    await flags.flush();
    expect(api.batches).toHaveLength(1);
  });

  it('count for each flag, also when two have a percentage with the same ID', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    for (const flag of ['layout', 'checkout']) flags.exposed({ receipt: { ...receipt('ann'), flag } });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ flag: 'layout' }, { flag: 'checkout' }]);
  });

  it('do not need what a flag does not use', async () => {
    const { flags } = withKey(createApi());
    const units = {
      user: 'ann',
      get organization(): string {
        throw new Error('Nobody is signed in');
      },
    };
    const request = await flags.forRequest({ units });
    for (const decision of [await flags.decide('layout', 'old', { units }), await request.decide('layout', 'old')]) {
      expect(decision).toMatchObject({ reason: 'rollout', receipt: { unit: { id: 'ann' } } });
    }
  });

  it('do not count what a context inherits', async () => {
    const { flags, errors } = withKey(createApi());
    const inherited = [Object.create(ANN) as typeof ANN, { units: Object.create(ANN.units) as { user: string } }];
    for (const context of inherited) {
      const request = await flags.forRequest(context);
      expect(await request.decide('layout', 'old')).toMatchObject({ reason: 'missing_unit', receipt: null });
      request.converted('order', { id: '1' });
    }
    await pass(1);
    expect(errors).toEqual(['invalid_report', 'invalid_report']);
  });

  it('are only about the units that an object has itself', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    const units = Object.assign(Object.create({ organization: 'acme' }) as { organization?: string }, ANN.units);
    flags.converted('order', { id: '1', units });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ units: ANN.units }]);
    await flags.withdraw(units);
    expect(api.withdrawals).toEqual([{ units: ANN.units }]);
  });

  it('are about whoever was decided for, also when each question about the ID has another answer', async () => {
    const { flags } = withKey(createApi());
    const units = { user: '' };
    const contexts = [{ units }, Object.defineProperty({ units: {} }, 'units', { enumerable: false, value: units })];
    const ask = [
      (context: FlagContext) => flags.decide('layout', 'old', context),
      async (context: FlagContext) => (await flags.forRequest(context)).decide('layout', 'old'),
    ];
    for (const context of contexts) {
      for (const decide of ask) {
        const answers = ['ann', 'denied', 'denied'];
        Object.defineProperty(units, 'user', { configurable: true, enumerable: false, get: () => answers.shift() });
        const decision = await decide(context);
        expect(decision).toMatchObject({ reason: 'rollout', receipt: { unit: { id: 'ann' } } });
      }
    }
  });

  it('have the first exposure, also when it is reported after a later one', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    const seen = (at: number) => flags.exposed({ receipt: receipt('ann') }, { at: new Date(at) });
    seen(START - MINUTE);
    await flags.flush();
    seen(START - 5 * MINUTE);
    seen(START - 5 * MINUTE);
    await flags.flush();
    expect(api.taken()).toMatchObject([{ at: START - MINUTE }, { at: START - 5 * MINUTE }]);
  });

  it('have the exposure of now, also after one that is too old to count', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    flags.exposed({ receipt: receipt('ann') }, { at: new Date(START - 25 * 60 * MINUTE) });
    flags.exposed({ receipt: receipt('ann') });
    flags.exposed({ receipt: receipt('ann') });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ at: START - 25 * 60 * MINUTE }, { at: START }]);
  });

  it('have an exposure again a minute after the API left some out', async () => {
    const api = createApi();
    api.onPost = () => Response.json({ accepted: 0, withdrawn: 1 });
    const { flags } = withKey(api);
    const see = async () => {
      flags.exposed({ receipt: receipt('ann') });
      await flags.flush();
      return api.taken().length;
    };
    expect(await see()).toBe(1);
    await pass(MINUTE - 1);
    expect(await see()).toBe(0);
    api.onPost = undefined;
    await pass(1);
    expect(await see()).toBe(1);
    await pass(2 * MINUTE);
    expect(await see()).toBe(0);
  });

  it('wait while the API cannot say what experiments ask for', async () => {
    const api = createApi();
    const { reporting } = api;
    api.reporting = undefined;
    const { flags, errors } = withKey(api);
    expect(await flags.string('layout', 'old', ANN)).toBe('new');
    flags.converted('order', { id: '1', ...ANN });
    await flags.flush();
    expect(api.taken()).toEqual([]);
    expect(errors).toEqual(['unavailable']);
    api.reporting = reporting;
    vi.setSystemTime(Date.now() + 15 * SECOND);
    await flags.flush();
    expect(api.taken()).toMatchObject([{ metric: 'order', at: START }]);
  });

  it('take the time and the source of an event also from a class', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    class Order {
      readonly id = '1';
      readonly units = ANN.units;
      get at() {
        return START - SECOND;
      }
      get source() {
        return 'client' as const;
      }
    }
    flags.converted('order', new Order());
    await flags.flush();
    expect(api.taken()).toMatchObject([{ at: START - SECOND, source: 'client' }]);
  });

  it('keep a platform awake until an event is sent that came during a slow request', async () => {
    const api = createApi();
    const key = `gdnet_flags_${++secrets}`;
    const first = createFlags({ key, fetch: api.fetch });
    const done: string[] = [];
    const waitUntil = (work: Promise<unknown>) => void work.then(() => done.push('over'));
    const second = createFlags({ key, fetch: api.fetch, waitUntil });
    await first.decide('layout', 'old', ANN);
    let release = () => {};
    api.onPost = () =>
      new Promise((resolve) => {
        release = () => resolve(Response.json({ accepted: 1 }));
      });
    first.converted('order', { id: '1', ...ANN });
    await pass(2 * SECOND);
    second.converted('order', { id: '2', ...ANN });
    // Its time comes while the first request still waits for its answer.
    await pass(3 * SECOND);
    release();
    await pass(1);
    expect(api.taken()).toMatchObject([{ id: '1' }, { id: '2' }]);
    expect(done).toEqual([]);
    release();
    await pass(1);
    expect(done).toEqual(['over']);
  });

  it('wait as long as the API asks for, also when nothing waits any more', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    let release = () => {};
    api.onPost = () =>
      new Promise((resolve) => {
        release = () => resolve(problem(429, 'rate_limited', { 'Retry-After': '30' }));
      });
    flags.converted('order', { id: '1', ...ANN });
    await pass(2 * SECOND);
    const answer = release;
    api.onPost = undefined;
    await flags.withdraw({ user: 'ann' });
    answer();
    await pass(1);
    api.taken();
    flags.converted('order', { id: '2', units: { user: 'ben' } });
    await pass(29 * SECOND);
    expect(api.taken()).toEqual([]);
    await pass(2 * SECOND);
    expect(api.taken()).toMatchObject([{ id: '2' }]);
  });

  it('never throw, whatever code without types passes', async () => {
    const { flags, errors } = withKey(createApi());
    const { exposed, converted } = flags as unknown as Record<string, (...input: unknown[]) => void>;
    const broken = [
      () => exposed(undefined),
      () => exposed({}),
      () =>
        exposed({
          get receipt() {
            throw new Error('Gone');
          },
        }),
      () => exposed({ receipt: 'x' }),
      () => exposed({ receipt: receipt('ann') }, null),
      () => exposed({ receipt: receipt('ann') }, { at: Symbol('now') }),
      () => converted('order'),
      () => converted('order', { id: '1', units: null }),
      () => converted(undefined, { id: '1', ...ANN }),
    ];
    for (const report of broken) expect(report).not.toThrow();
    await pass(1);
    expect(errors).toEqual(broken.map(() => 'invalid_report'));
  });

  it('are kept when something else than the API answers', async () => {
    const api = createApi();
    const { flags, errors } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    api.onPost = () => new Response('<h1>Maintenance</h1>');
    flags.converted('order', { id: '1', ...ANN });
    await flags.flush();
    api.batches.length = 0;
    api.onPost = undefined;
    await flags.flush();
    expect(api.taken()).toMatchObject([{ id: '1' }]);
    expect(errors).toEqual(['invalid_response']);
  });

  it('have the times of one clock, which the API corrects when it is wrong', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    const respond = api.fetch.getMockImplementation();
    api.fetch.mockImplementation(async (...input) => {
      const response = await respond!(...input);
      response.headers.set('date', new Date(Date.now() - 5 * MINUTE).toUTCString());
      return response;
    });
    // Nobody knows yet that the clock of this process is ahead.
    for (const id of ['1', '2']) {
      flags.converted('order', { id, ...ANN });
      await pass(SECOND);
      await flags.flush();
    }
    expect(api.batches.map(({ sentAt, events }) => sentAt - Number(events[0].at))).toEqual([SECOND, SECOND]);
  });

  it('hold nothing but what the API takes, as it was when it happened', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    const unit = { kind: 'user' as const, id: 'ann', email: 'ann@example.com', size: 1n };
    flags.exposed({ receipt: { ...receipt('ann'), unit } });
    unit.id = 'bob';
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { kind: 'user', id: 'ann' } }]);
    expect(JSON.stringify(api.fetch.mock.calls)).not.toContain('example.com');
    const context = { units: { user: 'ann' } };
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation((...input) => {
      context.units.user = 'bob';
      return digest(...input);
    });
    const decision = await flags.decide('layout', 'old', context);
    expect(context.units.user).toBe('bob');
    expect(decision.receipt?.unit.id).toBe('ann');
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
    // They agreed again, and nothing changed for anybody else.
    flags.exposed(decision);
    flags.exposed({ receipt: receipt('bob') });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { id: 'ann' } }]);
    expect(errors).toEqual([]);
  });

  it('forgets what waits also when the key cannot be found any more', async () => {
    const api = createApi();
    let isGone = false;
    const flags = createFlags({
      get key(): string {
        if (isGone) throw new Error('The vault is closed');
        return 'gdnet_flags_closing';
      },
      fetch: api.fetch,
      onError: () => undefined,
    });
    flags.exposed({ receipt: receipt('ann') });
    flags.exposed({ receipt: receipt('bob') });
    isGone = true;
    await expect(flags.withdraw(ANN.units)).rejects.toMatchObject({ code: 'not_configured' });
    await flags.flush();
    expect(api.taken()).toMatchObject([{ unit: { id: 'bob' } }]);
  });

  it('rejects when nobody confirmed it', async () => {
    const api = createApi();
    const { flags } = withKey(api);
    api.onPost = () => problem(503);
    await expect(flags.withdraw(ANN.units)).rejects.toMatchObject({ code: 'unavailable' });
    api.onPost = () => problem(403, 'reports_not_granted');
    await expect(flags.withdraw(ANN.units)).rejects.toMatchObject({ code: 'reports_not_granted' });
    // For example the page of a proxy.
    api.onPost = () => new Response('<h1>Maintenance</h1>');
    await expect(flags.withdraw(ANN.units)).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(flags.withdraw({})).rejects.toMatchObject({ code: 'invalid_report' });
    await expect(createFlags({ key: '' }).withdraw(ANN.units)).rejects.toMatchObject({ code: 'not_configured' });
    api.onPost = () => new Promise(() => undefined);
    const waiting = expect(flags.withdraw(ANN.units)).rejects.toMatchObject({ code: 'timeout' });
    await pass(5 * SECOND);
    await waiting;
  });
});

describe('requests', () => {
  const REQUEST = '0190a5b2-0000-7000-8000-000000000001';
  /** The ID of a request that begins now. */
  const requestId = (index: number) => {
    const time = Date.now().toString(16).padStart(12, '0');
    return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${String(index).padStart(12, '0')}`;
  };
  const watching = () => {
    const api = createApi();
    api.reporting = { allocations: [], metrics: [], requests: ['layout'] };
    return api;
  };

  it('are reported once with what a percentage gave them, also when it left them out', async () => {
    const api = watching();
    const { flags, errors } = withKey(api);
    const given = new Map<string, unknown>();
    for (let index = 0; index < 60; index++) {
      const request = await flags.forRequest({ units: { user: `user-${index}` } }, { requestId: requestId(index) });
      const { reason, variation } = await request.decide('layout', 'old');
      expect(await request.string('layout', 'old')).toBeDefined();
      await request.string('for-pro', 'old');
      if (reason === 'default') expect(variation).toBe('control');
      given.set(requestId(index), variation);
    }
    await flags.flush();
    const events = api.taken();
    expect(new Map(events.map(({ id, variation }) => [String(id), variation]))).toEqual(given);
    expect(events).toHaveLength(60);
    expect(events[0]).toEqual({
      kind: 'request',
      id: requestId(0),
      flag: 'layout',
      epoch: 3,
      allocation: 'allocation-1',
      basisPoints: 9_000,
      variation: given.get(requestId(0)),
    });
    expect(errors).toEqual([]);
  });

  it.each([
    ['a rule', { units: { user: 'ruled' } }, REQUEST],
    ['a test grant', { units: { user: 'tester' } }, REQUEST],
    ['nobody', {}, REQUEST],
    ['no ID', ANN, null],
    ['an ID of another server', ANN, 'req-1'],
    ['a UUID of another kind', ANN, '0190a5b2-0000-4000-8000-000000000001'],
  ])('are not reported for %s', async (_, context, id) => {
    const api = watching();
    const { flags, errors } = withKey(api);
    await (await flags.forRequest(context, { requestId: id })).decide('layout', 'old');
    await flags.flush();
    expect(api.batches).toEqual([]);
    expect(errors).toEqual([]);
  });

  it.each([[undefined], [null], [{ allocations: [], metrics: [] }], [{ allocations: [], metrics: [], requests: [] }]])(
    'are not reported when the API asks for %j',
    async (reporting) => {
      const api = createApi();
      api.reporting = reporting;
      const { flags } = withKey(api);
      await (await flags.forRequest(ANN, { requestId: REQUEST })).decide('layout', 'old');
      await pass(3 * SECOND);
      expect(api.batches).toEqual([]);
    }
  );

  it('are not reported with stale rules', async () => {
    const api = watching();
    const { flags } = withKey(api);
    const request = await flags.forRequest(ANN, { requestId: REQUEST });
    vi.setSystemTime(Date.now() + MINUTE);
    expect(await request.decide('layout', 'old')).toMatchObject({ freshness: 'stale' });
    await flags.flush();
    expect(api.batches).toEqual([]);
  });

  it('are only the first ones of a busy process, and leave room for experiments', async () => {
    const api = createApi();
    api.reporting = { allocations: ['allocation-1'], metrics: ['order'], requests: ['layout'] };
    const { flags } = withKey(api);
    const decide = async (index: number) => {
      await (await flags.forRequest(ANN, { requestId: requestId(index) })).decide('layout', 'old');
    };
    for (let index = 0; index < 150; index++) await decide(index);
    await flags.flush();
    expect(api.taken()).toHaveLength(100);
    // Later ones count again.
    await pass(10 * SECOND);
    await decide(200);
    await flags.flush();
    expect(api.taken()).toHaveLength(1);
    expect(api.batches.every(({ dropped }) => dropped === 0)).toBe(true);
  });

  it('are the first ones that were decided, whatever each decision takes', async () => {
    const api = watching();
    const { flags } = withKey(api);
    const requests = await Promise.all(
      Array.from({ length: 300 }, (_, index) =>
        flags.forRequest({ units: { user: `user-${index}` } }, { requestId: requestId(index) })
      )
    );
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let [started, finished] = [0, 0];
    let open = () => {};
    const everybodyHasOne = new Promise<void>((resolve) => {
      open = resolve;
    });
    // Everybody needs one hash, and those who get another variation need a second one, which comes last here.
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...input) => {
      if (++started > requests.length) {
        await everybodyHasOne;
        return digest(...input);
      }
      const hash = await digest(...input);
      if (++finished === requests.length) {
        void (async () => {
          for (let turn = 0; turn < 100; turn++) await Promise.resolve();
          open();
        })();
      }
      return hash;
    });
    const decisions = Promise.all(requests.map((request) => request.decide('layout', 'old')));
    const reasons = (await decisions).map(({ reason }) => reason);
    vi.mocked(crypto.subtle.digest).mockRestore();
    await flags.flush();
    const events = api.taken();
    expect(events.map(({ id }) => id).sort()).toEqual(Array.from({ length: 100 }, (_, index) => requestId(index)));
    expect(reasons.filter((reason) => reason === 'default').length).toBeGreaterThan(5);
  });

  it('are about the ID that was passed, whatever becomes of the options meanwhile', async () => {
    const api = watching();
    const { flags } = withKey(api);
    const options = { requestId: REQUEST };
    const waiting = flags.forRequest(ANN, options);
    options.requestId = requestId(9);
    await (await waiting).decide('layout', 'old');
    await flags.flush();
    expect(api.taken()).toMatchObject([{ id: REQUEST }]);
  });

  it('are reported once when several readers are about the same one', async () => {
    const api = watching();
    const { flags } = withKey(api);
    for (let index = 0; index < 200; index++) {
      const request = await flags.forRequest(ANN, { requestId: requestId(Math.floor(index / 2)) });
      await request.decide('layout', 'old');
    }
    await flags.flush();
    expect(api.taken()).toHaveLength(100);
  });

  it('make room for experiments, and are given up earlier, while the API is down', async () => {
    const api = createApi();
    api.reporting = { allocations: [], metrics: ['order'], requests: ['layout'] };
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    api.onPost = () => problem(503);
    for (let index = 0; index < 100; index++) {
      await (await flags.forRequest(ANN, { requestId: requestId(index) })).decide('layout', 'old');
    }
    for (let index = 0; index < 950; index++) flags.converted('order', { id: String(index), ...ANN });
    api.onPost = undefined;
    await pass(2 * MINUTE);
    const sent = api.batches.filter(({ events }) => events.length > 0);
    // Every batch is about experiments or about requests, and nothing of an experiment is lost.
    for (const { dropped, events } of sent) {
      expect(dropped).toBe(0);
      expect(new Set(events.map(({ kind }) => kind)).size).toBe(1);
    }
    const arrived = new Set(sent.flatMap(({ events }) => events).map(({ id }) => id));
    expect(Array.from({ length: 950 }, (_, index) => String(index)).every((id) => arrived.has(id))).toBe(true);
    // The first batch of requests was being sent, so all of it stays until it arrives.
    expect(arrived.size).toBe(1_050);

    api.batches.splice(0);
    api.onPost = () => problem(503);
    await (await flags.forRequest(ANN, { requestId: requestId(500) })).decide('layout', 'old');
    flags.converted('order', { id: 'late', ...ANN });
    await flags.flush();
    vi.setSystemTime(Date.now() + 3 * MINUTE);
    api.onPost = undefined;
    api.batches.splice(0);
    await flags.flush();
    expect(api.taken()).toMatchObject([{ id: 'late' }]);
  });

  it('have one chance each, however long they take', async () => {
    const api = watching();
    const { flags } = withKey(api);
    for (let index = 0; index < 100; index++) {
      await (await flags.forRequest(ANN, { requestId: requestId(index) })).decide('layout', 'old');
    }
    const id = requestId(100);
    const slow = await flags.forRequest(ANN, { requestId: id });
    await slow.decide('layout', 'old');
    await pass(10 * SECOND);
    expect(await slow.decide('layout', 'old')).toMatchObject({ freshness: 'live' });
    // The page asks after the layout, and both are about the same request.
    await (await flags.forRequest(ANN, { requestId: id })).decide('layout', 'old');
    const next = requestId(101);
    await (await flags.forRequest(ANN, { requestId: next })).decide('layout', 'old');
    await flags.flush();
    const reported = api.taken().map((event) => event.id);
    expect(reported).toHaveLength(101);
    expect(reported).toContain(next);
    expect(reported).not.toContain(id);
  });

  it('are reported once, also when their decisions are far apart', async () => {
    const api = watching();
    const { flags } = withKey(api);
    const id = requestId(0);
    for (let second = 0; second < 60; second += 15) {
      expect(await (await flags.forRequest(ANN, { requestId: id })).decide('layout', 'old')).toMatchObject({
        freshness: 'live',
      });
      await pass(15 * SECOND);
    }
    await flags.flush();
    expect(api.taken()).toMatchObject([{ id }]);
  });

  it('are not taken twice when so many are known that the first ones are forgotten', async () => {
    vi.resetModules();
    const { FlagReports } = await import('./reports');
    const reports = new FlagReports({
      read: () => Promise.reject(new Error('Not needed')),
      freshReporting: undefined,
      post: () => Promise.reject(new Error('Not needed')),
    });
    const handlers = { background: () => false, onResult: () => {} };
    const first = requestId(0);
    for (let index = 0; index <= 10_000; index++) {
      reports.decides(`flag-${Math.floor(index / 100)}`, requestId(index), handlers)?.(null);
      if (index % 100 === 99) await reports.flush(handlers);
    }
    await pass(10 * SECOND);
    expect(reports.decides('flag-0', first, handlers)).toBeNull();
    expect(reports.decides('flag-0', requestId(0), handlers)).not.toBeNull();
  });

  it('have their chance whatever the clock of the process says', async () => {
    const api = watching();
    const { flags } = withKey(api);
    /** The ID of a request that begins now, by a clock that is behind the one of the process. */
    const behind = (index: number) => {
      const time = (Date.now() - 30 * SECOND).toString(16).padStart(12, '0');
      return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${String(index).padStart(12, '0')}`;
    };
    for (let index = 0; index < 101; index++) {
      await (await flags.forRequest(ANN, { requestId: behind(index) })).decide('layout', 'old');
    }
    await pass(10 * SECOND);
    const next = behind(101);
    await (await flags.forRequest(ANN, { requestId: next })).decide('layout', 'old');
    await flags.flush();
    const reported = api.taken().map((event) => event.id);
    expect(reported).toHaveLength(101);
    expect(reported).toContain(next);
  });

  it('keep their limit when many are decided at the same time', async () => {
    const api = createApi();
    api.reporting = { allocations: [], metrics: ['order'], requests: ['layout'] };
    const { flags } = withKey(api);
    await flags.decide('layout', 'old', ANN);
    api.onPost = () => problem(503);
    for (let index = 0; index < 450; index++) flags.converted('order', { id: String(index), ...ANN });
    const requests = await Promise.all(
      Array.from({ length: 90 }, (_, index) => flags.forRequest(ANN, { requestId: requestId(index) }))
    );
    await Promise.all(requests.map((request) => request.decide('layout', 'old')));
    api.onPost = undefined;
    await pass(2 * MINUTE);
    const kinds = api.batches.flatMap(({ events }) => events).map(({ kind }) => kind);
    expect(kinds.filter((kind) => kind === 'request')).toHaveLength(50);
    expect(api.batches.at(-1)?.dropped).toBe(0);
  });

  describe('that are being decided', () => {
    const setUp = async () => {
      vi.resetModules();
      const { FlagReports } = await import('./reports');
      const batches = new Array<Batch>();
      const reporting = { allocations: new Set(), metrics: new Set(['order']), requests: new Set(['layout']) };
      const held = { reporting, snapshot: { scope: 'env-1' } } as unknown as HeldRules;
      const post = vi.fn((_: unknown, bodyOf: () => string | null): Promise<ReportAnswer> => {
        const body = bodyOf();
        if (body) batches.push(JSON.parse(body) as Batch);
        return Promise.resolve({ kind: 'done', isRepeatable: false });
      });
      const reports = new FlagReports({
        read: () => Promise.resolve({ rules: held, error: null }),
        freshReporting: held.reporting,
        post,
      });
      const onResult = vi.fn();
      const handlers = { background: () => false, onResult };
      // They say when a request began, so they have to stay the same while time goes on.
      const ids = Array.from({ length: 100 }, (_, index) => requestId(index));
      let orders = 0;
      return {
        reports,
        handlers,
        onResult,
        ids,
        post,
        flush: () => reports.flush(handlers),
        decides: (index: number) => {
          const id = ids[index];
          const what = { flag: 'layout', epoch: 1, allocation: 'layout-1', basisPoints: 5_000, variation: 'new' };
          const settle = reports.decides('layout', id, handlers);
          return settle && (() => settle({ kind: 'request', id, ...what }));
        },
        order: (count: number) => {
          for (let index = 0; index < count; index++) {
            const about = { id: `order-${orders++}`, metric: 'order', units: { user: 'ann' } };
            reports.add({ kind: 'conversion', at: Date.now(), source: 'server', ...about }, handlers);
          }
        },
        /** The IDs of the requests that arrived, and how many events of experiments did. */
        arrived: () => {
          expect(batches.every(({ dropped }) => dropped === 0)).toBe(true);
          const events = batches.flatMap((batch) => batch.events);
          const isRequest = ({ kind }: Record<string, unknown>) => kind === 'request';
          return {
            requests: events.filter(isRequest).map(({ id }) => id),
            orders: events.filter((event) => !isRequest(event)).length,
          };
        },
      };
    };

    it('say nothing about the API when none of them has something to report', async () => {
      const { reports, onResult, handlers } = await setUp();
      reports.decides('layout', requestId(0), handlers)?.(null);
      await reports.flush(handlers);
      expect(onResult).not.toHaveBeenCalled();
    });

    // With 999, the queue is full only because of the slow one.
    it.each([1_000, 999])('make room together with those that are decided, for %i events', async (count) => {
      const { ids, decides, order, flush, arrived } = await setUp();
      const [fast, slow] = [decides(0), decides(1)];
      fast?.();
      order(count);
      slow?.();
      expect(decides(1)).toBeNull();
      for (let turn = 0; turn < 20; turn++) await flush();
      decides(2)?.();
      await flush();
      expect(arrived()).toEqual({ requests: [ids[2]], orders: count });
    });

    it('go with those that came at the same time, whatever each decision takes', async () => {
      const { ids, post, decides, order, flush, arrived } = await setUp();
      const settles = ids.map((_, index) => decides(index));
      // The batch is full, and all but one of it are decided.
      for (const settle of settles.slice(1)) settle?.();
      await pass(SECOND);
      expect(post).not.toHaveBeenCalled();
      // It was chosen before, so the events do not take its place.
      order(1_000);
      settles[0]?.();
      for (let turn = 0; turn < 20; turn++) await flush();
      expect(arrived()).toEqual({ requests: ids, orders: 1_000 });
    });

    it('are given up together when one is never decided, and keep nothing back', async () => {
      const { ids, decides, order, flush, arrived } = await setUp();
      const [fast] = [decides(0), decides(1)];
      fast?.();
      await pass(2 * SECOND);
      order(1);
      await pass(5 * SECOND);
      await flush();
      expect(decides(1)).toBeNull();
      decides(2)?.();
      await flush();
      expect(arrived()).toEqual({ requests: [ids[2]], orders: 1 });
    });
  });

  it('get their turn while new events of experiments come', async () => {
    const api = createApi();
    api.reporting = { allocations: [], metrics: ['order'], requests: ['layout'] };
    const { flags } = withKey(api);
    let orders = 0;
    const order = () => flags.converted('order', { id: String(orders++), ...ANN });
    api.onPost = () => {
      if (orders < 20) order();
      return undefined;
    };
    await (await flags.forRequest(ANN, { requestId: REQUEST })).decide('layout', 'old');
    order();
    await flags.flush();
    expect(api.batches.map(({ events }) => events.map(({ kind }) => kind))).toEqual([['conversion'], ['request']]);
  });

  it('are about the decision of a percentage, also when another one is made at the same time', async () => {
    const api = watching();
    const { flags } = withKey(api);
    const request = await flags.forRequest(ANN, { requestId: REQUEST });
    await Promise.all([request.decide('layout', 'old', { units: { user: 'ruled' } }), request.decide('layout', 'old')]);
    await flags.flush();
    expect(api.taken()).toMatchObject([{ id: REQUEST }]);
  });

  describe('of a flag with objects', () => {
    const watchingObjects = () => {
      const variations = [
        { id: 'control', value: { size: 1 } },
        { id: 'new', value: { size: 2, title: 'New' } },
      ];
      const [flag] = rules.flags;
      const api = createApi(JSON.stringify({ ...rules, version: 2, flags: [{ ...flag, type: 'json', variations }] }));
      api.reporting = { allocations: [], metrics: [], requests: ['layout'] };
      return api;
    };
    /** Somebody who gets the variation without a title. */
    const controlUser = async (flags: FlagsModule.Flags) => {
      for (let index = 0; ; index++) {
        const context = { units: { user: `user-${index}` } };
        if ((await flags.decide('layout', { size: 0 }, context)).variation === 'control') return context;
      }
    };

    it('are about the first decision that could use the value', async () => {
      const api = watchingObjects();
      const { flags } = withKey(api);
      const request = await flags.forRequest(await controlUser(flags), { requestId: REQUEST });
      const decisions = await Promise.all([
        request.decide('layout', { title: '' }),
        request.decide('layout', { size: 0 }),
        request.decide('layout', { title: '' }),
      ]);
      expect(decisions.map(({ reason }) => reason)).toEqual(['type_mismatch', expect.any(String), 'type_mismatch']);
      await flags.flush();
      expect(api.taken()).toMatchObject([{ id: REQUEST, variation: 'control' }]);
    });

    it('are about the first such decision also when two readers ask at the same time', async () => {
      const api = watchingObjects();
      const { flags } = withKey(api);
      const context = await controlUser(flags);
      const layout = await flags.forRequest(context, { requestId: REQUEST });
      const page = await flags.forRequest(context, { requestId: REQUEST });
      const decisions = await Promise.all([layout.decide('layout', { title: '' }), page.decide('layout', { size: 0 })]);
      expect(decisions.map(({ reason }) => reason === 'type_mismatch')).toEqual([true, false]);
      await flags.flush();
      expect(api.taken()).toMatchObject([{ id: REQUEST, variation: 'control' }]);
    });

    it('stay together when another request finds no place between them', async () => {
      const api = watchingObjects();
      const { flags } = withKey(api);
      const context = await controlUser(flags);
      for (let index = 0; index < 99; index++) {
        await (await flags.forRequest(context, { requestId: requestId(index) })).decide('layout', { size: 0 });
      }
      const last = requestId(99);
      const layout = await flags.forRequest(context, { requestId: last });
      const page = await flags.forRequest(context, { requestId: last });
      const other = await flags.forRequest(context, { requestId: requestId(100) });
      await Promise.all([
        layout.decide('layout', { title: '' }),
        other.decide('layout', { size: 0 }),
        page.decide('layout', { size: 0 }),
      ]);
      await flags.flush();
      const reported = api.taken().map((event) => event.id);
      expect(reported).toHaveLength(100);
      expect(reported).toContain(last);
    });

    it('stay in the sample until a decision can be reported', async () => {
      const api = watchingObjects();
      const { flags } = withKey(api);
      const context = await controlUser(flags);
      for (let index = 0; index < 99; index++) {
        await (await flags.forRequest(context, { requestId: requestId(index) })).decide('layout', { size: 0 });
      }
      const last = requestId(99);
      await (await flags.forRequest(context, { requestId: last })).decide('layout', { title: '' });
      await (await flags.forRequest(context, { requestId: requestId(100) })).decide('layout', { size: 0 });
      // With the other variation, the layout would have been enough.
      await (await flags.forRequest(context, { requestId: last })).decide('layout', { size: 0 });
      await flags.flush();
      const reported = api.taken().map((event) => event.id);
      expect(reported).toHaveLength(100);
      expect(reported).toContain(last);
    });

    it('get no place in a full queue when they ask again, and no other chance after it', async () => {
      const api = watchingObjects();
      api.reporting = { allocations: [], metrics: ['order'], requests: ['layout'] };
      const { flags } = withKey(api);
      const context = await controlUser(flags);
      const id = requestId(0);
      const ask = async (fallback: Record<string, unknown>) =>
        (await flags.forRequest(context, { requestId: id })).decide('layout', fallback);
      await ask({ title: '' });
      api.onPost = () => problem(503);
      for (let index = 0; index < 600; index++) flags.converted('order', { id: String(index), ...ANN });
      expect(await ask({ size: 0 })).toMatchObject({ variation: 'control' });
      api.onPost = undefined;
      await pass(2 * MINUTE);
      expect(await ask({ size: 0 })).toMatchObject({ variation: 'control', freshness: 'live' });
      await flags.flush();
      const arrived = api.taken().filter(({ kind }) => kind === 'request');
      expect(arrived).toEqual([]);
    });

    it('give their places in the queue back when a decision throws', async () => {
      const api = watchingObjects();
      const { flags } = withKey(api);
      const context = await controlUser(flags);
      const broken = {
        get size(): number {
          throw new Error('Not now');
        },
      };
      for (let index = 0; index < 600; index++) {
        const request = await flags.forRequest(context, { requestId: requestId(index) });
        await expect(request.decide('layout', broken)).rejects.toThrow('Not now');
        if (index % 100 === 99) await pass(10 * SECOND);
      }
      await (await flags.forRequest(context, { requestId: REQUEST })).decide('layout', { size: 0 });
      await flags.flush();
      expect(api.taken()).toMatchObject([{ id: REQUEST }]);
    });
  });

  it('take no place for a decision that no percentage made', async () => {
    const api = watching();
    const { flags } = withKey(api);
    for (let index = 0; index < 150; index++) {
      const request = await flags.forRequest({ units: { user: 'ruled' } }, { requestId: requestId(index) });
      await request.decide('layout', 'old');
    }
    await (await flags.forRequest(ANN, { requestId: REQUEST })).decide('layout', 'old');
    await flags.flush();
    expect(api.taken()).toMatchObject([{ id: REQUEST }]);
  });

  it('are no loss for experiments when they cannot be sent', async () => {
    const api = createApi();
    api.reporting = { allocations: [], metrics: ['order'], requests: ['layout'] };
    const { flags } = withKey(api);
    api.onPost = () => problem(403, 'reports_not_granted');
    await (await flags.forRequest(ANN, { requestId: REQUEST })).decide('layout', 'old');
    flags.converted('order', { id: 'order-1', units: { user: 'ann' } });
    await flags.flush();
    api.taken();
    api.onPost = undefined;
    flags.converted('order', { id: 'order-2', units: { user: 'ann' } });
    await flags.flush();
    expect(api.batches).toMatchObject([
      { dropped: 1, events: [{ id: 'order-2' }] },
      { dropped: 0, events: [{ id: REQUEST }] },
    ]);
  });
});
