import type { GigadriveClient } from '../client';
import { ApiError } from '../errors';
import type { QueueMessageInput, QueueScopeOptions, QueueSettings, QueuesResource } from '../resources/queues';
import { defaultQueuesResource } from './default-client';
import { base64ToBytes, bytesToBase64, toArrayBuffer, toHex, utf8Decode, utf8Encode } from './encoding';
import { QUEUE_DELIVERY_HEADERS, QUEUE_RESPONSE_HEADERS, readSigningSecret } from './queue';
import { QUEUE_SIGNATURE_HEADER, verifyQueueSignature } from './signature';

/** Where the Workflow SDK serves its queue handler. */
export const WORKFLOW_CONSUMER_PATH = '/.well-known/workflow/v1/flow';

/**
 * Where the Workflow SDK keeps the path its routes are mounted under, such as
 * the `basePath` of a Next.js application (`setWorkflowBasePath` in
 * `@workflow/utils`). It sets it when the handler's module loads, so a process
 * that has not loaded the handler yet does not know it.
 */
const WORKFLOW_BASE_PATH = Symbol.for('@workflow/core/basePath');

const mountedConsumerPath = (): string | undefined => {
  const basePath: unknown = Reflect.get(globalThis, WORKFLOW_BASE_PATH);
  return typeof basePath === 'string' ? `${basePath}${WORKFLOW_CONSUMER_PATH}` : undefined;
};

/** Carries the Workflow SDK's queue name, which Gigadrive queue names cannot always hold. */
export const WORKFLOW_QUEUE_NAME_HEADER = 'x-workflow-queue-name';

/**
 * Marks a delayed message that has to join its run's ordering group once it
 * is due. It is sent without the group, because a group delivers in send
 * order and a sleeping head would hold back every other wake of the run.
 */
const DELAYED_WAKE_HEADER = 'x-workflow-delayed-wake';

const WORKFLOW_PREFIX = /^__(?:[a-z][a-z0-9]*_)?wkf_workflow_/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Headers the API refuses on a message (`limits.ts` in the network repo); dropped here instead of failing the send. */
const RESERVED_HEADER =
  /^(host|content-length|content-type|connection|transfer-encoding|te|upgrade|keep-alive|proxy-.*|authorization|cookie|x-gigadrive-.*|x-nebula-.*|x-substrate-.*|x-vercel-.*|x-forwarded-.*|x-bunny-.*|x-real-ip|true-client-ip|forwarded)$/i;

/** What the API accepts as a header name and value; anything else would fail the whole send. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const MAX_HEADER_VALUE_LENGTH = 1_024;
const MAX_HEADERS = 32;

const MAX_MESSAGE_BYTES = 1_048_576;
/** Messages and body bytes per batch request. The bytes leave room for JSON escaping within the API's request limit. */
const MAX_BATCH_MESSAGES = 100;
const MAX_BATCH_BYTES = 2_621_440;
const MAX_DELAY_SECONDS = 365 * 86_400;
/** Longest delay the platform honours on a retry that spends an attempt. */
const MAX_RETRY_AFTER_SECONDS = 86_400;

/**
 * Settings of the queue this module creates. Each one backs a promise the
 * Workflow runtime relies on: a step message lives for seven days, one that
 * keeps failing is retried for more than an hour, and a step's key is
 * remembered for a day (the platform's default window).
 */
const DEFAULT_QUEUE_SETTINGS = {
  maxAttempts: 100,
  visibilityTimeoutSeconds: 900,
  retentionSeconds: 604_800,
  retryBackoffMinSeconds: 1,
  retryBackoffMaxSeconds: 120,
  deadLetter: true,
} satisfies QueueSettings;

/**
 * The Workflow runtime counts the deliveries of a message, and records why the
 * run failed when one arrives for the 49th time (`MAX_QUEUE_DELIVERIES` in
 * `@workflow/core`). A queue that gives up first leaves the run unfinished
 * forever, so it never gets fewer attempts than that.
 */
const MIN_QUEUE_ATTEMPTS = 50;

/** From this spec version on, one orchestrator at a time runs a workflow run, and the queue has to see to it. */
const SPEC_VERSION_SINGLE_ORCHESTRATOR = 9;

/** Waits before each retry of a send that failed on the way. */
const SEND_RETRY_DELAYS_MS = [100, 400, 1_200];

/** Options of a Workflow SDK queue send, as the Workflow runtime passes them. */
export interface WorkflowQueueSendOptions {
  deploymentId?: string;
  /** Repeats of this key within the queue's deduplication window (one day by default) are dropped. */
  idempotencyKey?: string;
  /**
   * How long the runtime wants the message kept. Retention is a setting of the
   * queue here, not of a message, and the default already is the longest the
   * runtime asks for (seven days), so this is accepted and not sent.
   */
  retentionSeconds?: number;
  headers?: Record<string, string>;
  delaySeconds?: number;
  specVersion?: number;
  region?: string;
}

/** What the Workflow runtime's handler learns about a delivery. */
export interface WorkflowQueueHandlerMeta<TMessageId extends string> {
  /** Deliveries that count against the queue's attempts, this one included. */
  attempt: number;
  /** 1 on the message's first delivery and more on every later one. */
  deliveryCount: number;
  /** When the message was sent. */
  createdAt?: Date;
  queueName: string;
  messageId: TMessageId;
  requestId?: string;
  /** Unix milliseconds at which this delivery reached the function. */
  invocationStartedAt: number;
}

/**
 * The queue half of a Workflow SDK World, backed by Gigadrive Network
 * queues. It matches the World `Queue` interface of `@workflow/world`.
 */
export interface WorkflowQueue<TMessageId extends string = string> {
  /** Deliveries are signed and checked here, so the runtime does not check them again. */
  queueAuthMode: 'skip';
  getDeploymentId(): Promise<string>;
  /** Whether a send failed because the deployment it names is not one of this environment (any more). */
  isDeploymentUnavailableError(error: unknown): boolean;
  queue(
    queueName: string,
    message: unknown,
    opts?: WorkflowQueueSendOptions
  ): Promise<{ messageId: TMessageId | null }>;
  queueBatch(
    queueName: string,
    messages: readonly { message: unknown; opts?: WorkflowQueueSendOptions }[]
  ): Promise<
    ({ messageId: TMessageId | null; error?: undefined } | { messageId: null; error: string; retryable: boolean })[]
  >;
  createQueueHandler(
    queueNamePrefix: string,
    handler: (message: unknown, meta: WorkflowQueueHandlerMeta<TMessageId>) => Promise<unknown>
  ): (request: Request) => Promise<Response>;
}

/** Options for {@link createWorkflowQueue}. */
export interface WorkflowQueueOptions extends QueueScopeOptions {
  /** Client for API calls. Defaults to a zero-config client, which works inside a deployment. */
  client?: GigadriveClient;
  /**
   * Path of the Workflow handler on your deployment. Defaults to
   * `/.well-known/workflow/v1/flow` under the base path of the application.
   */
  consumerPath?: string;
  /** Deployment id the Workflow runtime stamps on runs. Defaults to `GIGADRIVE_DEPLOYMENT_ID`. */
  deploymentId?: string;
  /**
   * Settings for the backing queue. The queue is created once, with 100
   * attempts (the Workflow runtime gives up earlier on its own), a 900 second
   * delivery timeout, seven days of retention and retries at most two minutes
   * apart for everything you leave out, and later changes made in the console
   * are kept. What you set here is applied again on every cold start, so
   * declare a setting here or in the console, not both.
   *
   * `maxAttempts` below 50 is raised to 50: the runtime has to see a message
   * that keeps failing often enough to record why the run failed.
   */
  queueSettings?: Omit<QueueSettings, 'consumerPath'>;
  /** Push signing secret. Defaults to `GIGADRIVE_QUEUE_SIGNING_SECRET`. */
  signingSecret?: string;
  /** Accept unsigned deliveries. Local development only. */
  allowUnsigned?: boolean;
}

/**
 * JSON that keeps `Uint8Array` values, in the same tagged shape the
 * Workflow SDK's local World uses.
 */
const encodeWorkflowMessage = (message: unknown): string =>
  JSON.stringify(message, (_key, value: unknown) =>
    value instanceof Uint8Array ? { __type: 'Uint8Array', data: bytesToBase64(value) } : value
  );

const decodeWorkflowMessage = (text: string): unknown =>
  JSON.parse(text, (_key, value: unknown) => {
    if (
      typeof value === 'object' &&
      value !== null &&
      (value as { __type?: unknown }).__type === 'Uint8Array' &&
      typeof (value as { data?: unknown }).data === 'string'
    ) {
      return base64ToBytes((value as { data: string }).data);
    }
    return value;
  });

const readEnv = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name] || undefined;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * The spec version of the run a message belongs to, as the message says it.
 * The same rule as `messageRunSpecVersion` in `@workflow/world`, which this
 * package does not depend on.
 */
const runSpecVersionOf = (message: Record<string, unknown>): number | undefined => {
  const stamped = [message.runInput, message.runContext].map((part) => (isRecord(part) ? part.specVersion : undefined));
  return [...stamped, message.runSpecVersion].find((version) => typeof version === 'number');
};

/** Whether the message belongs to a run whose deliveries follow the rules of spec version 9 and later. */
const isSingleOrchestratorMessage = (message: unknown): message is Record<string, unknown> & { runId: string } =>
  isRecord(message) &&
  message.__healthCheck !== true &&
  typeof message.runId === 'string' &&
  (runSpecVersionOf(message) ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR;

/**
 * The run whose orchestrator the message wakes, when the queue has to deliver
 * those wakes one at a time (`singleOrchestratorRunIdOf` in
 * `@workflow/world`). Step messages and the intermediate hops of a long sleep
 * are not orchestrator deliveries and stay parallel.
 */
const serializedRunIdOf = (message: unknown): string | undefined => {
  if (!isSingleOrchestratorMessage(message) || typeof message.stepId === 'string') return undefined;
  const { waitContinuation } = message;
  const isIntermediateHop = isRecord(waitContinuation) && Number.isFinite(waitContinuation.resumeAtMs);
  return isIntermediateHop ? undefined : message.runId;
};

/**
 * What the next message of a run takes over from the one it continues
 * (`singleOrchestratorContinuationPayload` in `@workflow/world`). An explicit
 * list, never a copy: a start message's `runInput` on a new message would make
 * the runtime start the run afresh over a log that already holds its progress.
 */
const continuationOf = (message: Record<string, unknown>): Record<string, unknown> => {
  const carried = ['runId', 'runContext', 'traceCarrier', 'waitContinuation', 'completeWaits', 'hookInput'];
  return {
    ...Object.fromEntries(carried.flatMap((field) => (message[field] === undefined ? [] : [[field, message[field]]]))),
    runSpecVersion: runSpecVersionOf(message),
  };
};

/** Failures of a send that another try can get past: the network, a rate limit and a server that is not well. */
const isTransientSendError = (error: unknown): boolean =>
  error instanceof ApiError
    ? error.status === 408 || error.status === 429 || error.status >= 500
    : isNetworkError(error);

/** `fetch` rejects with a `TypeError` when no response came back, and with a `DOMException` when it timed out. */
const isNetworkError = (error: unknown): boolean =>
  error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');

/**
 * Sends again after a transient failure. The first try may have reached the
 * queue, so a repeat can add a second copy of a message without a key. The
 * runtime allows for that on every message it sends without one (a second
 * wake finds nothing to do), and keys those that must not run twice.
 */
const withSendRetry = async <T>(send: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      const delay = SEND_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientSendError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay * (0.5 + Math.random() / 2)));
    }
  }
};

/** Keys longer than a deduplication key allows are hashed, keeping them stable across retries. */
const deduplicationKeyFor = async (idempotencyKey: string): Promise<string> =>
  idempotencyKey.length <= 256
    ? idempotencyKey
    : `wkf:sha256:${toHex(await crypto.subtle.digest('SHA-256', toArrayBuffer(utf8Encode(idempotencyKey))))}`;

/**
 * Runs the [Workflow SDK](https://workflow-sdk.dev) on Gigadrive Network
 * queues: returns the World `Queue` implementation (`getDeploymentId`,
 * `queue`, `queueBatch`, `createQueueHandler`).
 *
 * Every Workflow queue with the same prefix shares one push queue named
 * after the prefix (such as `__wkf_workflow_`), created on first use and
 * delivering to `/.well-known/workflow/v1/flow` under the base path of the
 * application. Every message is pinned to
 * the deployment that sent it (or the one the runtime names), and idempotency
 * keys become deduplication keys. The wakes of one run are delivered one at a
 * time, in an ordering group named after the run, while its steps run in
 * parallel; this holds for runs of spec version 9 and later, which rely on it.
 *
 * @typeParam TMessageId - Pass the World's `MessageId` type so the result
 *   satisfies `@workflow/world`'s branded message ids.
 *
 * @example
 * ```ts
 * import type { MessageId, World } from '@workflow/world';
 * import { createWorkflowQueue } from '@gigadrive/sdk';
 *
 * export const world: World = { ...createWorkflowQueue<MessageId>(), ...storage, ...streamer };
 * ```
 */
export function createWorkflowQueue<TMessageId extends string = string>(
  options: WorkflowQueueOptions = {}
): WorkflowQueue<TMessageId> {
  const resource = (): QueuesResource => options.client?.queues ?? defaultQueuesResource();
  const scope: QueueScopeOptions = { applicationId: options.applicationId, environment: options.environment };
  const ensured = new Map<string, Promise<unknown>>();

  /** One physical queue per Workflow prefix, created or updated once per process. */
  const physicalQueue = async (queueName: string): Promise<string> => {
    const prefix = WORKFLOW_PREFIX.exec(queueName)?.[0];
    if (!prefix) throw new Error(`"${queueName}" is not a Workflow SDK queue name`);
    let ready = ensured.get(prefix);
    if (!ready) {
      const mounted = options.consumerPath === undefined ? mountedConsumerPath() : undefined;
      const known = options.consumerPath ?? mounted;
      const settings: QueueSettings | undefined = options.queueSettings && { ...options.queueSettings };
      if (settings?.maxAttempts !== undefined)
        settings.maxAttempts = Math.max(settings.maxAttempts, MIN_QUEUE_ATTEMPTS);
      ready = withSendRetry(() =>
        resource().create(
          prefix,
          { ...DEFAULT_QUEUE_SETTINGS, ...settings, consumerPath: known ?? WORKFLOW_CONSUMER_PATH },
          scope
        )
      ).catch(async (error: unknown) => {
        if (!(error instanceof ApiError) || error.code !== 'queue_exists') throw error;
        if (settings) {
          if (known !== undefined) settings.consumerPath = known;
          await withSendRetry(() => resource().update(prefix, settings, scope));
          return;
        }
        // Without settings from the code, a queue that exists keeps what someone gave it in the console, but
        // for the one setting that is not theirs to choose: the handler moves with the base path.
        if (mounted === undefined) return;
        const existing = await withSendRetry(() => resource().get(prefix, scope));
        if (existing.consumerPath !== mounted) {
          await withSendRetry(() => resource().update(prefix, { consumerPath: mounted }, scope));
        }
      });
      ensured.set(prefix, ready);
      ready.catch(() => ensured.delete(prefix));
    }
    await ready;
    return prefix;
  };

  const toMessage = async (
    queueName: string,
    message: unknown,
    opts: WorkflowQueueSendOptions = {}
  ): Promise<{ input: QueueMessageInput; bytes: number }> => {
    const body = encodeWorkflowMessage(message);
    const bytes = utf8Encode(body).length;
    if (bytes > MAX_MESSAGE_BYTES) {
      throw new ApiError(
        `This workflow message has ${String(bytes)} bytes and a queue message holds at most ${String(MAX_MESSAGE_BYTES)}. ` +
          'It carries the arguments the workflow was started with: store large data elsewhere, such as in File Storage, and pass a reference to it.',
        413,
        'payload_too_large'
      );
    }
    const delaySeconds =
      opts.delaySeconds !== undefined && opts.delaySeconds > 0
        ? Math.min(Math.ceil(opts.delaySeconds), MAX_DELAY_SECONDS)
        : undefined;
    const groupKey = serializedRunIdOf(message);
    const own: Record<string, string> = { [WORKFLOW_QUEUE_NAME_HEADER]: queueName };
    if (groupKey !== undefined && delaySeconds !== undefined) own[DELAYED_WAKE_HEADER] = '1';
    // Tracing headers are the caller's and can be anything; one the API refuses must not cost the message.
    const forwarded = Object.entries(opts.headers ?? {}).filter(
      ([name, value]) =>
        !RESERVED_HEADER.test(name) &&
        !(name.toLowerCase() in own) &&
        HEADER_NAME.test(name) &&
        value.length <= MAX_HEADER_VALUE_LENGTH &&
        !/[\r\n\0]/.test(value)
    );
    // The runtime omits the deployment on step dispatches and continuations: they belong to the
    // deployment sending them, so a promotion never moves an in-flight run to new code.
    const pin = opts.deploymentId ?? options.deploymentId ?? readEnv('GIGADRIVE_DEPLOYMENT_ID');
    const input: QueueMessageInput = {
      body,
      contentType: 'application/json',
      headers: { ...Object.fromEntries(forwarded.slice(0, MAX_HEADERS - Object.keys(own).length)), ...own },
      ...(delaySeconds === undefined ? {} : { delaySeconds }),
      ...(groupKey !== undefined && delaySeconds === undefined ? { groupKey } : {}),
      ...(opts.idempotencyKey ? { deduplicationKey: await deduplicationKeyFor(opts.idempotencyKey) } : {}),
      ...(pin && UUID.test(pin) ? { deploymentId: pin } : {}),
    };
    return { input, bytes };
  };

  const queue: WorkflowQueue<TMessageId>['queue'] = async (queueName, message, opts) => {
    const { input } = await toMessage(queueName, message, opts);
    const physical = await physicalQueue(queueName);
    const result = await withSendRetry(() => resource().send(physical, input, { ...scope, autoCreate: false }));
    if (result.messageId === null) throw new Error(`Workflow message was refused: ${result.error}`);
    return { messageId: result.messageId as TMessageId };
  };

  const wholeSeconds = (seconds: number, max: number): string => String(Math.min(Math.max(0, Math.ceil(seconds)), max));

  /** Delivers the same message again after about `seconds`, without spending an attempt. */
  const defer = (seconds: number): Response =>
    Response.json(
      { timeoutSeconds: seconds },
      { headers: { [QUEUE_RESPONSE_HEADERS.retryAfter]: wholeSeconds(seconds, MAX_DELAY_SECONDS) } }
    );

  /** The same, spending an attempt. An early redelivery is fine: the runtime looks at the log and asks again. */
  const retryLater = (seconds: number): Response =>
    Response.json(
      { timeoutSeconds: seconds },
      { status: 503, headers: { 'retry-after': wholeSeconds(seconds, MAX_RETRY_AFTER_SECONDS) } }
    );

  return {
    queueAuthMode: 'skip',

    getDeploymentId: () => Promise.resolve(options.deploymentId ?? readEnv('GIGADRIVE_DEPLOYMENT_ID') ?? 'local'),

    isDeploymentUnavailableError: (error) =>
      error instanceof ApiError &&
      (error.reason === 'deployment_mismatch' || /is not a deployment of this environment/.test(error.message)),

    queue,

    async queueBatch(queueName, messages) {
      type Entry = Awaited<ReturnType<WorkflowQueue<TMessageId>['queueBatch']>>[number];
      const results = new Array<Entry>(messages.length);
      const failure = (error: unknown): Entry => ({
        messageId: null,
        error: error instanceof Error ? error.message : String(error),
        retryable: isTransientSendError(error),
      });

      const batches: { index: number; input: QueueMessageInput }[][] = [];
      let batchBytes = Infinity;
      for (const [index, { message, opts }] of messages.entries()) {
        let encoded: Awaited<ReturnType<typeof toMessage>>;
        try {
          encoded = await toMessage(queueName, message, opts);
        } catch (error) {
          // One message that does not fit fails alone.
          results[index] = failure(error);
          continue;
        }
        const { input, bytes } = encoded;
        const batch = batches.at(-1);
        if (batch && batch.length < MAX_BATCH_MESSAGES && batchBytes + bytes <= MAX_BATCH_BYTES) {
          batch.push({ index, input });
          batchBytes += bytes;
        } else {
          batches.push([{ index, input }]);
          batchBytes = bytes;
        }
      }

      const physical = await physicalQueue(queueName);
      const outcomes = await Promise.allSettled(
        batches.map(async (batch) => {
          const inputs = batch.map(({ input }) => input);
          const sent = await withSendRetry(() =>
            resource().sendBatch(physical, inputs, { ...scope, autoCreate: false })
          );
          for (const [position, { index }] of batch.entries()) {
            const result = sent[position];
            if (!result)
              results[index] = { messageId: null, error: 'The queue did not answer for it', retryable: true };
            else if (result.messageId === null)
              results[index] = { messageId: null, error: result.error, retryable: result.retryable };
            else results[index] = { messageId: result.messageId as TMessageId };
          }
        })
      );
      const failed = outcomes.flatMap((outcome, position) =>
        outcome.status === 'rejected' ? [{ batch: batches[position], reason: outcome.reason as unknown }] : []
      );
      // Rejecting is for a send of which nothing is known to have arrived.
      if (failed.length > 0 && failed.length === batches.length) throw failed[0].reason;
      for (const { batch, reason } of failed) for (const { index } of batch) results[index] = failure(reason);
      return results;
    },

    createQueueHandler(queueNamePrefix, handler) {
      return async (request) => {
        const invocationStartedAt = Date.now();
        const messageId = request.headers.get(QUEUE_DELIVERY_HEADERS.messageId);
        const physicalName = request.headers.get(QUEUE_DELIVERY_HEADERS.name);
        const attempt = Number(request.headers.get(QUEUE_DELIVERY_HEADERS.attempt) ?? '1');
        const queueName = request.headers.get(WORKFLOW_QUEUE_NAME_HEADER);
        if (!messageId || !physicalName || !queueName) {
          return Response.json({ error: 'Missing required headers' }, { status: 400 });
        }
        const body = new Uint8Array(await request.arrayBuffer());

        if (!options.allowUnsigned) {
          const secret = options.signingSecret ?? readSigningSecret();
          const valid =
            secret !== undefined &&
            (await verifyQueueSignature(request.headers.get(QUEUE_SIGNATURE_HEADER), {
              secret,
              queue: physicalName,
              messageId,
              attempt,
              body,
            }));
          if (!valid) return Response.json({ error: 'Invalid queue signature' }, { status: 401 });
        }
        // The physical queue name is signed; the Workflow queue name rides in a header, so both must agree.
        if (physicalName !== queueNamePrefix || !queueName.startsWith(queueNamePrefix)) {
          return Response.json({ error: 'Unhandled queue' }, { status: 400 });
        }

        let message: unknown;
        try {
          message = decodeWorkflowMessage(utf8Decode(body));
        } catch {
          return Response.json(
            { error: 'Malformed workflow message' },
            { status: 422, headers: { [QUEUE_RESPONSE_HEADERS.action]: 'dead-letter' } }
          );
        }

        try {
          if (request.headers.has(DELAYED_WAKE_HEADER) && serializedRunIdOf(message) !== undefined) {
            // The delay is over: take a place in the run's group. The key makes a repeat of this delivery a no-op.
            await queue(queueName, message, { idempotencyKey: `wake:${messageId}` });
            return Response.json({ ok: true });
          }

          const createdAt = Number(request.headers.get(QUEUE_DELIVERY_HEADERS.createdAt) ?? Number.NaN);
          const result = await handler(message, {
            attempt,
            deliveryCount: attempt,
            ...(Number.isFinite(createdAt) ? { createdAt: new Date(createdAt) } : {}),
            queueName,
            messageId: messageId as TMessageId,
            requestId: request.headers.get('x-request-id') ?? undefined,
            invocationStartedAt,
          });
          if (isRecord(message) && message.invoke === true) return Response.json({ result });

          const timeoutSeconds = isRecord(result) ? result.timeoutSeconds : undefined;
          if (typeof timeoutSeconds !== 'number') return Response.json({ ok: true });
          // Acknowledging would end the run here, so a delay that is not a number of seconds becomes the longest retry.
          const seconds = Number.isFinite(timeoutSeconds) ? timeoutSeconds : MAX_RETRY_AFTER_SECONDS;

          if (seconds === 0 && isRecord(message) && serializedRunIdOf(message) !== undefined) {
            // A handoff: the run goes on in a fresh invocation, and this delivery must not count as a failed
            // attempt. Redelivering for free would report a first delivery again, so a new message continues it.
            await queue(queueName, continuationOf(message), {
              idempotencyKey: `handoff:${messageId}:${String(attempt)}`,
            });
            return Response.json({ ok: true });
          }
          // The next delivery has to know that it is not the first, or the runtime takes its shortcut for a new
          // run over a log that already holds progress. Past that, sleeps and retries are free: how often a step
          // retries is the step's to decide, not the queue's. Only an orchestrator that keeps standing down
          // (spec version 9 and later) has to run out of attempts.
          return attempt === 1 || serializedRunIdOf(message) !== undefined ? retryLater(seconds) : defer(seconds);
        } catch (error) {
          return Response.json(String(error), { status: 500 });
        }
      };
    },
  };
}
