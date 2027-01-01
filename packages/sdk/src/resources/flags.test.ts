import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, ConfigurationError } from '../errors';
import type { HttpClient } from '../http-client';
import { paginate } from '../pagination';
import { type FlagRules, FlagsResource, type FlagVariation, type ImportedFlag, type UpdateFlagInput } from './flags';

const http = { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() };
type Method = keyof typeof http;
const flags = new FlagsResource(http as unknown as HttpClient, 'app 1');

const FLAGS = '/applications/app%201/flags';
const ENVIRONMENT = '/applications/app%201/environments/env%2F1';
const RULES = `${ENVIRONMENT}/flags/new-checkout`;
const where = { environmentId: 'env/1' };
const base = { generation: 'g1', expectedRevision: 3 };
const rules: FlagRules = {
  state: 'on',
  offVariation: 'off',
  defaultVariation: 'off',
  deny: [],
  allow: [],
  testGrants: [],
  rules: [{ id: 'pro', conditions: [{ op: 'equals', attribute: 'plan', value: 'pro' }], variation: 'on' }],
  rollout: null,
};

beforeEach(() => {
  for (const mock of Object.values(http)) mock.mockReset().mockResolvedValue({ answer: true });
});

describe('FlagsResource', () => {
  const create = { key: 'new-checkout', type: 'boolean', unit: 'user', name: 'New checkout' } as const;
  const update = { expectedVersion: 'v1', name: 'Checkout' };
  const archive = {
    expectedVersion: 'v1',
    expectedEnvironments: { 'env-1': { generation: 'g1', revision: 3, draftVersion: 0 } },
  };
  const draft = { ...base, draftVersion: 2 };
  const segment = { generation: 'g1', name: 'Pilots', unit: 'user', conditions: [] } as const;
  const newSegment = { ...segment, conditions: [...segment.conditions] };
  const key = { name: 'Checkout server', expiresAt: '2027-03-31T12:00:00.000Z' };

  it.each<[string, unknown]>([
    ['NaN', Number.NaN],
    ['NaN inside an object', { limit: Number.NaN }],
    ['Infinity in a list', { weights: [1, Number.POSITIVE_INFINITY] }],
    ['a date', { since: new Date() }],
    ['an entry without a value', { tags: [undefined] }],
  ])('refuses %s, which JSON would change', async (_name, value) => {
    const variations = [
      { id: 'good', value: { limit: null, note: undefined, tags: [{ name: 'a' }] } },
      { id: 'bad', value },
    ] as unknown as FlagVariation[];
    await expect(flags.create({ ...create, type: 'json', variations })).rejects.toThrow(/variation "bad"/);
    await expect(flags.update('search', { ...update, variations })).rejects.toThrow(ConfigurationError);
    expect(http.post).not.toHaveBeenCalled();
    expect(http.patch).not.toHaveBeenCalled();
    await flags.create({ ...create, type: 'json', variations: variations.slice(0, 1) });
    expect(http.post).toHaveBeenCalledOnce();
  });

  it('sends the values as they were when it was called', async () => {
    const value = { limit: 1 };
    await flags.create({ ...create, type: 'json', variations: [{ id: 'a', name: 'A', value }] });
    value.limit = Number.NaN;
    expect(http.post.mock.lastCall?.[1]).toMatchObject({ variations: [{ value: { limit: 1 } }] });
    let reads = 0;
    const changing = {
      get limit() {
        return (reads += 1) === 1 ? 5 : Number.NaN;
      },
    };
    await flags.create({ ...create, type: 'json', variations: [{ id: 'a', name: 'A', value: changing }] });
    expect(JSON.stringify(http.post.mock.lastCall?.[1])).toContain('"value":{"limit":5}');
    const input: UpdateFlagInput = { ...update };
    await flags.update('search', input);
    input.variations = [{ id: 'a', name: 'A', value }];
    expect(http.patch.mock.lastCall?.[1]).toEqual(update);
  });

  it.each<[string, () => Promise<unknown>, Method, string, unknown?]>([
    ['list', () => flags.list({ archived: true }), 'get', FLAGS, { query: { archived: true } }],
    ['get', () => flags.get('new-checkout'), 'get', `${FLAGS}/new-checkout`],
    ['create', () => flags.create(create), 'post', FLAGS, create],
    ['update', () => flags.update('new-checkout', update), 'patch', `${FLAGS}/new-checkout`, update],
    ['archive', () => flags.archive('new-checkout', archive), 'post', `${FLAGS}/new-checkout/archive`, archive],
    [
      'eraseTarget',
      () => flags.eraseTarget({ unit: 'user', unitId: 'ann' }),
      'post',
      '/applications/app%201/flag-targets/erase',
      { unit: 'user', unitId: 'ann' },
    ],
    ['getRules', () => flags.getRules('new-checkout', where), 'get', RULES],
    [
      'publish',
      () => flags.publish('new-checkout', { ...base, rules, idempotencyKey: 'one' }, where),
      'post',
      `${RULES}/publish`,
      { ...base, rules, idempotencyKey: 'one' },
    ],
    [
      'saveDraft',
      () => flags.saveDraft('new-checkout', { ...draft, rules }, where),
      'put',
      `${RULES}/draft`,
      { ...draft, rules },
    ],
    ['publishDraft', () => flags.publishDraft('new-checkout', draft, where), 'post', `${RULES}/draft/publish`, draft],
    [
      'rollback',
      () => flags.rollback('new-checkout', { ...base, toRevision: 1 }, where),
      'post',
      `${RULES}/rollback`,
      { ...base, toRevision: 1 },
    ],
    [
      'preview',
      () => flags.preview('new-checkout', { rules, context: { units: { user: 'ann' } } }, where),
      'post',
      `${RULES}/preview`,
      { rules, context: { units: { user: 'ann' } } },
    ],
    [
      'listRevisions',
      () => flags.listRevisions('new-checkout', { limit: 10, cursor: '4' }, where),
      'get',
      `${RULES}/revisions`,
      { query: { limit: 10, cursor: '4' } },
    ],
    ['getRevision', () => flags.getRevision('new-checkout', 2, where), 'get', `${RULES}/revisions/2`],
    ['listSegments', () => flags.listSegments({}, where), 'get', `${ENVIRONMENT}/flag-segments`, { query: {} }],
    [
      'getSegment',
      () => flags.getSegment('s1', { version: 2 }, where),
      'get',
      `${ENVIRONMENT}/flag-segments/s1`,
      { query: { version: 2 } },
    ],
    ['createSegment', () => flags.createSegment(newSegment, where), 'post', `${ENVIRONMENT}/flag-segments`, newSegment],
    [
      'saveSegmentVersion',
      () => flags.saveSegmentVersion('s1', { ...newSegment, expectedVersion: 1 }, where),
      'post',
      `${ENVIRONMENT}/flag-segments/s1/versions`,
      { ...newSegment, expectedVersion: 1 },
    ],
    ['getAccess', () => flags.getAccess(where), 'get', `${ENVIRONMENT}/flag-access`],
    [
      'setAccess',
      () => flags.setAccess({ functions: true, reports: true }, where),
      'put',
      `${ENVIRONMENT}/flag-access`,
      { functions: true, reports: true },
    ],
    [
      'setAccess for reports alone',
      () => flags.setAccess({ reports: false }, where),
      'put',
      `${ENVIRONMENT}/flag-access`,
      { reports: false },
    ],
    ['listKeys', () => flags.listKeys(where), 'get', `${ENVIRONMENT}/flag-keys`],
    ['createKey', () => flags.createKey(key, where), 'post', `${ENVIRONMENT}/flag-keys`, key],
    [
      'rotateKey',
      () => flags.rotateKey('k1', { expiresAt: key.expiresAt, overlapHours: 0 }, where),
      'post',
      `${ENVIRONMENT}/flag-keys/k1/rotate`,
      { expiresAt: key.expiresAt, overlapHours: 0 },
    ],
  ])('%s asks the matching endpoint and returns its answer', async (_name, call, method, path, sent) => {
    await expect(call()).resolves.toEqual({ answer: true });
    expect(http[method].mock.calls).toEqual([sent === undefined ? [path] : [path, sent]]);
    const others = Object.entries(http).filter(([name]) => name !== method);
    expect(others.flatMap(([, mock]) => mock.mock.calls)).toEqual([]);
  });

  it.each<[string, () => Promise<unknown>, string, unknown?]>([
    [
      'discardDraft',
      () => flags.discardDraft('new-checkout', { generation: 'g1', draftVersion: 2 }, where),
      `${RULES}/draft`,
      { query: { generation: 'g1', draftVersion: 2 } },
    ],
    [
      'deleteSegment',
      () => flags.deleteSegment('s1', { generation: 'g1', expectedVersion: 2 }, where),
      `${ENVIRONMENT}/flag-segments/s1`,
      { query: { generation: 'g1', expectedVersion: 2 } },
    ],
    ['revokeKey', () => flags.revokeKey('k1', where), `${ENVIRONMENT}/flag-keys/k1`],
  ])('%s answers nothing', async (_name, call, path, sent) => {
    await expect(call()).resolves.toBeUndefined();
    expect(http.delete.mock.calls).toEqual([sent === undefined ? [path] : [path, sent]]);
  });

  it('returns the schedule itself', async () => {
    const schedule = { id: 's1', version: 'v1', status: 'running' };
    const step = { version: 'v1' };
    const stages = [
      { basisPoints: 1000, waitMinutes: 0, approval: false },
      { basisPoints: 10_000, waitMinutes: 60, approval: true },
    ];
    http.get.mockResolvedValue({ schedule: null });
    http.post.mockResolvedValue({ schedule });
    await expect(flags.getSchedule('new-checkout', where)).resolves.toBeNull();
    await expect(flags.startSchedule('new-checkout', { ...base, stages }, where)).resolves.toEqual(schedule);
    await flags.pauseSchedule('new-checkout', step, where);
    await flags.resumeSchedule('new-checkout', { ...base, ...step }, where);
    await flags.approveSchedule('new-checkout', step, where);
    await flags.endSchedule('new-checkout', step, where);
    expect(http.get.mock.calls).toEqual([[`${RULES}/schedule`]]);
    expect(http.post.mock.calls).toEqual([
      [`${RULES}/schedule`, { ...base, stages }],
      [`${RULES}/schedule/pause`, step],
      [`${RULES}/schedule/resume`, { ...base, ...step }],
      [`${RULES}/schedule/approve`, step],
      [`${RULES}/schedule/end`, step],
    ]);
  });

  it('reads, changes and approves health checks', async () => {
    const health = { version: 2, mode: 'automatic' };
    const input = {
      version: 1,
      mode: 'automatic',
      action: 'lower',
      limits: {
        errorPoints: 200,
        slowMs: 2000,
        slowPoints: 1000,
        minimumRequests: 100,
        windowMinutes: 5,
        windows: 3,
        cooldownMinutes: 60,
      },
    } as const;
    http.get.mockResolvedValue(health);
    http.put.mockResolvedValue(health);
    http.post.mockResolvedValue(health);
    await expect(flags.getHealth('new-checkout', where)).resolves.toEqual(health);
    await expect(flags.setHealth('new-checkout', input, where)).resolves.toEqual(health);
    await expect(flags.approveHealth('new-checkout', { version: 2 }, where)).resolves.toEqual(health);
    expect(http.get.mock.calls).toEqual([[`${RULES}/health`]]);
    expect(http.put.mock.calls).toEqual([[`${RULES}/health`, input]]);
    expect(http.post.mock.calls).toEqual([[`${RULES}/health/approve`, { version: 2 }]]);
  });

  it('plans, launches and ends experiments', async () => {
    const plan = {
      hypothesis: 'More people order.',
      metric: 'order',
      control: 'off',
      source: 'server',
      days: 14,
      windowMinutes: 1440,
      minimumUnits: 4000,
    } as const;
    const experiment = { id: 'e 1', changeId: 'c1', status: 'draft' };
    const seen = { changeId: 'c1' };
    http.get.mockResolvedValue(experiment);
    http.post.mockResolvedValue(experiment);
    await flags.listExperiments('new-checkout', where);
    await expect(flags.getExperiment('new-checkout', 'e 1', { version: 2 }, where)).resolves.toEqual(experiment);
    await expect(flags.createExperiment('new-checkout', { name: 'Checkout', plan }, where)).resolves.toEqual(
      experiment
    );
    await flags.updateExperiment('new-checkout', 'e 1', { ...seen, name: 'Checkout', plan }, where);
    await flags.launchExperiment('new-checkout', 'e 1', { ...base, ...seen, idempotencyKey: 'once' }, where);
    await flags.stopExperiment('new-checkout', 'e 1', seen, where);
    await flags.archiveExperiment('new-checkout', 'e 1', seen, where);
    const one = `${RULES}/experiments/e%201`;
    expect(http.get.mock.calls).toEqual([[`${RULES}/experiments`], [one, { query: { version: 2 } }]]);
    expect(http.patch.mock.calls).toEqual([[one, { ...seen, name: 'Checkout', plan }]]);
    expect(http.post.mock.calls).toEqual([
      [`${RULES}/experiments`, { name: 'Checkout', plan }],
      [`${one}/launch`, { ...base, ...seen, idempotencyKey: 'once' }],
      [`${one}/stop`, seen],
      [`${one}/archive`, seen],
    ]);
  });

  describe('import', () => {
    const path = `${ENVIRONMENT}/flags/import`;
    const imported = (key: string, more: Partial<ImportedFlag> = {}): ImportedFlag => ({
      ...create,
      key,
      rules,
      ...more,
    });
    const keysSent = () =>
      http.post.mock.calls.map(([, body]) => (body as { flags: ImportedFlag[] }).flags.map(({ key }) => key));

    it('sends any number of flags in parts, one after the other, and adds up what happened', async () => {
      const keys = Array.from({ length: 1001 }, (_, index) => `flag-${String(index)}`);
      http.get.mockResolvedValue({ items: [], nextCursor: null, generation: 'g7' });
      let running = 0;
      http.post.mockImplementation(async (_path, { flags: sent }: { flags: ImportedFlag[] }) => {
        expect((running += 1)).toBe(1);
        await Promise.resolve();
        running -= 1;
        return { created: sent.length - 1, published: sent.length, unchanged: 1 };
      });
      const input = { comment: 'From our old tool', flags: keys.map((key) => imported(key)) };
      await expect(flags.import(input, where)).resolves.toEqual({ created: 998, published: 1001, unchanged: 3 });
      expect(http.get.mock.calls).toEqual([[`${ENVIRONMENT}/flag-segments`, { query: { limit: 1 } }]]);
      expect(http.post.mock.calls.map(([to]) => to)).toEqual([path, path, path]);
      expect(http.post.mock.calls[0]?.[1]).toMatchObject({ generation: 'g7', comment: 'From our old tool' });
      expect(keysSent()).toEqual([keys.slice(0, 500), keys.slice(500, 1000), keys.slice(1000)]);
    });

    it('starts another part before a request gets too large', async () => {
      const description = 'ü'.repeat(1.5 * 1024 * 1024);
      await flags.import(
        { generation: 'g1', flags: ['a', 'b', 'c'].map((key) => imported(key, { description })) },
        where
      );
      expect(http.get).not.toHaveBeenCalled();
      expect(keysSent()).toEqual([['a', 'b'], ['c']]);
    });

    it('stops at the first part that fails', async () => {
      http.post.mockRejectedValue(new Error('no'));
      const all = Array.from({ length: 501 }, (_, index) => imported(`flag-${String(index)}`));
      await expect(flags.import({ generation: 'g1', flags: all }, where)).rejects.toThrow('no');
      expect(http.post).toHaveBeenCalledOnce();
    });

    it('names the flag whose field the API cannot read, also in a later part', async () => {
      const all = Array.from({ length: 1000 }, (_, index) => imported(`flag-${String(index)}`));
      const refusals = [
        ["Property 'flags.137.name': Expected no spaces around it", 'flag-637', 'name'],
        ["Property 'flags.137.variations.0.id': Expected an ID", 'flag-637', 'variations[0].id'],
        ["Property 'flags.137': Expected object", 'flag-637', undefined],
        ["Property 'comment': Expected string", undefined, undefined],
      ] as const;
      for (const [message, flag, flagPath] of refusals) {
        http.post
          .mockResolvedValueOnce({ created: 500, published: 500, unchanged: 0 })
          .mockRejectedValueOnce(new ApiError(message, 422, 'invalid_request'));
        const call = flags.import({ generation: 'g1', flags: all }, where);
        const error: unknown = await call.catch((thrown: unknown) => thrown);
        expect(error).toBeInstanceOf(ApiError);
        expect(error).toMatchObject({ status: 422, code: 'invalid_request', flag, flagPath });
        expect((error as ApiError).message).toContain(flag ? `"${flag}": Expected` : message);
      }
    });

    it('sends the flags as they were when it was called', async () => {
      http.get.mockResolvedValue({ generation: 'g1' });
      const flag = imported('a', { rules: { ...rules, deny: ['ann'] } });
      const call = flags.import({ flags: [flag] }, where);
      flag.rules.deny.push('ben');
      await call;
      expect(http.post.mock.lastCall?.[1]).toMatchObject({ flags: [{ key: 'a', rules: { deny: ['ann'] } }] });
    });

    it('asks nothing for mistakes that it can see, or for no flags', async () => {
      const nan = imported('b', { rules: { ...rules, rollout: { basisPoints: Number.NaN } as never } });
      await expect(flags.import({ flags: [imported('a'), nan] }, where)).rejects.toThrow(/flag "b"/);
      await expect(flags.import({ flags: [imported('a'), imported('a')] }, where)).rejects.toThrow(ConfigurationError);
      await expect(flags.import({ flags: [imported('a'), imported('newCheckout')] }, where)).rejects.toThrow(
        /"newCheckout" cannot be the key/
      );
      const unnamed = { ...imported('b'), key: undefined } as unknown as ImportedFlag;
      await expect(flags.import({ flags: [imported('a'), unnamed] }, where)).rejects.toThrow(ConfigurationError);
      await expect(flags.import({ flags: [] }, where)).resolves.toEqual({ created: 0, published: 0, unchanged: 0 });
      expect(http.get).not.toHaveBeenCalled();
      expect(http.post).not.toHaveBeenCalled();
    });
  });

  it('goes through all pages, also when the last one names no cursor with null', async () => {
    http.get
      .mockResolvedValueOnce({ items: [{ key: 'a' }], nextCursor: 'a' })
      .mockResolvedValueOnce({ items: [{ key: 'b' }], nextCursor: null });
    const keys: string[] = [];
    for await (const { key } of paginate((cursor) => flags.list({ cursor }))) keys.push(key);
    expect(keys).toEqual(['a', 'b']);
    expect(http.get.mock.calls.map(([, options]) => options)).toEqual([
      { query: { cursor: undefined } },
      { query: { cursor: 'a' } },
    ]);
  });

  it('takes the application of the call before that of the client, and needs one', async () => {
    await flags.get('a', { applicationId: 'app 2' });
    expect(http.get).toHaveBeenCalledWith('/applications/app%202/flags/a');
    const none = new FlagsResource(http as unknown as HttpClient);
    await expect(none.get('a')).rejects.toBeInstanceOf(ConfigurationError);
    await expect(none.getRules('a', where)).rejects.toBeInstanceOf(ConfigurationError);
    expect(http.get).toHaveBeenCalledTimes(1);
  });
});
