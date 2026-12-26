import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../errors';
import type { HttpClient } from '../http-client';
import { type WorkflowStartInput, WorkflowsResource } from './workflows';

const http = { get: vi.fn(), post: vi.fn() };
const resource = new WorkflowsResource(http as unknown as HttpClient, 'app 1');

const startedRuns = (_path: string, { runs }: { runs: WorkflowStartInput[] }) =>
  Promise.resolve({ runs: runs.map(({ input }) => ({ runId: String(input), created: true })) });

beforeEach(() => {
  for (const mock of Object.values(http)) mock.mockReset();
});

describe('WorkflowsResource', () => {
  it('starts a run in the chosen environment', async () => {
    http.post.mockResolvedValue({ runId: 'run-1', created: true });
    await expect(
      resource.start('crawl', { input: { n: 1 }, idempotencyKey: 'one' }, { environment: 'staging' })
    ).resolves.toEqual({ runId: 'run-1', created: true });
    expect(http.post).toHaveBeenCalledWith('/applications/app%201/workflows/crawl/runs', {
      environment: 'staging',
      input: { n: 1 },
      idempotencyKey: 'one',
    });
  });

  it('repeats a start that failed in transit under the same key', async () => {
    vi.useFakeTimers();
    http.post
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new ApiError('Unavailable', 503))
      .mockResolvedValue({ runId: 'run-1', created: false });
    const started = resource.start('crawl');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(started).resolves.toEqual({ runId: 'run-1', created: false });
    vi.useRealTimers();

    const keys = http.post.mock.calls.map(([, body]) => (body as WorkflowStartInput).idempotencyKey);
    expect(keys[0]).toMatch(/^\$auto:/);
    expect(new Set(keys).size).toBe(1);
  });

  it('does not repeat a start the platform refused', async () => {
    http.post.mockRejectedValue(new ApiError('No such workflow', 404, 'workflow_not_found'));
    await expect(resource.start('crawl')).rejects.toMatchObject({ code: 'workflow_not_found' });
    expect(http.post).toHaveBeenCalledTimes(1);
  });

  it('splits a batch by count and by size, and keeps the order', async () => {
    http.post.mockImplementation(startedRuns);
    const many = await resource.startBatch(
      'crawl',
      Array.from({ length: 250 }, (_, input) => ({ input }))
    );
    expect(many.map(({ runId }) => Number(runId))).toEqual(Array.from({ length: 250 }, (_, n) => n));
    expect(http.post).toHaveBeenCalledTimes(3);

    http.post.mockClear();
    await resource.startBatch(
      'crawl',
      Array.from({ length: 5 }, () => ({ input: 'x'.repeat(900_000) }))
    );
    expect(http.post).toHaveBeenCalledTimes(5);
  });

  it('sends no request for an empty batch', async () => {
    await expect(resource.startBatch('crawl', [])).resolves.toEqual([]);
    expect(http.post).not.toHaveBeenCalled();
  });

  it('reads workflows and runs', async () => {
    await resource.list({ environment: 'staging' });
    await resource.get('crawl');
    await resource.listRuns({ workflow: 'crawl', status: 'failed', limit: 10 });
    const { signal } = new AbortController();
    await resource.getRun('run/1', { applicationId: 'other', signal });
    expect(http.get.mock.calls.map(([path]) => path as string)).toEqual([
      '/applications/app%201/workflows',
      '/applications/app%201/workflows/crawl',
      '/applications/app%201/workflow-runs',
      '/applications/other/workflow-runs/run%2F1',
    ]);
    expect(http.get.mock.calls[2]?.[1]).toEqual({
      query: { environment: undefined, workflow: 'crawl', status: 'failed', cursor: undefined, limit: 10 },
    });
    expect(http.get.mock.calls[3]?.[1]).toEqual({ query: { environment: undefined }, signal });
  });

  it('controls runs', async () => {
    await resource.cancelRun('run-1', { environment: 'staging' });
    await resource.retryRun('run-1');
    await resource.sendEvent('run-1', { name: 'approved', payload: null });
    expect(http.post.mock.calls).toEqual([
      ['/applications/app%201/workflow-runs/run-1/cancel', { environment: 'staging' }],
      ['/applications/app%201/workflow-runs/run-1/retry', { environment: undefined }],
      ['/applications/app%201/workflow-runs/run-1/events', { environment: undefined, name: 'approved', payload: null }],
    ]);
  });

  it('needs an application', async () => {
    const unscoped = new WorkflowsResource(http as unknown as HttpClient);
    await expect(unscoped.start('crawl')).rejects.toThrow('No application context');
  });
});
