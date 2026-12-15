import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cacheComponentsHandler from './nextjs-cache-components-handler';
import GigadriveNextCacheHandler, { clearLocalEntryCacheForTesting } from './nextjs-cache-handler';
import { resetRuntimeCacheClientForTests } from './nextjs-runtime-cache-client';

// Both cache handlers run against the real runtime-cache client here; only `fetch` is stubbed.
// When the tag lookup fails, the client cannot know whether `revalidateTag` invalidated an entry,
// so a stored entry must be read as a miss instead of being served.

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const base64 = (bytes: Uint8Array) => ({ __gigadriveType: 'bytes', value: Buffer.from(bytes).toString('base64') });

type TagLookup = () => Response | Promise<Response>;

const tagLookupFailures: [string, TagLookup][] = [
  ['a 5xx', () => jsonResponse({ error: 'unavailable' }, 503)],
  ['a 403', () => jsonResponse({ error: 'forbidden' }, 403)],
  ['a thrown fetch', () => Promise.reject(new Error('network down'))],
];

describe('cache handlers when the tag lookup fails', () => {
  let tagLookup: TagLookup;
  let storedEntry: unknown;
  let tagLookups: { url: string; body: unknown }[];

  beforeEach(() => {
    resetRuntimeCacheClientForTests();
    clearLocalEntryCacheForTesting();
    vi.stubEnv('GIGADRIVE_CLIENT_ID', 'client-id');
    vi.stubEnv('GIGADRIVE_CLIENT_SECRET', 'client-secret');
    vi.stubEnv('GIGADRIVE_DEPLOYMENT_ID', 'deployment-1');
    tagLookups = [];
    tagLookup = () => jsonResponse({ stale: 0, expired: 0 });
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit = {}) => {
        const { pathname } = new URL(url);
        if (pathname === '/oauth2/token') return Promise.resolve(jsonResponse({ access_token: 'token' }));
        if (pathname.startsWith('/internal/runtime-cache/v1/entries/')) {
          // The entry alone, so each handler asks for the tag state in a separate request.
          return Promise.resolve(jsonResponse({ value: storedEntry }));
        }
        if (pathname.startsWith('/internal/runtime-cache/v1/tags/')) {
          tagLookups.push({ url: pathname, body: JSON.parse(String(init.body)) });
          return Promise.resolve(tagLookup());
        }
        return Promise.reject(new Error(`unexpected request to ${pathname}`));
      })
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe('incremental cache handler', () => {
    beforeEach(() => {
      storedEntry = { lastModified: 1_000, value: { kind: 'FETCH', data: 'cached' }, tags: ['post:1'] };
    });

    it('serves a stored entry when the lookup answers that no tag was revalidated', async () => {
      await expect(new GigadriveNextCacheHandler().get('/fetch')).resolves.toMatchObject({
        lastModified: 1_000,
        value: { kind: 'FETCH', data: 'cached' },
      });
      expect(tagLookups).toEqual([
        { url: '/internal/runtime-cache/v1/tags/state', body: { kind: 'incremental', tags: ['post:1'] } },
      ]);
    });

    it('serves a stored entry when a successful lookup answers without times', async () => {
      tagLookup = () => jsonResponse({});

      await expect(new GigadriveNextCacheHandler().get('/fetch')).resolves.toMatchObject({ lastModified: 1_000 });
    });

    it.each(tagLookupFailures)('misses a stored entry after %s', async (_name, failure) => {
      tagLookup = failure;

      await expect(new GigadriveNextCacheHandler().get('/fetch')).resolves.toBeNull();
    });

    it.each(tagLookupFailures)('misses an entry it already holds locally after %s', async (_name, failure) => {
      const handler = new GigadriveNextCacheHandler();
      await expect(handler.get('/fetch')).resolves.not.toBeNull();

      tagLookup = failure;

      await expect(handler.get('/fetch')).resolves.toBeNull();
    });
  });

  describe('Cache Components handler', () => {
    beforeEach(() => {
      storedEntry = {
        value: base64(new Uint8Array([1, 2, 3])),
        tags: ['explicit'],
        stale: 30,
        timestamp: 1_000,
        expire: 300,
        revalidate: 60,
      };
    });

    it('serves a stored entry when the lookup answers that no tag was revalidated', async () => {
      await expect(cacheComponentsHandler.get('component-key', ['implicit'])).resolves.toMatchObject({
        tags: ['explicit'],
        revalidate: 60,
      });
      expect(tagLookups).toEqual([
        { url: '/internal/runtime-cache/v1/tags/state', body: { kind: 'component', tags: ['explicit', 'implicit'] } },
      ]);
    });

    it.each(tagLookupFailures)('misses a stored entry after %s', async (_name, failure) => {
      tagLookup = failure;

      await expect(cacheComponentsHandler.get('component-key', ['implicit'])).resolves.toBeUndefined();
    });
  });
});
