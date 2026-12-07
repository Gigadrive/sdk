import { describe, expect, it, vi } from 'vitest';
import type { HttpClient } from '../http-client';
import { ApplicationLogsResource } from './application-logs';

const createMockHttpClient = (): HttpClient =>
  ({ get: vi.fn().mockResolvedValue({ items: [], nextCursor: null }) }) as unknown as HttpClient;

describe('ApplicationLogsResource', () => {
  it('joins list filters with commas, the way the API parses them', async () => {
    const http = createMockHttpClient();
    await new ApplicationLogsResource(http).list('app-1', {
      kind: 'runtime',
      streams: ['stdout', 'stderr'],
      statusFamilies: [4, 5],
      sinceMinutes: 60,
      limit: 20,
    });
    expect(http.get).toHaveBeenCalledWith('/applications/app-1/logs', {
      query: {
        kind: 'runtime',
        sinceMinutes: 60,
        limit: 20,
        streams: 'stdout,stderr',
        sources: undefined,
        methods: undefined,
        statusFamilies: '4,5',
        cacheStatuses: undefined,
      },
    });
  });

  it('omits empty list filters', async () => {
    const http = createMockHttpClient();
    await new ApplicationLogsResource(http).list('app-1', { streams: [] });
    expect(http.get).toHaveBeenCalledWith('/applications/app-1/logs', {
      query: expect.objectContaining({ streams: undefined }) as unknown,
    });
  });
});
