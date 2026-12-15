import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getRuntimeCacheTagExpiration,
  getRuntimeCacheTagState,
  readRuntimeCache,
  readRuntimeCacheWithTagState,
  resetRuntimeCacheClientForTests,
  revalidateRuntimeCacheTags,
  writeRuntimeCache,
} from './nextjs-runtime-cache-client';

const tokenResponse = (token = 'token-1', expiresIn = 300) =>
  new Response(JSON.stringify({ access_token: token, expires_in: expiresIn }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('nextjs runtime cache client', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetRuntimeCacheClientForTests();
    process.env.GIGADRIVE_CLIENT_ID = 'client-id';
    process.env.GIGADRIVE_CLIENT_SECRET = 'client-secret';
    process.env.GIGADRIVE_DEPLOYMENT_ID = 'deployment-1';
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GIGADRIVE_CLIENT_ID;
    delete process.env.GIGADRIVE_CLIENT_SECRET;
    delete process.env.GIGADRIVE_DEPLOYMENT_ID;
    delete process.env.GIGADRIVE_NEXT_BUILD;
  });

  it('authenticates with workload credentials and reuses the cached token', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ value: { hello: 'world' } }))
      .mockResolvedValueOnce(jsonResponse({ value: { second: true } }));

    await expect(readRuntimeCache('incremental', 'key-1')).resolves.toEqual({ hello: 'world' });
    await expect(readRuntimeCache('incremental', 'key-2')).resolves.toEqual({ second: true });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe('https://api.gigadrive.network/oauth2/token');
    expect(new Headers(tokenInit.headers).get('authorization')).toBe(
      `Basic ${Buffer.from('client-id:client-secret').toString('base64')}`
    );
    const [entryUrl, entryInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(entryUrl).toBe('https://api.gigadrive.network/internal/runtime-cache/v1/entries/incremental/key-1');
    expect(new Headers(entryInit.headers).get('authorization')).toBe('Bearer token-1');
    expect(new Headers(entryInit.headers).get('x-gigadrive-deployment-id')).toBe('deployment-1');
  });

  it('refreshes the token once when the API rejects it', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse('stale-token'))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(tokenResponse('fresh-token'))
      .mockResolvedValueOnce(jsonResponse({ value: 'ok' }));

    await expect(readRuntimeCache('incremental', 'key')).resolves.toBe('ok');

    const retryInit = fetchMock.mock.calls[3][1] as RequestInit;
    expect(new Headers(retryInit.headers).get('authorization')).toBe('Bearer fresh-token');
  });

  it('retries transient server errors and surfaces persistent write failures', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));

    await expect(writeRuntimeCache('incremental', 'key', { a: 1 })).rejects.toThrow(
      'Gigadrive runtime cache write failed with status 503'
    );
    // One token request plus the initial attempt and two retries.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('round-trips binary values through the base64 envelope', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(jsonResponse({}));
    const bytes = new Uint8Array([1, 2, 3]);

    await writeRuntimeCache('incremental', 'binary', { body: bytes, nested: [{ buffer: bytes.buffer }] }, ['tag-1']);

    const writeInit = fetchMock.mock.calls[1][1] as RequestInit;
    const payload = JSON.parse(String(writeInit.body)) as { value: unknown; tags: string[] };
    expect(payload.tags).toEqual(['tag-1']);
    expect(payload.value).toEqual({
      body: { __gigadriveType: 'bytes', value: Buffer.from(bytes).toString('base64') },
      nested: [{ buffer: { __gigadriveType: 'bytes', value: Buffer.from(bytes).toString('base64') } }],
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ value: payload.value }));
    const decoded = (await readRuntimeCache('incremental', 'binary')) as {
      body: Buffer;
      nested: [{ buffer: Buffer }];
    };
    expect(Buffer.from(decoded.body)).toEqual(Buffer.from(bytes));
    expect(Buffer.from(decoded.nested[0].buffer)).toEqual(Buffer.from(bytes));
  });

  // Next stores App Router RSC segment payloads as a `Map<string, Buffer>`.
  // `Object.entries` on a Map is empty, so without an explicit branch the whole
  // map serialized to `{}` and every prefetched segment was lost on read.
  it('round-trips RSC segment maps instead of flattening them to an empty object', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(jsonResponse({}));
    const segment = new Uint8Array([9, 8, 7]);
    const segmentData = new Map([['/_tree', segment]]);

    await writeRuntimeCache('incremental', 'segments', { value: { segmentData } });

    const writeInit = fetchMock.mock.calls[1][1] as RequestInit;
    const payload = JSON.parse(String(writeInit.body)) as { value: { value: { segmentData: unknown } } };
    expect(payload.value.value.segmentData).toEqual({
      __gigadriveType: 'map',
      value: [['/_tree', { __gigadriveType: 'bytes', value: Buffer.from(segment).toString('base64') }]],
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ value: payload.value }));
    const decoded = (await readRuntimeCache('incremental', 'segments')) as {
      value: { segmentData: Map<string, Buffer> };
    };
    expect(decoded.value.segmentData).toBeInstanceOf(Map);
    expect(Buffer.from(decoded.value.segmentData.get('/_tree') as Buffer)).toEqual(Buffer.from(segment));
  });

  it('rejects circular cache values instead of hanging', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse());
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(writeRuntimeCache('incremental', 'circular', circular)).rejects.toThrow(
      'Next.js cache entry contains a circular value'
    );
  });

  it('fails fast when workload credentials are missing', async () => {
    delete process.env.GIGADRIVE_CLIENT_ID;

    await expect(revalidateRuntimeCacheTags('incremental', ['tag'])).rejects.toThrow(
      'Gigadrive workload credentials are unavailable'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('combined entry and tag-state reads', () => {
    const sentHeaders = () => new Headers((fetchMock.mock.calls[1][1] as RequestInit).headers);

    it('sends the soft tags once and returns the tag state answered with the entry', async () => {
      fetchMock
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({ value: { hello: 'world' }, tagState: { stale: 5, expired: 3 } }));

      const read = await readRuntimeCacheWithTagState('component', 'key', ['_N_T_/layout', '_N_T_/blog', '_N_T_/blog']);

      expect(read).toEqual({ value: { hello: 'world' }, tagState: { stale: 5, expired: 3 } });
      expect(sentHeaders().get('x-gigadrive-cache-soft-tags')).toBe('["_N_T_/layout","_N_T_/blog"]');
    });

    it('escapes non-ASCII tags so the header stays valid and decodes to the same tags', async () => {
      fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(jsonResponse({ value: 1 }));

      await readRuntimeCacheWithTagState('component', 'key', ['_N_T_/tags/café', '_N_T_/タグ']);

      const header = sentHeaders().get('x-gigadrive-cache-soft-tags') ?? '';
      expect(header).toMatch(/^[\x20-\x7e]+$/);
      expect(JSON.parse(header)).toEqual(['_N_T_/tags/café', '_N_T_/タグ']);
    });

    it('returns the entry without a tag state when the API answers the entry alone', async () => {
      fetchMock
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({ value: { hello: 'world' } }));

      await expect(readRuntimeCacheWithTagState('component', 'key', [])).resolves.toEqual({
        value: { hello: 'world' },
      });
    });

    it.each([
      ['more than 128 soft tags', Array.from({ length: 129 }, (_, index) => `tag-${String(index)}`)],
      ['a soft tag over 256 characters', ['x'.repeat(257)]],
      [
        'soft tags too long for one header',
        Array.from({ length: 20 }, (_, index) => `${String(index)}${'x'.repeat(250)}`),
      ],
    ])('reads the entry alone for %s, which the API would refuse', async (_name, softTags) => {
      fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(jsonResponse({ value: 1 }));

      await expect(readRuntimeCacheWithTagState('component', 'key', softTags)).resolves.toEqual({ value: 1 });
      expect(sentHeaders().has('x-gigadrive-cache-soft-tags')).toBe(false);
    });

    it('treats a stored value that fails to decode as a miss, on both read paths', async () => {
      const malformed = { value: { __gigadriveType: 'map', value: [null] } };
      fetchMock
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse(malformed))
        .mockResolvedValueOnce(jsonResponse(malformed));

      await expect(readRuntimeCache('component', 'key')).resolves.toBeUndefined();
      await expect(readRuntimeCacheWithTagState('component', 'key', [])).resolves.toBeUndefined();
    });

    it('treats a miss or a transport error as no entry', async () => {
      fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, 404));
      await expect(readRuntimeCacheWithTagState('component', 'key', [])).resolves.toBeUndefined();

      fetchMock.mockRejectedValue(new Error('network down'));
      await expect(readRuntimeCacheWithTagState('component', 'key', [])).resolves.toBeUndefined();
    });
  });

  describe('tag lookups', () => {
    const UNKNOWN = Number.MAX_SAFE_INTEGER;

    // A server error is retried twice before the client gives up on it.
    const failures: [string, () => void][] = [
      ['a persistent 5xx', () => fetchMock.mockResolvedValue(jsonResponse({ error: 'unavailable' }, 503))],
      ['a 403', () => fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'forbidden' }, 403))],
      ['a thrown fetch', () => fetchMock.mockRejectedValue(new Error('network down'))],
      ['a body that is not JSON', () => fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 200 }))],
    ];

    it.each(failures)('reads tag state as invalidated after %s', async (_name, fail) => {
      fetchMock.mockResolvedValueOnce(tokenResponse());
      fail();

      await expect(getRuntimeCacheTagState('incremental', ['tag'])).resolves.toEqual({
        stale: UNKNOWN,
        expired: UNKNOWN,
      });
      expect(fetchMock.mock.calls[1][0]).toBe('https://api.gigadrive.network/internal/runtime-cache/v1/tags/state');
    });

    it.each(failures)('reads the tag expiration as invalidated after %s', async (_name, fail) => {
      fetchMock.mockResolvedValueOnce(tokenResponse());
      fail();

      await expect(getRuntimeCacheTagExpiration('component', ['tag'])).resolves.toBe(UNKNOWN);
      expect(fetchMock.mock.calls[1][0]).toBe(
        'https://api.gigadrive.network/internal/runtime-cache/v1/tags/expiration'
      );
    });

    it('reads tags as invalidated when workload authentication fails', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ error: 'invalid_client' }, 401));

      await expect(getRuntimeCacheTagState('incremental', ['tag'])).resolves.toEqual({
        stale: UNKNOWN,
        expired: UNKNOWN,
      });
      await expect(getRuntimeCacheTagExpiration('incremental', ['tag'])).resolves.toBe(UNKNOWN);
    });

    it('returns the times of a successful answer', async () => {
      fetchMock
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({ stale: 5, expired: 3 }))
        .mockResolvedValueOnce(jsonResponse({ expiration: 7 }));

      await expect(getRuntimeCacheTagState('incremental', ['tag'])).resolves.toEqual({ stale: 5, expired: 3 });
      await expect(getRuntimeCacheTagExpiration('incremental', ['tag'])).resolves.toBe(7);
    });

    it('reads a successful answer without times as never revalidated', async () => {
      fetchMock
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({}))
        .mockResolvedValueOnce(jsonResponse({ stale: 'soon', expired: null }))
        .mockResolvedValueOnce(jsonResponse({}));

      await expect(getRuntimeCacheTagState('incremental', ['tag'])).resolves.toEqual({ stale: 0, expired: 0 });
      await expect(getRuntimeCacheTagState('incremental', ['tag'])).resolves.toEqual({ stale: 0, expired: 0 });
      await expect(getRuntimeCacheTagExpiration('incremental', ['tag'])).resolves.toBe(0);
    });
  });
});

// The guest runtime delivers SIGUSR2 after a microVM resume; the client must
// re-open TCP+TLS and refresh its token so the first real cache read after a
// wake does not serialize behind reconnection. The listener registers at module
// load, so these tests import a fresh module copy with the environment set.
describe('resume rewarm', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    process.removeAllListeners('SIGUSR2');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env.GIGADRIVE_CLIENT_ID;
    delete process.env.GIGADRIVE_CLIENT_SECRET;
    delete process.env.GIGADRIVE_DEPLOYMENT_ID;
    delete process.env.GIGADRIVE_NEXT_BUILD;
  });

  it('refreshes the token and dials a warmup read on SIGUSR2 when running on Gigadrive', async () => {
    process.env.GIGADRIVE_CLIENT_ID = 'client-id';
    process.env.GIGADRIVE_CLIENT_SECRET = 'client-secret';
    process.env.GIGADRIVE_DEPLOYMENT_ID = 'deployment-1';
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(new Response(null, { status: 404 }));
    await import('./nextjs-runtime-cache-client');

    process.emit('SIGUSR2');

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.gigadrive.network/oauth2/token');
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.gigadrive.network/internal/runtime-cache/v1/entries/warmup/__resume__'
    );
  });

  it('registers no signal listener outside a Gigadrive deployment', async () => {
    const listenersBefore = process.listenerCount('SIGUSR2');
    await import('./nextjs-runtime-cache-client');

    expect(process.listenerCount('SIGUSR2')).toBe(listenersBefore);
    process.emit('SIGUSR2');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('registers no signal listener while Next builds a Gigadrive deployment', async () => {
    process.env.GIGADRIVE_DEPLOYMENT_ID = 'deployment-1';
    process.env.GIGADRIVE_NEXT_BUILD = '1';
    const listenersBefore = process.listenerCount('SIGUSR2');

    await import('./nextjs-runtime-cache-client');

    expect(process.listenerCount('SIGUSR2')).toBe(listenersBefore);
    process.emit('SIGUSR2');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not inspect Node signal APIs when evaluated in Edge Runtime', async () => {
    process.env.GIGADRIVE_DEPLOYMENT_ID = 'deployment-1';
    vi.stubGlobal('EdgeRuntime', 'edge-runtime');
    const originalReflectGet = Reflect.get;
    const reflectGet = vi.spyOn(Reflect, 'get').mockImplementation((target, propertyKey, receiver) => {
      if (target === globalThis && propertyKey === 'process')
        throw new Error('Edge Runtime process proxy was inspected');
      return receiver === undefined
        ? originalReflectGet(target, propertyKey)
        : originalReflectGet(target, propertyKey, receiver);
    });
    const listenersBefore = process.listenerCount('SIGUSR2');

    await import('./nextjs-runtime-cache-client');

    expect(reflectGet).not.toHaveBeenCalledWith(globalThis, 'process');
    expect(process.listenerCount('SIGUSR2')).toBe(listenersBefore);
    process.emit('SIGUSR2');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the Edge-shared client free of a statically analyzable Node signal call', async () => {
    const source = await readFile(new URL('./nextjs-runtime-cache-client.ts', import.meta.url), 'utf8');

    expect(source).not.toMatch(/\bprocess\s*\.\s*on\s*\(/);
  });
});
