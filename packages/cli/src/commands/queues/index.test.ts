import type { GigadriveClient, QueueMessageRecord } from '@gigadrive/sdk';
import { Console, Effect, Layer, Option } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../errors';
import { ApiClientService } from '../../services/api-client';
import { formatMessage, formatMessageTable, showMessages } from './index';

const apiLayer = (client: unknown) =>
  Layer.succeed(
    ApiClientService,
    ApiClientService.of({
      getClient: Effect.succeed(client as GigadriveClient),
      request: <A>(run: (client: GigadriveClient) => Promise<A>) =>
        Effect.tryPromise({
          try: () => run(client as GigadriveClient),
          catch: (error) =>
            error instanceof ApiRequestError ? error : new ApiRequestError({ message: String(error) }),
        }),
    })
  );

const captureConsole = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const console: Console.Console = {
    ...globalThis.console,
    log: (...args: ReadonlyArray<unknown>) => void stdout.push(args.join(' ')),
    error: (...args: ReadonlyArray<unknown>) => void stderr.push(args.join(' ')),
  };
  return { stdout, stderr, console };
};

const message = (overrides: Partial<QueueMessageRecord> = {}): QueueMessageRecord => ({
  id: 'msg-1',
  state: 'dead',
  body: '{"orderId": 42,\n "email": "jane@example.com"}',
  encoding: 'utf8',
  bodyTruncated: false,
  contentType: 'application/json',
  headers: {},
  attempts: 10,
  sizeBytes: 45,
  groupKey: null,
  deduplicationKey: null,
  deploymentId: null,
  source: null,
  lastError: 'HTTP 500',
  createdAt: '2026-12-07T09:00:00.000Z',
  deliverAt: '2026-12-07T09:00:00.000Z',
  expiresAt: '2026-12-11T09:00:00.000Z',
  leaseExpiresAt: null,
  lastDeliveredAt: '2026-12-07T09:30:00.000Z',
  deadAt: '2026-12-07T09:30:00.000Z',
  ...overrides,
});

const input = {
  applicationId: 'app-1',
  environment: 'production',
  queue: 'emails',
  messageId: Option.none<string>(),
  state: 'dead' as const,
  limit: 2,
  offset: 0,
  json: false,
};

describe('formatMessageTable', () => {
  it('prints one line per message with a flattened body preview and the last error of dead letters', () => {
    expect(formatMessageTable([message()])).toEqual([
      'ID     STATE  ATTEMPTS  CREATED              BODY',
      'msg-1  dead   10        2026-12-07 09:00:00  {"orderId": 42, "email": "jane@example.com"}  (error: HTTP 500)',
    ]);
  });

  it('keeps a multiline last error on its row', () => {
    const [, row] = formatMessageTable([message({ lastError: 'HTTP 500\nretry failed' })]);
    expect(row).toMatch(/\(error: HTTP 500 retry failed\)$/);
  });

  it('marks a body the API already cut even when the preview is short', () => {
    const [, row] = formatMessageTable([
      message({ state: 'ready', body: 'A   \n', bodyTruncated: true, lastError: null }),
    ]);
    expect(row).toMatch(/ A…$/);
  });

  it('describes binary bodies by size instead of printing base64', () => {
    const [, row] = formatMessageTable([
      message({ state: 'ready', encoding: 'base64', body: 'AAEC', lastError: null }),
    ]);
    expect(row).toContain('<45 bytes, application/json>');
    expect(row).not.toContain('AAEC');
  });
});

describe('formatMessage', () => {
  it('prints the full body after the fields', () => {
    const lines = formatMessage(message());
    expect(lines).toContain('Last error:   HTTP 500');
    expect(lines.at(-1)).toBe('{"orderId": 42,\n "email": "jane@example.com"}');
  });
});

describe('showMessages', () => {
  it('lists dead letters in the given environment and points at the next page', async () => {
    const listMessages = vi.fn().mockResolvedValue({ items: [message(), message({ id: 'msg-2' })], total: 5 });
    const output = captureConsole();

    await showMessages(input).pipe(
      Effect.provideService(Console.Console, output.console),
      Effect.provide(apiLayer({ queues: { listMessages } })),
      Effect.runPromise
    );

    expect(listMessages).toHaveBeenCalledWith(
      'emails',
      { state: 'dead', limit: 2, offset: 0 },
      { applicationId: 'app-1', environment: 'production' }
    );
    expect(output.stdout).toHaveLength(3);
    expect(output.stderr).toEqual(['Showing 1-2 of 5. Next page: --offset 2']);
  });

  it('says there are no dead letters instead of printing an empty table', async () => {
    const output = captureConsole();

    await showMessages(input).pipe(
      Effect.provideService(Console.Console, output.console),
      Effect.provide(apiLayer({ queues: { listMessages: vi.fn().mockResolvedValue({ items: [], total: 0 }) } })),
      Effect.runPromise
    );

    expect(output.stdout).toEqual(['No dead letters.']);
  });

  it('fetches one message when an ID is given', async () => {
    const getMessage = vi.fn().mockResolvedValue(message());
    const output = captureConsole();

    await showMessages({ ...input, messageId: Option.some('msg-1'), json: true }).pipe(
      Effect.provideService(Console.Console, output.console),
      Effect.provide(apiLayer({ queues: { getMessage } })),
      Effect.runPromise
    );

    expect(getMessage).toHaveBeenCalledWith('emails', 'msg-1', { applicationId: 'app-1', environment: 'production' });
    expect(JSON.parse(output.stdout[0])).toMatchObject({ id: 'msg-1', state: 'dead' });
  });
});
