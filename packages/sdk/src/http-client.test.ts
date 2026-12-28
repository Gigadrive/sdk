import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenManager } from './auth/token-manager';
import { ApiError, AuthenticationError } from './errors';
import { HttpClient } from './http-client';

const createMockTokenManager = (): TokenManager =>
  ({
    getToken: vi.fn().mockResolvedValue('test-token'),
    invalidate: vi.fn(),
  }) as unknown as TokenManager;

const mockFetch = vi.fn<typeof globalThis.fetch>();

const createClient = (tokenManager?: TokenManager) =>
  new HttpClient('https://api.example.com', tokenManager ?? createMockTokenManager(), mockFetch);

describe('HttpClient', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('should send GET request with auth header', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ id: '1' }), { status: 200 }));

    const client = createClient();
    const result = await client.get<{ id: string }>('/things/1');

    expect(result).toEqual({ id: '1' });
    expect(mockFetch).toHaveBeenCalledWith('https://api.example.com/things/1', {
      method: 'GET',
      headers: { Authorization: 'Bearer test-token' },
      body: null,
    });
  });

  it('should send POST request with JSON body', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ id: '2' }), { status: 201 }));

    const client = createClient();
    await client.post('/things', { name: 'test' });

    const call = mockFetch.mock.calls[0]!;
    expect(call[1]?.method).toBe('POST');
    expect(call[1]?.body).toBe(JSON.stringify({ name: 'test' }));
    expect((call[1]?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('should send PATCH request', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ id: '1' }), { status: 200 }));

    const client = createClient();
    await client.patch('/things/1', { name: 'updated' });

    expect(mockFetch.mock.calls[0]![1]?.method).toBe('PATCH');
  });

  it('should send DELETE request', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));

    const client = createClient();
    await client.delete('/things/1');

    expect(mockFetch.mock.calls[0]![1]?.method).toBe('DELETE');
  });

  it('should handle 204 No Content', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));

    const client = createClient();
    const result = await client.delete('/things/1');

    expect(result).toBeUndefined();
  });

  it('should serialize query parameters', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));

    const client = createClient();
    await client.get('/things', { query: { status: 'active', type: undefined } });

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toBe('https://api.example.com/things?status=active');
  });

  it('should throw ApiError on non-2xx response', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }));

    const client = createClient();

    await expect(client.get('/missing')).rejects.toThrow(ApiError);

    try {
      await client.get('/missing');
    } catch (e) {
      // won't reach here because of the first call, but structure is correct
    }
  });

  it('should retry once on 401 and succeed', async () => {
    const tokenManager = createMockTokenManager();
    (tokenManager.getToken as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce('expired-token')
      .mockResolvedValueOnce('fresh-token');

    mockFetch
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const client = new HttpClient('https://api.example.com', tokenManager, mockFetch);
    const result = await client.get<{ ok: boolean }>('/protected');

    expect(result).toEqual({ ok: true });
    expect(tokenManager.invalidate).toHaveBeenCalledOnce();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('should throw AuthenticationError on 401 after retry', async () => {
    const tokenManager = createMockTokenManager();

    mockFetch
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));

    const client = new HttpClient('https://api.example.com', tokenManager, mockFetch);

    await expect(client.get('/protected')).rejects.toThrow(AuthenticationError);
  });

  it('should parse error response with string error', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Something went wrong' }), { status: 500 }));

    const client = createClient();

    try {
      await client.get('/fail');
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).message).toBe('Something went wrong');
      expect((e as ApiError).status).toBe(500);
    }
  });

  it('should parse error response with object error and code', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'Bad input', code: 'invalid' } }), { status: 422 })
    );

    const client = createClient();

    await expect(client.get('/fail')).rejects.toMatchObject({ message: 'Bad input', status: 422, code: 'invalid' });
  });

  it('should parse a code sent next to a string error', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'shop.example.com is already attached.', code: 'domain_in_use' }), {
        status: 409,
      })
    );

    const client = createClient();

    await expect(client.get('/fail')).rejects.toMatchObject({
      message: 'shop.example.com is already attached.',
      status: 409,
      code: 'domain_in_use',
    });
  });

  it('should parse a reason sent next to the code', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: 'Daily limit reached.', code: 'quota_exceeded', reason: 'daily_add_limit' }),
        { status: 429 }
      )
    );

    const client = createClient();

    await expect(client.get('/fail')).rejects.toMatchObject({
      status: 429,
      code: 'quota_exceeded',
      reason: 'daily_add_limit',
    });
  });

  it('should expose the entity a 404 names', async () => {
    mockFetch.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "Environment 'staging' not found", entity: 'environment' }), {
          status: 404,
        })
      )
    );

    const client = createClient();
    const expected = { message: "Environment 'staging' not found", status: 404, entity: 'environment' };

    await expect(client.get('/missing')).rejects.toMatchObject(expected);
    await expect(client.requestStream('GET', '/missing')).rejects.toMatchObject(expected);
  });

  it('should keep an entity kind it does not know', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Gone', code: 'not_found', entity: 'new_kind' }), { status: 404 })
    );

    await expect(createClient().get('/missing')).rejects.toMatchObject({ code: 'not_found', entity: 'new_kind' });
  });

  it.each([
    ['missing', {}],
    ['null', { entity: null }],
    ['a number', { entity: 42 }],
    ['an object', { entity: { kind: 'environment' } }],
    ['an array', { entity: ['environment'] }],
  ])('should leave entity undefined and keep the other fields when it is %s', async (_label, extra) => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Not found', code: 'not_found', reason: 'why', ...extra }), { status: 404 })
    );

    const error: unknown = await createClient()
      .get('/missing')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: 'Not found', status: 404, code: 'not_found', reason: 'why' });
    expect((error as ApiError).entity).toBeUndefined();
  });

  it('should send PUT request with JSON body', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const client = createClient();
    await client.put('/things/1', { name: 'x' });

    expect(mockFetch.mock.calls[0]![1]?.method).toBe('PUT');
    expect(mockFetch.mock.calls[0]![1]?.body).toBe(JSON.stringify({ name: 'x' }));
  });

  it('should pass custom headers alongside a JSON body', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));

    const client = createClient();
    await client.post('/things', { a: 1 }, { headers: { 'X-Custom': 'yes' } });

    const headers = mockFetch.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(headers['X-Custom']).toBe('yes');
    expect(headers['Content-Type']).toBe('application/json');
    expect(mockFetch.mock.calls[0]![1]?.body).toBe(JSON.stringify({ a: 1 }));
  });

  it('should send a raw FormData body without forcing a JSON content-type', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));

    const client = createClient();
    const form = new FormData();
    form.set('a', 'b');
    await client.postRaw('/upload', form);

    const init = mockFetch.mock.calls[0]![1]!;
    expect(init.body).toBe(form);
    expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
  });

  it('requestStream returns the raw response on success', async () => {
    const response = new Response('hello', { status: 200 });
    mockFetch.mockResolvedValueOnce(response);

    const client = createClient();
    const result = await client.requestStream('GET', '/stream');

    expect(result).toBe(response);
  });

  it('requestStream throws ApiError on a non-ok response', async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));

    const client = createClient();
    await expect(client.requestStream('GET', '/stream')).rejects.toThrow(ApiError);
  });

  it('does not retry a one-shot ReadableStream body on 401', async () => {
    const tokenManager = createMockTokenManager();
    mockFetch.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));

    const client = new HttpClient('https://api.example.com', tokenManager, mockFetch);
    const body = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });

    await expect(client.postRaw('/upload', body)).rejects.toThrow(ApiError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('sends a ReadableStream body with duplex: half, and other bodies without it', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    const client = createClient();
    const stream = new Blob(['abc']).stream();

    await client.put('/files', stream, { headers: { 'Content-Type': 'application/octet-stream' } });
    await client.put('/files', new Uint8Array([1]));

    expect((mockFetch.mock.calls[0]![1] as RequestInit & { duplex?: string }).duplex).toBe('half');
    expect(mockFetch.mock.calls[1]![1]).not.toHaveProperty('duplex');
  });

  it('fetchPublic sends no credentials and does not throw on errors', async () => {
    mockFetch.mockResolvedValueOnce(new Response('down', { status: 502 }));
    const tokenManager = createMockTokenManager();
    const client = createClient(tokenManager);

    const response = await client.fetchPublic('https://3000-abc.vm.example/', { method: 'GET' });

    expect(response.status).toBe(502);
    expect(mockFetch).toHaveBeenCalledWith('https://3000-abc.vm.example/', { method: 'GET' });
    expect(tokenManager.getToken).not.toHaveBeenCalled();
  });
});
