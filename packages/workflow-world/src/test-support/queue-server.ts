import { signQueueDelivery } from '@gigadrive/sdk';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Gigadrive Network queues in miniature: the routes `createWorkflowQueue` calls, and push deliveries over HTTP
 * with the platform's rules for ordering groups, deduplication, delays, retries and signatures.
 */

/** Names the server that a message has to be delivered to. The platform knows it from the deployment. */
export const CONSUMER_ORIGIN_HEADER = 'x-test-consumer-origin';

export const SIGNING_SECRET = 'test-signing-secret';

interface SentMessage {
  body: string;
  contentType: string;
  headers?: Record<string, string>;
  delaySeconds?: number;
  groupKey?: string;
  deduplicationKey?: string;
  deploymentId?: string;
}

interface StoredMessage extends SentMessage {
  id: string;
  queue: StoredQueue;
  origin: string;
  attempts: number;
  createdAt: number;
}

interface StoredQueue {
  name: string;
  consumerPath: string;
  maxAttempts: number;
  visibilityTimeoutSeconds: number;
  retryBackoffMinSeconds: number;
  retryBackoffMaxSeconds: number;
  /** Message ids by deduplication key. A test is shorter than the window. */
  keys: Map<string, string>;
  /** Undelivered messages of each group, in order. Only the first is ever due. */
  groups: Map<string, StoredMessage[]>;
}

/** One finished delivery. */
export interface DeliveryRecord {
  messageId: string;
  attempt: number;
  groupKey: string | undefined;
  status: number;
  body: string;
}

export interface QueueServer {
  url: string;
  deliveries: DeliveryRecord[];
  /** Messages that ran out of attempts or were refused for good. */
  deadLetters: string[];
  /**
   * Decides what goes wrong with a delivery. With a status it is not made and counts as answered with that status.
   * With `lost-answer` it is made, but the queue does not learn how it ended, as when the consumer dies at the end.
   */
  intercept:
    ((message: { id: string; attempt: number; body: string }) => number | 'lost-answer' | undefined) | undefined;
  close(): Promise<void>;
}

const readJson = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
};

export async function startQueueServer(): Promise<QueueServer> {
  const queues = new Map<string, StoredQueue>();
  const timers = new Set<NodeJS.Timeout>();
  let closed = false;

  const later = (delayMs: number, run: () => void) => {
    if (closed) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, delayMs);
    timers.add(timer);
  };

  const settle = (message: StoredMessage) => {
    const { groupKey, queue } = message;
    if (groupKey === undefined) return;
    const group = queue.groups.get(groupKey);
    group?.shift();
    if (group?.[0]) schedule(group[0], 0);
    else queue.groups.delete(groupKey);
  };

  const schedule = (message: StoredMessage, delayMs: number) => later(delayMs, () => void deliver(message));

  const deliver = async (message: StoredMessage) => {
    const { queue } = message;
    message.attempts++;
    const attempt = message.attempts;
    const fault = server.intercept?.({ id: message.id, attempt, body: message.body });
    let status = typeof fault === 'number' ? fault : 0;
    let headers = new Headers();
    let text = '';
    if (typeof fault !== 'number') {
      try {
        const response = await fetch(`${message.origin}${queue.consumerPath}`, {
          method: 'POST',
          body: message.body,
          headers: {
            ...message.headers,
            'content-type': message.contentType,
            'x-gigadrive-queue-name': queue.name,
            'x-gigadrive-queue-message-id': message.id,
            'x-gigadrive-queue-attempt': String(attempt),
            'x-gigadrive-queue-created-at': String(message.createdAt),
            'x-gigadrive-queue-deadline': String(Date.now() + queue.visibilityTimeoutSeconds * 1000),
            ...(message.groupKey === undefined ? {} : { 'x-gigadrive-queue-group-key': message.groupKey }),
            'x-gigadrive-queue-signature': await signQueueDelivery({
              secret: SIGNING_SECRET,
              queue: queue.name,
              messageId: message.id,
              attempt,
              body: message.body,
            }),
          },
        });
        text = await response.text();
        if (fault !== 'lost-answer') ({ status, headers } = response);
      } catch (error) {
        text = String(error);
      }
    }
    server.deliveries.push({ messageId: message.id, attempt, groupKey: message.groupKey, status, body: message.body });
    if (closed) return;

    const refused = headers.get('x-gigadrive-queue-action') === 'dead-letter';
    const succeeded = status >= 200 && status < 300;
    const deferral = headers.get('x-gigadrive-queue-retry-after');
    if (succeeded && !refused && deferral !== null) {
      message.attempts--;
      return schedule(message, Number(deferral) * 1000);
    }
    if (succeeded && !refused) return settle(message);
    if (refused || attempt >= queue.maxAttempts) {
      server.deadLetters.push(`${message.id}: HTTP ${String(status)} ${text}`);
      return settle(message);
    }
    const retryAfter = headers.get('retry-after');
    const backoff = Math.min(queue.retryBackoffMinSeconds * 2 ** (attempt - 1), queue.retryBackoffMaxSeconds);
    schedule(message, (retryAfter === null ? backoff : Number(retryAfter)) * 1000);
  };

  const accept = (queue: StoredQueue, origin: string, sent: SentMessage) => {
    const createdAt = Date.now();
    const deliverAt = new Date(createdAt + (sent.delaySeconds ?? 0) * 1000).toISOString();
    const known = sent.deduplicationKey === undefined ? undefined : queue.keys.get(sent.deduplicationKey);
    if (known !== undefined) return { messageId: known, deduplicated: true, deliverAt };
    const message: StoredMessage = { ...sent, id: randomUUID(), queue, origin, attempts: 0, createdAt };
    if (sent.deduplicationKey !== undefined) queue.keys.set(sent.deduplicationKey, message.id);
    if (sent.groupKey === undefined) {
      schedule(message, (sent.delaySeconds ?? 0) * 1000);
    } else {
      const group = queue.groups.get(sent.groupKey) ?? [];
      queue.groups.set(sent.groupKey, group);
      if (group.push(message) === 1) schedule(message, (sent.delaySeconds ?? 0) * 1000);
    }
    return { messageId: message.id, deduplicated: false, deliverAt };
  };

  const http = createServer((request, response) => {
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const handle = async () => {
      const { pathname } = new URL(request.url ?? '', 'http://queues.local');
      const [, , , , name, action] = pathname.split('/').map(decodeURIComponent);
      const body = request.method === 'GET' ? {} : await readJson(request);
      if (name === undefined) {
        const settings = body as unknown as StoredQueue;
        if (queues.has(settings.name)) return answer(409, { error: 'The queue exists', code: 'queue_exists' });
        queues.set(settings.name, { ...settings, keys: new Map(), groups: new Map() });
        return answer(201, {});
      }
      const queue = queues.get(name);
      if (queue && action === undefined && request.method === 'GET') {
        return answer(200, { name, consumerPath: queue.consumerPath });
      }
      if (!queue || action !== 'messages') return answer(404, { error: 'Not found', code: 'not_found' });
      const origin = String(request.headers[CONSUMER_ORIGIN_HEADER]);
      if (!Array.isArray(body.messages)) return answer(200, accept(queue, origin, body as unknown as SentMessage));
      return answer(200, { results: (body.messages as SentMessage[]).map((sent) => accept(queue, origin, sent)) });
    };
    handle().catch((error: unknown) => answer(500, { error: String(error) }));
  });
  http.unref();
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));

  const server: QueueServer = {
    url: `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`,
    deliveries: [],
    deadLetters: [],
    intercept: undefined,
    close() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      return new Promise((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
  return server;
}
