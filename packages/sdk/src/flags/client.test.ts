import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlagsError } from './delivery';
import type * as FlagsModule from './index';
import type { FlagsOptions } from './index';

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const START = Date.parse('2027-01-04T08:00:00Z');
const ANN = { units: { user: 'ann' } };
const HALF = {
  id: 'rollout-1',
  allocationId: 'allocation-1',
  conditions: [],
  basisPoints: 5_000,
  split: [{ variation: 'on', weight: 10_000 }],
};
const ORGANIZATION = 'org-1';
const ENVIRONMENT = 'env-1';

interface Rules {
  revision?: number;
  epoch?: number;
  /** Users who get the flag. */
  allow?: string[];
  organizationId?: string;
  environmentId?: string;
  expiresAt?: number | null;
  grant?: { unitId: string; expiresAt: number };
}

/** The JSON that the API sends for these rules. */
const envelope = (rules: Rules = {}) => {
  const { revision = 1, epoch = 1, allow = ['ann'], organizationId = ORGANIZATION, grant } = rules;
  const { expiresAt = START + 90 * 24 * HOUR } = rules;
  const environmentId = rules.environmentId ?? ENVIRONMENT;
  const flag = {
    key: 'new-checkout',
    id: 'flag-1',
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
    allow: [{ id: 'team', units: allow, variation: 'on' }],
    testGrants: grant ? [{ id: 'grant-1', variation: 'on', ...grant }] : [],
    rules: [],
    rollout: null,
  };
  const theme = {
    ...flag,
    key: 'theme',
    id: 'flag-2',
    type: 'string',
    variations: [
      { id: 'on', value: 'dark' },
      { id: 'off', value: 'light' },
    ],
  };
  const beta = { ...flag, key: 'beta', id: 'flag-3', allow: [], rollout: HALF };
  const snapshot = JSON.stringify({
    version: 1,
    scope: environmentId,
    epoch,
    revision: Math.max(revision, 1),
    segments: [],
    flags: revision === 0 ? [] : [flag, theme, beta],
  });
  return {
    version: 1,
    organizationId,
    applicationId: 'app-1',
    environmentId,
    epoch,
    revision,
    digest: createHash('sha256').update(snapshot).digest('hex'),
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    snapshot,
  };
};
const tagOf = (body: ReturnType<typeof envelope>) => `"${body.digest}.${body.expiresAt ?? 'never'}"`;

const problem = (status: number, code?: string, headers: Record<string, string> = {}) =>
  Response.json({ error: 'No', code }, { status, headers });

/** Stands in for the API: one environment, tokens that live for five minutes, and answers that a test can replace. */
const createApi = (initial: Rules = {}) => {
  let body = envelope(initial);
  let tokens = 0;
  const api = {
    /** `fetch` of the client. */
    fetch: vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      init?.signal?.throwIfAborted();
      if (url.endsWith('/oauth2/token')) {
        api.calls.push('token');
        return api.onToken?.(headers) ?? Response.json({ access_token: `token-${++tokens}`, expires_in: 300 });
      }
      if (!api.takesSecret && headers.get('authorization')?.startsWith('Basic ')) {
        api.calls.push('refused');
        return problem(401, 'invalid_token');
      }
      api.calls.push(headers.has('if-none-match') ? 'check' : 'rules');
      const answer = await api.onRules?.(headers, init?.signal ?? undefined);
      return answer ?? api.serve(headers);
    }),
    calls: new Array<'token' | 'rules' | 'check' | 'refused'>(),
    /** False for an API that wants a token from Functions. */
    takesSecret: true,
    onToken: undefined as undefined | ((headers: Headers) => Response | Promise<Response>),
    onRules: undefined as
      undefined | ((headers: Headers, signal?: AbortSignal) => Response | undefined | Promise<Response | undefined>),
    serve: (headers: Headers) =>
      headers.get('if-none-match') === tagOf(body)
        ? new Response(null, { status: 304, headers: { etag: `W/${tagOf(body)}` } })
        : Response.json(body, { headers: { etag: tagOf(body) } }),
    publish: (rules: Rules) => {
      body = envelope(rules);
    },
    /** How often the API was called since the last time. */
    taken: () => api.calls.splice(0),
  };
  return api;
};

let secrets = 0;
/** A client with its own credential, as a server with a flag key has it. */
const withKey = (api: ReturnType<typeof createApi>, options: FlagsOptions = {}) => {
  const errors: string[] = [];
  const onError = vi.fn((error: FlagsError) => void errors.push(error.code));
  const flags = createFlags({ key: `gdnet_flags_${++secrets}`, fetch: api.fetch, onError, ...options });
  return { flags, errors, onError, checkout: () => flags.decide('new-checkout', false, ANN) };
};

const never = () => new Promise<Response>(() => undefined);
/** The process was paused: time passed, and no timer noticed. */
const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let createFlags: typeof FlagsModule.createFlags;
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

describe('deciding', () => {
  it('returns the fallback when the access ends during the decision', async () => {
    const api = createApi();
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    api.onRules = () => problem(401, 'revoked_key');
    sleep(15 * SECOND);
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...input) => {
      await checkout();
      return digest(...input);
    });
    expect(await pinned.decide('beta', false)).toMatchObject({
      value: false,
      reason: 'unavailable',
      error: 'revoked_key',
    });
  });

  it('knows about a refresh that failed during the decision', async () => {
    const api = createApi();
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    api.onRules = () => problem(503);
    sleep(15 * SECOND);
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...input) => {
      await checkout();
      return digest(...input);
    });
    const decision = await pinned.decide('beta', false);
    expect(decision).toMatchObject({ revision: 1, freshness: 'stale', error: 'unavailable' });
  });

  it('returns typed values and says what decided', async () => {
    const api = createApi();
    const { flags, checkout, errors } = withKey(api);
    expect(api.calls).toEqual([]);
    expect(await flags.boolean('new-checkout', false, ANN)).toBe(true);
    expect(await flags.boolean('new-checkout', true, { units: { user: 'bob' } })).toBe(false);
    expect(await flags.string('theme', 'light', ANN)).toBe('dark');
    expect(await checkout()).toEqual({
      value: true,
      reason: 'allowed',
      variation: 'on',
      rule: 'team',
      bucket: null,
      variantBucket: null,
      revision: 1,
      freshness: 'live',
      error: null,
      receipt: null,
    });
    expect(await flags.decide('theme', false, ANN)).toMatchObject({ value: false, reason: 'type_mismatch' });
    expect(await flags.decide('missing', 'x')).toMatchObject({ value: 'x', reason: 'unknown_flag', revision: 1 });
    expect(await flags.boolean('new-checkout', true)).toBe(false);
    expect(api.taken()).toEqual(['rules']);
    expect(errors).toEqual([]);
  });

  it('sends the key, and asks for the newest version that it can read', async () => {
    const api = createApi();
    const { checkout } = withKey(api, { key: 'gdflag_mine', baseUrl: 'https://api.example.com/' });
    await checkout();
    const [url, init] = api.fetch.mock.calls[0];
    expect(url).toBe('https://api.example.com/flags/snapshot?version=2');
    expect(init).toMatchObject({ cache: 'no-store', headers: { Authorization: 'Bearer gdflag_mine' } });
  });

  it('works before the first publication', async () => {
    const { checkout } = withKey(createApi({ revision: 0 }));
    expect(await checkout()).toMatchObject({ value: false, reason: 'unknown_flag', revision: 0, freshness: 'live' });
  });
});

describe('credentials', () => {
  const read = async (options: FlagsOptions = {}) => {
    const api = createApi();
    vi.stubGlobal('fetch', api.fetch);
    const result = await createFlags({ onError: () => undefined, ...options }).decide('new-checkout', false, ANN);
    const authorization = api.fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'));
    return { result, authorization };
  };
  const basic = (id: string, secret: string) => `Basic ${btoa(`${id}:${secret}`)}`;

  it('uses the ones of the Function without any option', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'deployment-1');
    vi.stubEnv('GIGADRIVE_CLIENT_ID', 'function-1');
    vi.stubEnv('GIGADRIVE_CLIENT_SECRET', 'secret-1');
    const { result, authorization } = await read();
    expect(result).toMatchObject({ value: true, error: null });
    expect(authorization).toEqual([basic('function-1', 'secret-1')]);
  });

  it('prefers a flag key from the environment, and options to both', async () => {
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'deployment-1');
    vi.stubEnv('GIGADRIVE_CLIENT_ID', 'function-2');
    vi.stubEnv('GIGADRIVE_CLIENT_SECRET', 'secret-2');
    vi.stubEnv('GIGADRIVE_FLAG_KEY', 'gdflag_env');
    expect((await read()).authorization).toEqual(['Bearer gdflag_env']);
    expect((await read({ key: 'gdflag_option' })).authorization).toEqual(['Bearer gdflag_option']);
    expect((await read({ clientId: 'a', clientSecret: 'b' })).authorization).toEqual([basic('a', 'b')]);
  });

  it.each([
    ['nothing', {}, {}],
    ['a personal API key', { GIGADRIVE_CLIENT_ID: 'person', GIGADRIVE_CLIENT_SECRET: 'secret' }, {}],
    ['a bearer token', { GIGADRIVE_BEARER_TOKEN: 'token', GIGADRIVE_DEPLOYMENT_ID: 'deployment-1' }, {}],
    ['an option without a value', { GIGADRIVE_FLAG_KEY: 'gdflag_env' }, { key: undefined }],
    ['an empty option', { GIGADRIVE_FLAG_KEY: 'gdflag_env' }, { key: '' }],
    ['half of a client', { GIGADRIVE_FLAG_KEY: 'gdflag_env' }, { clientId: 'a' }],
  ])('makes no request with %s', async (_name, env, options) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const { result, authorization } = await read(options);
    expect(result).toMatchObject({ value: false, reason: 'unavailable', freshness: 'none', error: 'not_configured' });
    expect(authorization).toEqual([]);
  });

  it('finds a credential that came after the module was loaded', async () => {
    const api = createApi();
    const flags = createFlags({ fetch: api.fetch, onError: () => undefined });
    expect(await flags.boolean('new-checkout', false, ANN)).toBe(false);
    vi.stubEnv('GIGADRIVE_FLAG_KEY', 'gdflag_later');
    expect(await flags.boolean('new-checkout', false, ANN)).toBe(true);
  });

  it('never shares rules between credentials', async () => {
    const api = createApi();
    const other = envelope({ environmentId: 'env-2', allow: ['bob'] });
    api.onRules = (headers) => (headers.get('authorization') === 'Bearer gdflag_b' ? Response.json(other) : undefined);
    const [a, b] = ['gdflag_a', 'gdflag_b'].map((key) => withKey(api, { key }));
    const [first, second] = await Promise.all([a.checkout(), b.checkout()]);
    expect([first.value, second.value]).toEqual([true, false]);
    expect(await b.flags.boolean('new-checkout', false, { units: { user: 'bob' } })).toBe(true);
    // The same key at another address is another credential, and so is a new secret.
    api.taken();
    await withKey(api, { key: 'gdflag_a', baseUrl: 'https://other.example.com' }).checkout();
    expect(api.taken()).toEqual(['rules']);
    await withKey(api, { key: 'gdflag_a' }).checkout();
    expect(api.taken()).toEqual([]);
  });

  it('ends the access for every spelling of the same address and key', async () => {
    const api = createApi();
    const pinned = await withKey(api, { key: 'gdflag_spelled' }).flags.forRequest(ANN);
    expect(await pinned.boolean('new-checkout', false)).toBe(true);
    api.onRules = () => problem(401, 'revoked_key');
    sleep(15 * SECOND);
    const same = withKey(api, { key: 'gdflag_spelled\n', baseUrl: 'HTTPS://API.gigadrive.network:443//' });
    expect(await same.checkout()).toMatchObject({ error: 'revoked_key' });
    expect(await pinned.boolean('new-checkout', false)).toBe(false);
  });

  it('ends the access of a Function for every spelling of its client ID', async () => {
    const api = createApi({ expiresAt: null });
    const functionOf = (clientId: string) =>
      createFlags({ clientId, clientSecret: 's', fetch: api.fetch, onError: () => undefined });
    const pinned = await functionOf('0190a5b2-0000-7000-9000-00000000000a').forRequest(ANN);
    expect(await pinned.boolean('new-checkout', false)).toBe(true);
    api.onRules = () => problem(403, 'access_not_granted');
    sleep(15 * SECOND);
    await functionOf('0190A5B2-0000-7000-9000-00000000000A').boolean('new-checkout', false, ANN);
    expect(await pinned.boolean('new-checkout', false)).toBe(false);
  });

  it('returns fallbacks when the address in the environment cannot work', async () => {
    vi.stubEnv('GIGADRIVE_API_BASE_URL', 'https://a b');
    vi.stubGlobal('fetch', async (input: string) => new Request(input) && Response.json({}));
    const { checkout } = withKey(createApi(), { fetch: undefined });
    expect(await checkout()).toMatchObject({ value: false, error: 'network_error' });
  });

  it('forgets the credential that was not used for the longest time', async () => {
    vi.stubGlobal(
      'WeakRef',
      class {
        /** As if the garbage collector had run. */
        deref = () => undefined;
      }
    );
    const api = createApi();
    await withKey(api, { key: 'gdflag_first' }).checkout();
    for (let index = 0; index < 49; index++) await withKey(api).checkout();
    api.taken();
    await withKey(api, { key: 'gdflag_first' }).checkout();
    expect(api.taken()).toEqual([]);
    for (let index = 0; index < 50; index++) await withKey(api).checkout();
    api.taken();
    await withKey(api, { key: 'gdflag_first' }).checkout();
    expect(api.taken()).toEqual(['rules']);
  });

  it('shares the rules between a client that names the global `fetch` and one that names none', async () => {
    const api = createApi();
    vi.stubGlobal('fetch', api.fetch);
    const options = { key: 'gdnet_flags_shared', onError: () => undefined };
    const pinned = await createFlags(options).forRequest(ANN);
    const other = createFlags({ ...options, fetch: globalThis.fetch });
    expect(await other.boolean('new-checkout', false, ANN)).toBe(true);
    expect(api.taken()).toEqual(['rules']);
    api.onRules = () => problem(401, 'revoked_key');
    sleep(15 * SECOND);
    await other.boolean('new-checkout', false, ANN);
    expect(await pinned.decide('new-checkout', false)).toMatchObject({ value: false, reason: 'unavailable' });
  });

  it('works where nothing can be held weakly, such as in some edge runtimes', async () => {
    vi.stubGlobal('WeakRef', undefined);
    vi.stubGlobal('FinalizationRegistry', undefined);
    vi.resetModules();
    ({ createFlags } = await import('./index'));
    const api = createApi();
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    for (let index = 0; index < 49; index++) {
      expect(await withKey(api).checkout()).toMatchObject({ value: true, error: null });
    }
    expect(await pinned.decide('new-checkout', false)).toMatchObject({ value: true });
    // Nobody could tell the request about a revocation from here on.
    await withKey(api).checkout();
    expect(await pinned.decide('new-checkout', false)).toMatchObject({ value: false, reason: 'unavailable' });
    expect(await checkout()).toMatchObject({ value: true, error: null });

    // One whose answer is still under way hears why it gets none.
    let answer: (response: Response) => void = () => undefined;
    api.onRules = () => new Promise<Response>((resolve) => (answer = resolve));
    const first = withKey(api).checkout();
    api.onRules = undefined;
    await Promise.all(Array.from({ length: 50 }, () => withKey(api).checkout()));
    expect(await first).toMatchObject({ value: false, error: 'unavailable' });
    answer(problem(503));
  });

  it('watches each forgotten credential once, however often they take turns', async () => {
    const watched = new Set<unknown>();
    let most = 0;
    class Registry {
      register(_source: object, held: unknown, token: object): void {
        watched.add([held, token]);
        most = Math.max(most, watched.size);
      }
      unregister(token: object): void {
        for (const entry of watched) if ((entry as unknown[])[1] === token) watched.delete(entry);
      }
    }
    vi.stubGlobal('FinalizationRegistry', Registry);
    vi.resetModules();
    ({ createFlags } = await import('./index'));
    const api = createApi();
    const clients = Array.from({ length: 51 }, () => withKey(api));
    const pinned = await Promise.all(clients.map(({ flags }) => flags.forRequest(ANN)));
    for (let round = 0; round < 5; round++) for (const { checkout } of clients) await checkout();
    expect(pinned).toHaveLength(51);
    expect(most).toBe(1);
  });

  it('ends the access of a request that holds the rules of a forgotten credential', async () => {
    const api = createApi();
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    for (let index = 0; index < 60; index++) await withKey(api).checkout();
    expect(await pinned.decide('new-checkout', false)).toMatchObject({ value: true, freshness: 'live' });
    api.onRules = () => problem(401, 'revoked_key');
    sleep(15 * SECOND);
    expect(await checkout()).toMatchObject({ error: 'revoked_key' });
    expect(await pinned.decide('new-checkout', false)).toMatchObject({ value: false, reason: 'unavailable' });
  });

  it('refuses options that cannot work', () => {
    expect(() => createFlags({ key: 'a', clientId: 'b', clientSecret: 'c' })).toThrow(/not both/);
    expect(() => createFlags({ timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => createFlags({ timeoutMs: Number.NaN })).toThrow(/timeoutMs/);
    expect(() => createFlags({ timeoutMs: 5_001 })).toThrow(/up to 5000/);
    expect(() => createFlags({ baseUrl: 'api.gigadrive.network' })).toThrow(/baseUrl/);
    expect(() => createFlags({ baseUrl: 'https://a b' })).toThrow(/baseUrl/);
  });
});

describe('freshness', () => {
  it('asks again after 15 seconds, and only whether something changed', async () => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    sleep(14.9 * SECOND);
    await checkout();
    expect(api.taken()).toEqual(['rules']);
    sleep(0.1 * SECOND);
    await checkout();
    expect(api.taken()).toEqual(['check']);
    // The check counts as a confirmation.
    sleep(14.9 * SECOND);
    await checkout();
    expect(api.taken()).toEqual([]);
    api.publish({ revision: 2, allow: [] });
    sleep(SECOND);
    expect(await checkout()).toMatchObject({ value: false, revision: 2 });
  });

  it('answers at once from 15 seconds on where the platform continues the refresh', async () => {
    const api = createApi();
    const work: Promise<unknown>[] = [];
    const { checkout } = withKey(api, { waitUntil: (promise) => void work.push(promise) });
    await checkout();
    api.publish({ revision: 2, allow: [] });
    sleep(20 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, revision: 1, freshness: 'live' });
    expect(await checkout()).toMatchObject({ revision: 1 });
    // The platform also gets the requests that somebody waits for, because the request can take longer.
    expect(work).toHaveLength(2);
    await work[1];
    expect(await checkout()).toMatchObject({ value: false, revision: 2 });

    // From 60 seconds on, a decision waits.
    api.publish({ revision: 3 });
    sleep(60 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, revision: 3, freshness: 'live' });
  });

  it('reports a refresh that failed after the response', async () => {
    const api = createApi();
    const work: Promise<unknown>[] = [];
    const { checkout, errors } = withKey(api, { waitUntil: (promise) => void work.push(promise) });
    await checkout();
    api.onRules = () => problem(503);
    sleep(20 * SECOND);
    expect(await checkout()).toMatchObject({ freshness: 'live', error: null });
    await work[1];
    await pass(0);
    expect(errors).toEqual(['unavailable']);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale', error: 'unavailable' });
    expect(errors).toEqual(['unavailable']);
  });

  it.each(['@next/request-context', '@vercel/request-context'])('finds waitUntil in %s', async (name) => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    const waitUntil = vi.fn();
    const key = Symbol.for(name);
    Object.assign(globalThis, { [key]: { get: () => ({ waitUntil }) } });
    try {
      api.publish({ revision: 2 });
      sleep(20 * SECOND);
      expect(await checkout()).toMatchObject({ revision: 1 });
      expect(waitUntil).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(globalThis, key);
    }
  });

  it('is not disturbed by a waitUntil that rejects', async () => {
    const api = createApi();
    const { checkout } = withKey(api, { waitUntil: () => Promise.reject(new Error('outside a request')) });
    expect(await checkout()).toMatchObject({ value: true });
  });

  it('waits for the refresh when the platform takes no work', async () => {
    const waitUntil = () => {
      throw new Error('outside a request');
    };
    const api = createApi();
    const { checkout } = withKey(api, { waitUntil });
    await checkout();
    api.publish({ revision: 2 });
    sleep(20 * SECOND);
    expect(await checkout()).toMatchObject({ revision: 2, error: null });
  });

  it('refreshes after hours of sleep before it decides', async () => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    api.publish({ revision: 2, allow: [] });
    sleep(7 * HOUR);
    expect(await checkout()).toMatchObject({ value: false, revision: 2, freshness: 'live' });
  });

  it('notices time that only the steady clock saw', async () => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    api.taken();
    await pass(30 * SECOND);
    // Corrected by less than a minute.
    vi.setSystemTime(START);
    await checkout();
    expect(api.taken()).toEqual(['check']);
  });

  it.each([
    ['runs', pass],
    ['sleeps', sleep],
  ])('counts on when the clock is corrected and the process %s', async (_name, wait) => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    api.onRules = () => problem(503);
    sleep(23 * HOUR);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale' });
    sleep(-50 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale' });
    await wait(HOUR - SECOND);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale' });
    await wait(SECOND);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable' });
  });

  it('counts a small correction before a sleep in full', async () => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    api.onRules = () => problem(503);
    await pass(23 * HOUR);
    sleep(-900);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale' });
    sleep(HOUR);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable' });
  });

  it('uses rules of an unknown age only after the API confirmed them', async () => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    vi.setSystemTime(START - HOUR);
    api.onRules = () => Response.error();
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable', freshness: 'none' });
    // The clock is right again, but nobody knows what happened in between.
    vi.setSystemTime(START + 2 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable' });
    api.onRules = undefined;
    sleep(9 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'live', error: null });
  });
});

describe('when the API cannot be reached', () => {
  const outages: [string, (api: ReturnType<typeof createApi>) => void, string][] = [
    [
      'the network fails',
      (api) => void (api.onRules = () => Promise.reject(new TypeError('fetch failed'))),
      'network_error',
    ],
    [
      'the API is overloaded',
      (api) => void (api.onRules = () => problem(503, 'temporarily_unavailable')),
      'unavailable',
    ],
    ['there are too many requests', (api) => void (api.onRules = () => problem(429, 'rate_limited')), 'rate_limited'],
    ['a proxy answers 403', (api) => void (api.onRules = () => new Response('<html>', { status: 403 })), 'unavailable'],
    ['a firewall answers forbidden', (api) => void (api.onRules = () => problem(403, 'forbidden')), 'forbidden'],
    ['a proxy answers 404', (api) => void (api.onRules = () => problem(404)), 'unavailable'],
    ['a proxy answers 401', (api) => void (api.onRules = () => new Response('', { status: 401 })), 'unavailable'],
    ['a code has the wrong status', (api) => void (api.onRules = () => problem(502, 'revoked_key')), 'unavailable'],
    ['a login page answers 200', (api) => void (api.onRules = () => new Response('<html>')), 'invalid_response'],
    [
      'the SDK is too old',
      (api) => void (api.onRules = () => problem(400, 'unsupported_version')),
      'unsupported_version',
    ],
    [
      'the key is refused as a token',
      (api) => void (api.onRules = () => problem(401, 'invalid_token')),
      'invalid_token',
    ],
  ];

  it.each(outages)('keeps the rules for 24 hours when %s', async (_name, breakApi, code) => {
    const api = createApi();
    const { checkout, errors } = withKey(api);
    await checkout();
    breakApi(api);
    sleep(30 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, revision: 1, freshness: 'stale', error: code });
    sleep(24 * HOUR - 31 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, revision: 1, freshness: 'stale', error: code });
    // Failed attempts do not extend them.
    sleep(SECOND);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable', freshness: 'none', error: code });
    // Neither does a clock that is set back.
    sleep(-HOUR);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable' });
    sleep(HOUR);
    expect(new Set(errors)).toEqual(new Set([code]));

    api.onRules = undefined;
    sleep(61 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'live', error: null });
  });

  it('returns the fallback after two seconds when it has no rules', async () => {
    const api = createApi();
    api.onRules = never;
    const { flags, errors } = withKey(api);
    const answer = vi.fn();
    void flags.boolean('new-checkout', true, ANN).then(answer);
    await pass(1_999);
    expect(answer).not.toHaveBeenCalled();
    await pass(1);
    expect(answer).toHaveBeenCalledWith(true);
    expect(errors).toEqual(['timeout']);
  });

  it('uses an answer that comes after the caller stopped waiting', async () => {
    const api = createApi();
    api.onRules = () => new Promise((resolve) => setTimeout(() => resolve(undefined), 150));
    // One in a hurry, and one who shares the request.
    const key = 'gdflag_slow';
    const [hasty, patient] = [withKey(api, { key, timeoutMs: 100 }), withKey(api, { key })];
    const answers = Promise.all([hasty.checkout(), patient.checkout()]);
    await pass(150);
    expect(await answers).toMatchObject([
      { value: false, reason: 'unavailable', error: 'timeout' },
      { value: true, error: null },
    ]);
    expect(await hasty.checkout()).toMatchObject({ value: true, freshness: 'live', error: null });
    expect(api.taken()).toEqual(['rules']);
    expect([hasty.errors, patient.errors]).toEqual([['timeout'], []]);
  });

  it.each([20, 60])('waits once for a request that takes too long, with rules of %i seconds', async (age) => {
    const api = createApi();
    const { checkout, errors } = withKey(api);
    await checkout();
    api.onRules = never;
    sleep(age * SECOND);
    const first = checkout();
    await pass(2_000);
    expect(await first).toMatchObject({ value: true, freshness: 'stale', error: 'timeout' });
    api.taken();
    // No timer moves here, so these cannot wait.
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale', error: 'timeout' });
    await pass(3_000);
    expect(await checkout()).toMatchObject({ value: true, error: 'timeout' });
    expect(api.taken()).toEqual([]);
    expect(errors).toEqual(['timeout']);
    api.onRules = undefined;
    await pass(SECOND);
    expect(await checkout()).toMatchObject({ freshness: 'live', error: null });
  });

  it('waits before it asks again when the process was too busy to read the answer', async () => {
    const api = createApi();
    let answer: (response: Response) => void = () => undefined;
    api.onRules = () => new Promise<Response>((resolve) => (answer = resolve));
    const { checkout, errors } = withKey(api);
    const before = checkout();
    await pass(10);
    sleep(5 * SECOND);
    answer(Response.json(envelope()));
    expect(await before).toMatchObject({ value: false, error: 'timeout' });
    expect(await checkout()).toMatchObject({ value: false, error: 'timeout' });
    expect(api.taken()).toEqual(['rules']);
    expect(errors).toEqual(['timeout']);
  });

  it('counts the token in the time that it waits, and cancels the request', async () => {
    const api = createApi();
    api.takesSecret = false;
    api.onToken = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return Response.json({ access_token: 'token', expires_in: 300 });
    };
    let signal: AbortSignal | undefined;
    api.onRules = (_headers, given) => {
      signal = given;
      return never();
    };
    const client = createFlags({ clientId: 'slow', clientSecret: 's', fetch: api.fetch, onError: () => undefined });
    const answer = vi.fn();
    void client.decide('new-checkout', false, ANN).then(answer);
    await pass(1_600);
    expect(signal?.aborted).toBe(false);
    await pass(400);
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ error: 'timeout' }));
    await pass(2_999);
    expect(signal?.aborted).toBe(false);
    await pass(1);
    expect(signal?.aborted).toBe(true);
  });

  it('has a configurable limit', async () => {
    const api = createApi();
    api.onRules = never;
    const { checkout } = withKey(api, { timeoutMs: 300 });
    const answer = vi.fn();
    void checkout().then(answer);
    await pass(300);
    expect(answer).toHaveBeenCalled();
  });

  it('makes one request for a burst, and waits longer after each failure', async () => {
    const api = createApi();
    api.onRules = () => problem(503);
    const { checkout, errors } = withKey(api);
    const burst = () => Promise.all(Array.from({ length: 200 }, checkout));
    await burst();
    expect(api.taken()).toEqual(['rules']);
    expect(errors).toHaveLength(1);
    for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60]) {
      sleep(seconds * SECOND - 1);
      await burst();
      expect(api.taken()).toEqual([]);
      sleep(1);
      await burst();
      expect(api.taken()).toEqual(['rules']);
    }
  });

  it('spreads the attempts of many processes', async () => {
    const api = createApi();
    api.onRules = () => problem(503);
    vi.mocked(Math.random).mockReturnValue(0);
    const { checkout } = withKey(api);
    await checkout();
    api.taken();
    sleep(499);
    await checkout();
    expect(api.taken()).toEqual([]);
    sleep(1);
    await checkout();
    expect(api.taken()).toEqual(['rules']);
  });

  it.each([
    ['20', 21],
    [new Date(START + 20 * SECOND).toUTCString(), 21],
    ['86400', 301],
    ['soon', 1],
    // The clock of the API is an hour ahead.
    [new Date(START + HOUR + 20 * SECOND).toUTCString(), 21, new Date(START + HOUR).toUTCString()],
  ])('waits as long as Retry-After %s says, within limits', async (value, seconds, date?: string) => {
    const api = createApi();
    api.onRules = () => problem(429, 'rate_limited', { 'retry-after': value, ...(date && { date }) });
    const { checkout } = withKey(api);
    await checkout();
    api.taken();
    sleep(seconds * SECOND - 1);
    await checkout();
    expect(api.taken()).toEqual([]);
    sleep(1);
    await checkout();
    expect(api.taken()).toEqual(['rules']);
  });

  it('honors Retry-After from a `fetch` whose body is a stream of Node.js', async () => {
    const api = createApi();
    api.onRules = () => {
      const response = problem(429, 'rate_limited', { 'retry-after': '20' });
      return Object.defineProperty(response, 'body', { value: new PassThrough() });
    };
    expect(await withKey(api).checkout()).toMatchObject({ error: 'rate_limited' });
  });

  it.each([
    ['breaks off', (controller: ReadableStreamDefaultController) => controller.error(new TypeError('terminated'))],
    ['never ends', () => undefined],
  ])('honors Retry-After when the body %s, and does not keep it', async (name, start) => {
    const cancel = vi.fn();
    const refuse = () =>
      new Response(new ReadableStream({ start, cancel }), { status: 503, headers: { 'retry-after': '20' } });
    const api = createApi();
    api.onRules = refuse;
    const functions = createFlags({
      clientId: `body ${name}`,
      clientSecret: 's',
      fetch: api.fetch,
      onError: () => undefined,
    });
    const clients = [withKey(api).checkout, () => functions.decide('new-checkout', false, ANN)];
    for (const checkout of clients) {
      expect(await checkout()).toMatchObject({ error: 'unavailable' });
      expect(api.taken()).toEqual(['rules']);
      sleep(20 * SECOND);
      await checkout();
      expect(api.taken()).toEqual([]);
      sleep(SECOND);
      await checkout();
      expect(api.taken()).toEqual(['rules']);
    }
    if (name === 'never ends') expect(cancel).toHaveBeenCalledTimes(4);
  });

  it('honors Retry-After of the token endpoint', async () => {
    const api = createApi();
    api.takesSecret = false;
    api.onToken = () => problem(429, undefined, { 'retry-after': '20' });
    const flags = createFlags({ clientId: 'limited', clientSecret: 's', fetch: api.fetch, onError: () => undefined });
    expect(await flags.decide('new-checkout', false, ANN)).toMatchObject({ error: 'rate_limited' });
    sleep(20 * SECOND);
    await flags.boolean('new-checkout', false, ANN);
    expect(api.taken()).toEqual(['refused', 'token']);
    sleep(SECOND);
    await flags.boolean('new-checkout', false, ANN);
    expect(api.taken()).toEqual(['token']);
  });

  it('says that the token endpoint answered when it sent no JSON', async () => {
    const api = createApi();
    api.takesSecret = false;
    api.onToken = () => new Response('<h1>Sign in</h1>', { headers: { 'content-type': 'text/html' } });
    const flags = createFlags({ clientId: 'proxy', clientSecret: 's', fetch: api.fetch, onError: () => undefined });
    expect(await flags.decide('new-checkout', false, ANN)).toMatchObject({ error: 'invalid_response' });
  });

  it('starts a new request when the process slept during the last one', async () => {
    const api = createApi();
    let answer: (response: Response) => void = () => undefined;
    api.onRules = () => new Promise<Response>((resolve) => (answer = resolve));
    const { checkout, errors } = withKey(api);
    const before = checkout();
    await pass(10);
    sleep(HOUR);
    api.onRules = undefined;
    api.publish({ revision: 5 });
    expect(await checkout()).toMatchObject({ value: true, revision: 5 });
    // What was on its way is ignored, although it is the first answer to its request. Whoever waited for it
    // has waited for longer than any call may, and has nothing to go by.
    answer(Response.json(envelope({ revision: 9 })));
    expect(await before).toMatchObject({ value: false, reason: 'unavailable' });
    await pass(0);
    expect(await checkout()).toMatchObject({ revision: 5, error: null });
    expect(errors).toEqual(['timeout']);
  });

  it('lets one caller give up without disturbing the others', async () => {
    const api = createApi();
    let answer: () => void = () => undefined;
    api.onRules = () => new Promise<undefined>((resolve) => (answer = () => resolve(undefined)));
    const { flags, checkout, errors } = withKey(api);
    const controller = new AbortController();
    const impatient = flags.decide('new-checkout', true, ANN, { signal: controller.signal });
    const patient = checkout();
    await pass(10);
    controller.abort();
    expect(await impatient).toMatchObject({ value: true, reason: 'unavailable', error: null });
    answer();
    expect(await patient).toMatchObject({ value: true, reason: 'allowed' });
    expect(api.taken()).toEqual(['rules']);
    expect(errors).toEqual([]);
    // A caller that has given up already starts nothing.
    sleep(HOUR);
    expect(await flags.boolean('new-checkout', false, ANN, { signal: controller.signal })).toBe(true);
    expect(api.taken()).toEqual([]);
  });
});

let functions = 0;
const functionFlags = (api: ReturnType<typeof createApi>) => {
  const flags = createFlags({
    clientId: `function-${++functions}`,
    clientSecret: 'secret',
    fetch: api.fetch,
    onError: () => undefined,
  });
  return () => flags.decide('new-checkout', false, ANN);
};

describe('the ID and secret of a Function', () => {
  it('get the rules without a token, however long it runs', async () => {
    const api = createApi();
    const sent = new Set<string | null>();
    api.onRules = (headers) => void sent.add(headers.get('authorization'));
    const checkout = functionFlags(api);
    expect(await checkout()).toMatchObject({ value: true, error: null });
    sleep(HOUR);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'live' });
    expect(api.taken()).toEqual(['rules', 'check']);
    expect([...sent]).toEqual([`Basic ${btoa(`function-${functions}:secret`)}`]);
  });

  it('end the access when the API refuses them', async () => {
    const api = createApi();
    const checkout = functionFlags(api);
    await checkout();
    api.onRules = () => new Response('unauthorized', { status: 401 });
    sleep(HOUR);
    expect(await checkout()).toMatchObject({ value: true, error: 'unavailable' });
    api.onRules = () => problem(401, 'invalid_client');
    sleep(HOUR);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable', error: 'invalid_client' });
    expect(api.taken()).not.toContain('token');
  });

  it('give way to a token when the API turns back to a version that wants one', async () => {
    const api = createApi();
    const checkout = functionFlags(api);
    await checkout();
    api.takesSecret = false;
    sleep(60 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'live', error: null });
    expect(api.taken()).toEqual(['rules', 'refused', 'token', 'check']);
  });
});

describe('tokens of a Function, for an API that wants them', () => {
  const createOldApi = () => Object.assign(createApi(), { takesSecret: false });

  it('are renewed when they end, and the rules stay', async () => {
    const api = createOldApi();
    const checkout = functionFlags(api);
    await checkout();
    expect(api.taken()).toEqual(['refused', 'token', 'rules']);
    sleep(60 * SECOND);
    await checkout();
    expect(api.taken()).toEqual(['check']);
    sleep(HOUR);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'live' });
    expect(api.taken()).toEqual(['token', 'check']);
    api.onToken = () => problem(503);
    sleep(HOUR);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale', error: 'unavailable' });
  });

  it.each([
    [401, 'expired_token'],
    [401, 'invalid_token'],
    [403, 'insufficient_scope'],
  ])('are renewed once after %i %s', async (status, code) => {
    const api = createOldApi();
    const checkout = functionFlags(api);
    await checkout();
    expect(api.taken()).toEqual(['refused', 'token', 'rules']);
    api.onRules = (headers) => (headers.get('authorization') === 'Bearer token-1' ? problem(status, code) : undefined);
    sleep(60 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'live', error: null });
    expect(api.taken()).toEqual(['check', 'token', 'check']);

    // The API refuses every token. That is no proof that the access ended.
    api.onRules = () => problem(status, code);
    sleep(60 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale', error: code });
    expect(api.taken()).toEqual(['check', 'token', 'check']);
  });

  it('end the access when the credential is refused, and only then', async () => {
    const api = createOldApi();
    const checkout = functionFlags(api);
    await checkout();
    api.onToken = () => new Response('unauthorized', { status: 401 });
    sleep(HOUR);
    expect(await checkout()).toMatchObject({ value: true, error: 'unavailable' });
    api.onToken = () => Response.json({ error: 'invalid_client' }, { status: 401 });
    sleep(HOUR);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable', error: 'invalid_client' });
  });

  it('are not used when the answer has none', async () => {
    const api = createOldApi();
    api.onToken = () => Response.json({});
    expect(await functionFlags(api)()).toMatchObject({ value: false, error: 'invalid_response' });
  });
});

describe('when the access ends', () => {
  it.each([
    [401, 'invalid_key'],
    [401, 'expired_key'],
    [401, 'revoked_key'],
    [403, 'access_not_granted'],
    [404, 'environment_not_found'],
  ])('drops the rules after %i %s, also the pinned ones', async (status, code) => {
    const api = createApi();
    const { flags, checkout, errors } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    expect(await pinned.boolean('new-checkout', false)).toBe(true);
    api.onRules = () => problem(status, code);
    sleep(15 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable', revision: null, error: code });
    expect(await pinned.decide('new-checkout', false)).toMatchObject({ value: false, reason: 'unavailable' });

    // An outage does not bring them back.
    api.onRules = () => problem(503);
    sleep(2 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable' });
    // The access can be given again without a deployment. The whole rules are needed then.
    api.onRules = undefined;
    api.taken();
    sleep(5 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, error: null });
    expect(api.taken()).toEqual(['rules']);
    expect(errors).toEqual([code, 'unavailable']);
  });

  it('stops with the key, even when nobody can be asked', async () => {
    const api = createApi({ expiresAt: START + HOUR });
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    api.onRules = () => problem(503);
    sleep(HOUR - 1);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'stale' });
    sleep(1);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable' });
    expect(await pinned.boolean('new-checkout', false)).toBe(false);
    // Setting the clock back does not help.
    vi.setSystemTime(START + 30 * SECOND);
    await pass(HOUR);
    vi.setSystemTime(START + HOUR - 30 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable' });
  });

  it('does not ask for each decision when only this clock says that the key ended', async () => {
    const api = createApi({ expiresAt: START + 30 * SECOND });
    const { checkout } = withKey(api);
    await checkout();
    sleep(40 * SECOND);
    api.taken();
    for (let decision = 0; decision < 3; decision++) {
      expect(await checkout()).toMatchObject({ value: false, error: 'expired_key' });
    }
    expect(api.taken()).toEqual(['check']);
  });

  it('lets a Function read without an end', async () => {
    const api = createApi({ expiresAt: null });
    const flags = createFlags({ clientId: 'endless', clientSecret: 's', fetch: api.fetch });
    expect(await flags.boolean('new-checkout', false, ANN)).toBe(true);
  });

  it('follows an earlier end of the same key', async () => {
    const api = createApi({ expiresAt: START + 10 * HOUR });
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    api.publish({ expiresAt: START + HOUR });
    sleep(60 * SECOND);
    await checkout();
    expect(await pinned.boolean('new-checkout', false)).toBe(true);
    api.onRules = () => problem(503);
    sleep(HOUR);
    expect(await pinned.boolean('new-checkout', false)).toBe(false);
  });

  it('never starts a test grant again when the clock is corrected', async () => {
    const api = createApi({ allow: [], grant: { unitId: 'ann', expiresAt: START + 10 * SECOND } });
    const { checkout } = withKey(api);
    expect(await checkout()).toMatchObject({ reason: 'test_grant' });
    await pass(11 * SECOND);
    expect(await checkout()).toMatchObject({ reason: 'default' });
    await pass(5 * SECOND);
    vi.setSystemTime(START + 8 * SECOND);
    api.taken();
    expect(await checkout()).toMatchObject({ reason: 'default', freshness: 'live' });
    expect(api.taken()).toEqual(['check']);
  });

  /** Answers with a time of its own. */
  const withTime = (api: ReturnType<typeof createApi>) => {
    const answer = api.serve;
    const clock = { now: START };
    api.serve = (headers) => {
      const response = answer(headers);
      response.headers.set('date', new Date(clock.now).toUTCString());
      return response;
    };
    return clock;
  };

  it('ends a key on time when the clock is a little slow', async () => {
    const api = createApi({ expiresAt: START + 14 * SECOND });
    withTime(api).now += 8 * SECOND;
    const { checkout } = withKey(api);
    expect(await checkout()).toMatchObject({ value: true });
    // The time in the answer has no fractions, so the last second is not certain.
    sleep(5 * SECOND - 1);
    expect(await checkout()).toMatchObject({ value: true });
    sleep(1);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable' });
  });

  it('counts the time that an answer was on its way', async () => {
    const api = createApi({ expiresAt: START + 10 * SECOND });
    withTime(api).now += 8 * SECOND;
    const { checkout } = withKey(api);
    api.onRules = async (headers) => {
      // It says 8, and arrives at 9.5.
      const answer = api.serve(headers);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return answer;
    };
    const decision = checkout();
    await pass(1_500);
    expect(await decision).toMatchObject({ value: false, error: 'expired_key' });
  });

  it('never starts a test grant again when the clock goes far back and no answer says the time', async () => {
    const api = createApi({ allow: [], grant: { unitId: 'ann', expiresAt: START + 10 * SECOND } });
    const { checkout } = withKey(api);
    expect(await checkout()).toMatchObject({ reason: 'test_grant' });
    await pass(11 * SECOND);
    expect(await checkout()).toMatchObject({ reason: 'default' });
    api.taken();
    vi.setSystemTime(START - HOUR);
    expect(await checkout()).toMatchObject({ reason: 'default', freshness: 'live' });
    expect(api.taken()).toEqual(['check']);
  });

  it('takes no time from an answer that it refuses', async () => {
    const api = createApi({ revision: 5, expiresAt: START + 60 * SECOND });
    withTime(api);
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    api.publish({ revision: 4, expiresAt: START + 60 * SECOND });
    sleep(120 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable', error: 'outdated_response' });
    expect(await pinned.boolean('new-checkout', false)).toBe(false);
  });

  it('goes by the time of the API where the clock is wrong', async () => {
    const api = createApi({ allow: [], grant: { unitId: 'ann', expiresAt: START + 40 * SECOND } });
    const time = withTime(api);
    const { checkout } = withKey(api);
    vi.setSystemTime(START - 30 * 24 * HOUR);
    expect(await checkout()).toMatchObject({ reason: 'test_grant' });
    // It jumps ahead, and nobody can use the grant or the key before the API says what time it is.
    vi.setSystemTime(START + 365 * 24 * HOUR);
    time.now += 30 * SECOND;
    expect(await checkout()).toMatchObject({ reason: 'test_grant', freshness: 'live', error: null });
    await pass(10 * SECOND);
    expect(await checkout()).toMatchObject({ reason: 'default' });
  });

  it('ends a test grant on time', async () => {
    const api = createApi({ allow: [], grant: { unitId: 'ann', expiresAt: START + 10 * SECOND } });
    const { checkout } = withKey(api);
    sleep(9_999);
    expect(await checkout()).toMatchObject({ value: true, reason: 'test_grant' });
    sleep(1);
    expect(await checkout()).toMatchObject({ value: false, reason: 'default' });
    expect(api.taken()).toEqual(['rules']);
  });
});

describe('numbers and JSON', () => {
  const search = { engine: 'fast', limit: 20 };
  /** Rules of version 2, or what the API makes of them for a reader of version 1. */
  const answer = (version: 1 | 2, revision = 1, pageSize = 250) => {
    const body = envelope({ revision });
    const snapshot = JSON.parse(body.snapshot) as { flags: Array<Record<string, unknown>> };
    const more = [
      { id: 'flag-8', key: 'page-size', type: 'number', on: pageSize, off: 10 },
      { id: 'flag-9', key: 'search', type: 'json', on: search, off: {} },
    ].map(({ on, off, ...flag }) => ({
      ...snapshot.flags[0],
      ...flag,
      variations: [
        { id: 'on', value: on },
        { id: 'off', value: off },
      ],
    }));
    const flags = version === 1 ? snapshot.flags : [...snapshot.flags, ...more];
    const text = JSON.stringify({ ...snapshot, version, flags });
    const digest = createHash('sha256').update(text).digest('hex');
    return Response.json({ ...body, version, snapshot: text, digest }, { headers: { etag: `"${digest}.1"` } });
  };
  const asked = (api: ReturnType<typeof createApi>) =>
    api.fetch.mock.calls.splice(0).map(([url]) => new URL(String(url)).search);

  it('returns them with the type of the fallback', async () => {
    const api = createApi();
    api.onRules = () => answer(2);
    const { flags, errors } = withKey(api);
    expect(await flags.number('page-size', 0, ANN)).toBe(250);
    expect(await flags.json('search', { limit: 1 }, ANN)).toEqual(search);
    class Defaults {
      get limit() {
        return 1;
      }
    }
    const hidden = Object.defineProperty({ limit: 1 }, 'limit', { enumerable: false });
    for (const fallback of [new Defaults(), hidden, { [Symbol('limit')]: 1 }]) {
      expect(await flags.json('search', fallback, ANN)).toBe(fallback);
    }
    expect(await flags.decide('search', { limit: '1' }, ANN)).toMatchObject({
      value: { limit: '1' },
      reason: 'type_mismatch',
    });
    expect(await flags.boolean('new-checkout', false, ANN)).toBe(true);
    expect(errors).toEqual([]);
  });

  it('passes them to a browser', async () => {
    const api = createApi();
    api.onRules = () => answer(2);
    const { onError } = withKey(api);
    const flags = createFlags({
      ...{ key: 'gdnet_flags_browser', fetch: api.fetch, onError },
      clientFlags: { 'page-size': 5, search: { engine: '' } },
    });
    expect(await (await flags.forRequest(ANN)).forClient()).toEqual({ 'page-size': 250, search });
  });

  it('gives every request its own fallbacks', async () => {
    const api = createApi();
    api.onRules = () => problem(503, 'temporarily_unavailable');
    const { onError } = withKey(api);
    const search = { limit: 1, tags: [{ name: 'a' }] };
    const flags = createFlags({
      ...{ key: 'gdnet_flags_browser', fetch: api.fetch, onError },
      clientFlags: { search },
    });
    search.limit = 2;
    search.tags[0].name = 'b';
    const values = await (await flags.forRequest(ANN)).forClient();
    expect(values).toEqual({ search: { limit: 1, tags: [{ name: 'a' }] } });
    expect([values.search, values.search.tags, values.search.tags[0]].every(Object.isFrozen)).toBe(true);
  });

  it.each([[[]], [null], [Number.NaN], [{ since: new Date() }], [{ weights: [Number.POSITIVE_INFINITY] }]])(
    'refuses %s as a fallback for a browser',
    (value) => {
      expect(() => createFlags({ clientFlags: { search: value as object } })).toThrow(/JSON object/);
    }
  );

  it('refuses another text of a version that it has seen, also after the other version', async () => {
    const api = createApi();
    api.onRules = () => answer(2);
    const { flags } = withKey(api);
    const pageSize = () => flags.decide('page-size', 5, ANN);
    expect(await pageSize()).toMatchObject({ value: 250 });
    api.onRules = () => answer(1);
    sleep(15 * SECOND);
    expect(await pageSize()).toMatchObject({ value: 5, reason: 'unknown_flag', error: null });
    api.onRules = () => answer(2, 1, 300);
    sleep(15 * SECOND);
    expect(await pageSize()).toMatchObject({ value: 5, error: 'outdated_response' });
    api.onRules = () => answer(2, 2, 300);
    sleep(15 * SECOND);
    expect(await pageSize()).toMatchObject({ value: 300, revision: 2, error: null });
  });

  it('does not let version 1 confirm rules of version 2', async () => {
    const api = createApi();
    api.onRules = () => answer(2);
    const { flags } = withKey(api);
    await flags.number('page-size', 5, ANN);
    const tags: Array<string | null> = [];
    api.onRules = (headers) => {
      tags.push(headers.get('if-none-match'));
      return asked(api).at(-1) === '?version=1' ? answer(1) : problem(400, 'unsupported_version');
    };
    sleep(15 * SECOND);
    await flags.number('page-size', 5, ANN);
    sleep(15 * SECOND);
    await flags.number('page-size', 5, ANN);
    expect(tags.map((tag) => tag !== null)).toEqual([true, false, true, true]);
  });

  it('goes on with the other flags when the API has only version 1', async () => {
    const api = createApi();
    const old = () => (asked(api).at(-1) === '?version=1' ? answer(1) : problem(400, 'unsupported_version'));
    api.onRules = old;
    const { flags, errors, checkout } = withKey(api);
    expect(await checkout()).toMatchObject({ value: true, freshness: 'live', error: null });
    expect(await flags.decide('page-size', 5, ANN)).toMatchObject({ value: 5, reason: 'unknown_flag' });
    expect(api.taken()).toEqual(['rules', 'rules']);

    // The API gets version 2, without a new publication, and goes back.
    api.onRules = () => answer(2);
    sleep(15 * SECOND);
    expect(await flags.decide('page-size', 5, ANN)).toMatchObject({ value: 250, revision: 1, error: null });
    api.onRules = old;
    sleep(15 * SECOND);
    expect(await flags.decide('page-size', 5, ANN)).toMatchObject({ value: 5, reason: 'unknown_flag', error: null });
    expect(await checkout()).toMatchObject({ value: true, freshness: 'live' });
    expect(errors).toEqual([]);
  });

  it('ignores version 2 as an answer to a question for version 1', async () => {
    const api = createApi();
    api.onRules = () => (asked(api).at(-1) === '?version=1' ? answer(2) : problem(400, 'unsupported_version'));
    expect(await withKey(api).checkout()).toMatchObject({ value: false, error: 'invalid_response' });
  });
});

describe('answers that do not fit', () => {
  const changed = (change: (body: ReturnType<typeof envelope>) => object | string) => () =>
    new Response(
      ((value) => (typeof value === 'string' ? value : JSON.stringify(value)))(change(envelope({ revision: 2 }))),
      {
        headers: { etag: '"other"' },
      }
    );

  it.each<[string, () => Response]>([
    ['another digest', changed((body) => ({ ...body, digest: 'f'.repeat(64) }))],
    ['a changed text', changed((body) => ({ ...body, snapshot: body.snapshot.replace('ann', 'bob') }))],
    ['another revision than its text', changed((body) => ({ ...body, revision: 3 }))],
    ['rules without a publication', changed(() => ({ ...envelope({ revision: 1 }), revision: 0 }))],
    ['another epoch than its text', changed((body) => ({ ...body, epoch: 3 }))],
    ['the text of another environment', changed((body) => ({ ...body, environmentId: 'env-2' }))],
    ['another environment', changed(() => envelope({ revision: 2, environmentId: 'env-2' }))],
    ['another version', changed((body) => ({ ...body, version: 2 }))],
    ['a bad end', changed((body) => ({ ...body, expiresAt: 'soon' }))],
    ['an end without a time', changed((body) => ({ ...body, expiresAt: '2099' }))],
    ['an end that is no day', changed((body) => ({ ...body, expiresAt: '2027-02-30T00:00:00.000Z' }))],
    ['a number as the end', changed((body) => ({ ...body, expiresAt: START + HOUR }))],
    ['no end', changed(({ expiresAt: _, ...body }) => body)],
    ['a key without an end', changed((body) => ({ ...body, expiresAt: null }))],
    ['no organization', changed(({ organizationId: _, ...body }) => body)],
    ['half of the text', changed((body) => JSON.stringify(body).slice(0, 200))],
    ['a list', changed(() => [])],
    [
      'rules that cannot be read',
      changed((body) => {
        const snapshot = '{"version":1}';
        return { ...body, snapshot, digest: createHash('sha256').update(snapshot).digest('hex') };
      }),
    ],
    ['304 for other rules', () => new Response(null, { status: 304, headers: { etag: '"other"' } })],
    ['304 without a tag', () => new Response(null, { status: 304 })],
  ])('ignores %s', async (_name, answer) => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    api.onRules = answer;
    sleep(60 * SECOND);
    expect(await checkout()).toMatchObject({
      value: true,
      revision: 1,
      freshness: 'stale',
      error: 'invalid_response',
    });
    api.onRules = undefined;
    sleep(2 * SECOND);
    expect(await checkout()).toMatchObject({ revision: 1, freshness: 'live', error: null });
  });

  it('never confirms rules with the tag of others', async () => {
    const api = createApi();
    const { checkout } = withKey(api);
    const other = tagOf(envelope({ revision: 2 }));
    api.onRules = () => Response.json(envelope(), { headers: { etag: other } });
    expect(await checkout()).toMatchObject({ value: true, revision: 1, error: null });
    api.onRules = undefined;
    api.publish({ revision: 2, allow: [] });
    sleep(15 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, revision: 2 });
    expect(api.taken()).toEqual(['rules', 'rules']);
  });

  it.each<[string, Rules]>([
    ['a lower revision', { epoch: 2, revision: 4 }],
    ['a lower epoch', { epoch: 1, revision: 9 }],
    ['other rules with the same numbers', { epoch: 2, revision: 5, allow: ['bob'] }],
  ])('ignores %s, also after the access ended', async (_name, older) => {
    const api = createApi({ epoch: 2, revision: 5 });
    const { checkout } = withKey(api);
    await checkout();
    api.publish(older);
    sleep(60 * SECOND);
    expect(await checkout()).toMatchObject({
      value: true,
      revision: 5,
      freshness: 'stale',
      error: 'outdated_response',
    });

    api.onRules = () => problem(401, 'revoked_key');
    sleep(2 * SECOND);
    await checkout();
    api.onRules = undefined;
    sleep(5 * SECOND);
    expect(await checkout()).toMatchObject({ reason: 'unavailable', error: 'outdated_response' });
    api.publish({ epoch: 3, revision: 6 });
    sleep(9 * SECOND);
    expect(await checkout()).toMatchObject({ value: true, revision: 6, error: null });
  });

  it('takes the rules of a new organization, and ends the ones of the former', async () => {
    const api = createApi({ epoch: 9, revision: 9 });
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    api.publish({ epoch: 1, revision: 1, organizationId: 'org-2', allow: [] });
    sleep(60 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, reason: 'default', revision: 1, error: null });
    expect(await pinned.decide('new-checkout', false)).toMatchObject({ reason: 'unavailable' });
  });

  it('notices a revocation that comes after the request was given up', async () => {
    const api = createApi();
    const { flags, checkout } = withKey(api);
    const pinned = await flags.forRequest(ANN);
    const late: ((response: Response) => void)[] = [];
    api.onRules = () => new Promise<Response>((resolve) => void late.push(resolve));
    sleep(60 * SECOND);
    void checkout();
    await pass(5_000);
    expect(await pinned.boolean('new-checkout', false)).toBe(true);
    late[0](problem(401, 'revoked_key'));
    await pass(0);
    expect(await pinned.decide('new-checkout', false)).toMatchObject({ value: false, error: 'revoked_key' });
    expect(await checkout()).toMatchObject({ value: false, error: 'revoked_key' });

    // A newer request knows better.
    await pass(2_000);
    void checkout();
    await pass(5_000);
    api.onRules = undefined;
    await pass(4_000);
    expect(await checkout()).toMatchObject({ value: true, error: null });
    late[1](problem(401, 'revoked_key'));
    await pass(0);
    expect(await checkout()).toMatchObject({ value: true, error: null });
  });

  it.each([
    ['a 304', false],
    ['new rules', true],
  ])('lets a late revocation win over %s on the way, and asks again at once', async (_name, isNew) => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    const late: ((response: Response | undefined) => void)[] = [];
    api.onRules = () => new Promise<Response | undefined>((resolve) => void late.push(resolve));
    sleep(60 * SECOND);
    void checkout();
    await pass(7_000);
    const waiting = checkout();
    await pass(10);
    late[0](problem(401, 'revoked_key'));
    await pass(0);
    if (isNew) api.publish({ revision: 2 });
    late[1](undefined);
    expect(await waiting).toMatchObject({ value: false, error: 'revoked_key' });
    api.onRules = undefined;
    expect(await checkout()).toMatchObject({ value: true, error: null });
  });

  it('ignores a late 304 after a revocation', async () => {
    const api = createApi();
    const { checkout } = withKey(api);
    await checkout();
    let late: () => void = () => undefined;
    api.onRules = () => new Promise<undefined>((resolve) => (late = () => resolve(undefined)));
    sleep(60 * SECOND);
    const slow = checkout();
    await pass(2_000);
    expect(await slow).toMatchObject({ value: true, error: 'timeout' });
    api.onRules = () => problem(401, 'revoked_key');
    sleep(4 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, error: 'revoked_key' });
    late();
    await pass(0);
    expect(await checkout()).toMatchObject({ value: false, reason: 'unavailable', error: 'revoked_key' });
  });
});

describe('forRequest', () => {
  it('keeps one revision for all decisions of a request', async () => {
    const api = createApi();
    const { flags, checkout } = withKey(api);
    const request = await flags.forRequest(ANN);
    api.publish({ revision: 2, allow: [] });
    sleep(60 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, revision: 2 });
    expect(await request.decide('new-checkout', false)).toMatchObject({ value: true, revision: 1, freshness: 'stale' });
    expect(await request.string('theme', 'light')).toBe('dark');
    // A context of its own replaces the one of the request.
    expect(await request.boolean('new-checkout', true, { units: { user: 'bob' } })).toBe(false);
    sleep(24 * HOUR);
    expect(await request.decide('new-checkout', false)).toMatchObject({ reason: 'unavailable' });
  });

  it('knows when a later refresh failed', async () => {
    const api = createApi();
    const { flags, checkout } = withKey(api);
    const request = await flags.forRequest(ANN);
    expect(await request.decide('new-checkout', false)).toMatchObject({ freshness: 'live', error: null });
    api.onRules = () => problem(503);
    sleep(20 * SECOND);
    await checkout();
    const failed = { value: true, freshness: 'stale', error: 'unavailable' };
    expect(await request.decide('new-checkout', false)).toMatchObject(failed);
  });

  it('stays with the fallbacks when there were no rules', async () => {
    const api = createApi();
    api.onRules = () => problem(503);
    const { flags, checkout } = withKey(api);
    const request = await flags.forRequest(ANN);
    api.onRules = undefined;
    sleep(2 * SECOND);
    expect(await checkout()).toMatchObject({ value: true });
    expect(await request.decide('new-checkout', false)).toMatchObject({ value: false, error: 'unavailable' });
  });
});

describe('reporting', () => {
  it('logs a problem once until it is over, without the credential', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const api = createApi();
    const { checkout } = withKey(api, { key: 'gdflag_private', onError: undefined });
    api.onRules = () => problem(503);
    for (let attempt = 0; attempt < 3; attempt++) {
      await checkout();
      sleep(60 * SECOND);
    }
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatch(/could not answer \(HTTP 503\)/);
    expect(warn.mock.calls[0][0]).not.toContain('gdflag_private');
    api.onRules = undefined;
    await checkout();
    api.onRules = () => problem(503);
    sleep(60 * SECOND);
    await checkout();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('logs two problems that alternate once each', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const api = createApi();
    const { checkout } = withKey(api, { onError: undefined });
    for (const status of [503, 429, 503, 429]) {
      api.onRules = () => problem(status);
      await checkout();
      sleep(60 * SECOND);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('mine');
      },
    ],
    ['rejects', () => Promise.reject(new Error('mine'))],
  ])('is not disturbed by a handler that %s', async (_name, onError) => {
    const api = createApi();
    api.onRules = () => problem(503);
    const { checkout } = withKey(api, { onError: onError as () => void });
    expect(await checkout()).toMatchObject({ value: false, error: 'unavailable' });
  });

  it('tells every client about a failure that they share', async () => {
    const api = createApi();
    api.onRules = () => problem(503);
    const [a, b] = [withKey(api, { key: 'gdflag_shared' }), withKey(api, { key: 'gdflag_shared' })];
    await Promise.all([a.checkout(), a.checkout(), b.checkout()]);
    expect([a.errors, b.errors]).toEqual([['unavailable'], ['unavailable']]);
    expect(a.onError.mock.calls[0][0]).toMatchObject({ name: 'FlagsError', code: 'unavailable', status: 503 });
  });
});

describe('in a browser', () => {
  it('says that it does not work there', async () => {
    const browser = await import('./browser');
    expect(browser.createFlags).toThrow(/only on a server/);
    vi.stubGlobal('document', {});
    expect(() => createFlags()).not.toThrow();
    vi.stubGlobal('process', undefined);
    expect(() => createFlags()).toThrow(/only on a server/);
  });
});

describe('values for a browser', () => {
  const clientFlags = { 'new-checkout': false, theme: 'plain' };

  it('has the values of the listed flags and nothing else', async () => {
    const { flags } = withKey(createApi(), { clientFlags });
    const request = await flags.forRequest(ANN);
    const values = await request.forClient();
    expect(values).toEqual({ 'new-checkout': true, theme: 'dark' });
    // Frameworks only pass on plain objects.
    expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
    expect(await (await flags.forRequest({ units: { user: 'ben' } })).forClient()).toEqual({
      'new-checkout': false,
      theme: 'light',
    });
  });

  it('takes no flag that is added to the list later, and none without a list', async () => {
    const listed: Record<string, boolean | string> = { ...clientFlags };
    const { flags } = withKey(createApi(), { clientFlags: listed });
    listed.beta = false;
    expect(await (await flags.forRequest(ANN)).forClient()).toEqual({ 'new-checkout': true, theme: 'dark' });
    expect(await (await withKey(createApi()).flags.forRequest(ANN)).forClient()).toEqual({});
  });

  it('keeps the rules of the request, also when somebody publishes meanwhile', async () => {
    const api = createApi();
    const { flags, checkout } = withKey(api, { clientFlags });
    const request = await flags.forRequest(ANN);
    api.publish({ revision: 2, allow: [] });
    sleep(15 * SECOND);
    expect(await checkout()).toMatchObject({ value: false, revision: 2 });
    expect(await request.forClient()).toEqual({ 'new-checkout': true, theme: 'dark' });
  });

  it('has the fallbacks without rules and for a flag of another type', async () => {
    const api = createApi();
    api.onRules = () => problem(503);
    const { flags } = withKey(api, { clientFlags });
    expect(await (await flags.forRequest(ANN)).forClient()).toEqual(clientFlags);
    const wrong = withKey(createApi(), { clientFlags: { theme: false, 'no-such-flag': 'none' } });
    expect(await (await wrong.flags.forRequest(ANN)).forClient()).toEqual({ theme: false, 'no-such-flag': 'none' });
  });

  it('needs fallbacks that a flag can have', () => {
    for (const fallback of [undefined, null, ['light'], () => 'light']) {
      // A caller without types.
      const listed = { theme: fallback } as unknown as Record<string, string>;
      expect(() => createFlags({ clientFlags: listed })).toThrow('The fallback of "theme" in `clientFlags`');
    }
  });
});
