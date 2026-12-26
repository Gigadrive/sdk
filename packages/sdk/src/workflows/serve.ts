import { ConfigurationError } from '../errors';
import { utf8Decode } from '../queues/encoding';
import { QUEUE_DELIVERY_HEADERS, QUEUE_RESPONSE_HEADERS, readSigningSecret } from '../queues/queue';
import { QUEUE_SIGNATURE_HEADER, QUEUE_SIGNING_SECRET_ENV, verifyQueueSignature } from '../queues/signature';
import type { WorkflowScopeOptions, WorkflowTurnsApi } from '../resources/workflows';
import { platformWorkflows } from './backend';
import { definitionOf, describeWorkflow, toStartInput, type WorkflowDefinition } from './definition';
import { executeTurn } from './engine';

/** Options for {@link serve}. */
export interface ServeOptions extends WorkflowScopeOptions {
  /** A `GigadriveClient`. By default one that is configured from the environment. */
  client?: { readonly workflows: WorkflowTurnsApi };
  /** Signing secret of the platform's requests. Defaults to `GIGADRIVE_QUEUE_SIGNING_SECRET`, which deployments receive. */
  signingSecret?: string;
  /** Accept unsigned requests. Only for tests: anyone who can reach the route could then run your workflows. */
  allowUnsigned?: boolean;
}

/** The queue name in the signature of a request that asks which workflows a deployment has. */
const MANIFEST_SIGNATURE_NAME = '$workflows-manifest';
const QUEUE_PREFIX = 'workflow.';
/** The platform names every request to a deployment with it, and files log lines under that name. */
const REQUEST_ID_HEADER = 'x-request-id';
const PROTOCOL = 1;

type Message =
  | { kind: 'manifest' }
  | { kind: 'turn'; runId: string; turn: number }
  | { kind: 'schedule'; schedule: string; input?: unknown };

const parseMessage = (body: Uint8Array): Message | null => {
  let value: unknown;
  try {
    value = JSON.parse(utf8Decode(body));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || !('kind' in value)) return null;
  if (value.kind === 'manifest') return { kind: 'manifest' };
  if (value.kind === 'turn' && 'runId' in value && 'turn' in value) {
    const { runId, turn } = value;
    return typeof runId === 'string' && typeof turn === 'number' ? { kind: 'turn', runId, turn } : null;
  }
  if (value.kind === 'schedule' && 'schedule' in value && typeof value.schedule === 'string') {
    return { kind: 'schedule', schedule: value.schedule, input: 'input' in value ? value.input : undefined };
  }
  return null;
};

const refuse = (status: number, error: string) => Response.json({ error }, { status });

/** Tells the platform that trying again is of no use. It fails the run with this reason. */
const giveUp = (reason: string) =>
  Response.json(
    { error: reason },
    { status: 422, headers: { [QUEUE_RESPONSE_HEADERS.action]: 'dead-letter', [QUEUE_RESPONSE_HEADERS.error]: reason } }
  );

/**
 * Builds the route that Gigadrive Network runs your workflows through. One route
 * serves all of them; name it in `gigadrive.yaml` as `services.workflows.path`.
 *
 * `POST` takes a web standard `Request` and returns a `Response`, like a Next.js
 * route handler. Every request is checked against the environment's signing secret.
 *
 * @example
 * ```ts
 * // app/api/workflows/route.ts
 * import { serve } from '@gigadrive/sdk/workflows';
 * import { crawlSite, sendDigest } from '@/workflows';
 *
 * export const { POST } = serve([crawlSite, sendDigest]);
 * export const maxDuration = 300;
 * ```
 */
export const serve = (
  workflows: readonly { readonly name: string }[],
  { client, applicationId, environment, signingSecret, allowUnsigned = false }: ServeOptions = {}
): { POST: (request: Request) => Promise<Response> } => {
  const served = new Map<string, WorkflowDefinition>();
  for (const workflow of workflows) {
    if (served.has(workflow.name)) throw new ConfigurationError(`Two workflows are named "${workflow.name}"`);
    served.set(workflow.name, definitionOf(workflow));
  }
  const api = () => client?.workflows ?? platformWorkflows();
  const scope: WorkflowScopeOptions = { applicationId, environment };

  /** Refuses a request that the platform did not sign. */
  const checkSignature = async (request: Request, body: Uint8Array): Promise<Response | null> => {
    if (allowUnsigned) return null;
    const secret = signingSecret ?? readSigningSecret();
    if (!secret) {
      console.error(
        `[gigadrive] Rejected a workflow request: ${QUEUE_SIGNING_SECRET_ENV} is not set. Deployments receive it automatically.`
      );
      return refuse(500, 'The signing secret is not configured');
    }
    const valid = await verifyQueueSignature(request.headers.get(QUEUE_SIGNATURE_HEADER), {
      secret,
      queue: request.headers.get(QUEUE_DELIVERY_HEADERS.name) ?? '',
      messageId: request.headers.get(QUEUE_DELIVERY_HEADERS.messageId) ?? '',
      attempt: Number(request.headers.get(QUEUE_DELIVERY_HEADERS.attempt) ?? '1'),
      body,
    });
    return valid ? null : refuse(401, 'Invalid signature');
  };

  const runTurn = async (
    definition: WorkflowDefinition,
    { runId, turn }: Extract<Message, { kind: 'turn' }>,
    headers: Headers
  ): Promise<Response> => {
    const deploymentId = headers.get(QUEUE_DELIVERY_HEADERS.deploymentId);
    const requestId = headers.get(REQUEST_ID_HEADER);
    const begun = await api().beginTurn(
      runId,
      {
        turn,
        messageId: headers.get(QUEUE_DELIVERY_HEADERS.messageId) ?? '',
        grouped: headers.has(QUEUE_DELIVERY_HEADERS.groupKey),
        maxAttempts: definition.manifest.maxAttempts,
        ...(deploymentId ? { deploymentId } : {}),
        ...(requestId ? { requestId } : {}),
      },
      scope
    );
    if (begun.status === 'skip') return Response.json({ status: 'skipped', reason: begun.reason });
    if (begun.status === 'busy') {
      return Response.json(
        { status: 'busy' },
        { headers: { [QUEUE_RESPONSE_HEADERS.retryAfter]: String(begun.retryAfterSeconds) } }
      );
    }
    const deadline = Number(headers.get(QUEUE_DELIVERY_HEADERS.deadline));
    const status = await executeTurn({
      definition,
      turn: begun,
      api: {
        start: (workflow, run) => api().start(workflow, run, scope),
        startBatch: (workflow, runs) => api().startBatch(workflow, runs, scope),
      },
      deadline: Number.isFinite(deadline) && deadline > 0 ? deadline : null,
      send: (checkpoint) => api().checkpoint(runId, { turn, epoch: begun.epoch, ...checkpoint }, scope),
    });
    return Response.json({ status });
  };

  /** Lists the workflows, and the schedules that cannot start runs. */
  const describeWorkflows = async (): Promise<Response> => {
    const described = await Promise.all([...served.values()].map(describeWorkflow));
    const problems = described.flatMap((workflow) => workflow.problems);
    return Response.json({
      protocol: PROTOCOL,
      workflows: described.map(({ manifest }) => manifest),
      ...(problems.length > 0 ? { problems } : {}),
    });
  };

  /** Starts the run of a schedule. The message's id keeps a second delivery from starting another. */
  const startScheduled = async (
    definition: WorkflowDefinition,
    { schedule, input }: Extract<Message, { kind: 'schedule' }>,
    headers: Headers
  ): Promise<Response> => {
    const { name } = definition.manifest;
    const options = { idempotencyKey: `$schedule:${headers.get(QUEUE_DELIVERY_HEADERS.messageId) ?? ''}` };
    const start = await toStartInput(definition, input, options).catch((error: unknown) => {
      // Nobody reads the answer to a schedule. The run starts anyway and fails where it can be seen.
      console.error(
        `[gigadrive] Schedule "${schedule}" of workflow "${name}" has an input it cannot start with`,
        error
      );
      return toStartInput({ ...definition, schema: undefined, concurrencyKey: () => undefined }, input, options);
    });
    const { runId } = await api().start(name, { ...start, schedule }, scope);
    return Response.json({ status: 'started', runId });
  };

  return {
    async POST(request) {
      const { headers } = request;
      const queue = headers.get(QUEUE_DELIVERY_HEADERS.name);
      if (!queue || !headers.has(QUEUE_DELIVERY_HEADERS.messageId)) return refuse(400, 'Not a workflow request');
      const body = new Uint8Array(await request.arrayBuffer());
      const refused = await checkSignature(request, body);
      if (refused) return refused;

      const message = parseMessage(body);
      if (message?.kind === 'manifest' && queue === MANIFEST_SIGNATURE_NAME) {
        return describeWorkflows();
      }
      const name = queue.startsWith(QUEUE_PREFIX) ? queue.slice(QUEUE_PREFIX.length) : null;
      if (name === null || message === null || message.kind === 'manifest') {
        return refuse(400, 'Not a workflow request');
      }
      const definition = served.get(name);
      if (!definition) {
        return giveUp(
          `This deployment does not serve a workflow named "${name}". Add it to the list given to serve().`
        );
      }
      try {
        return message.kind === 'turn'
          ? await runTurn(definition, message, headers)
          : await startScheduled(definition, message, headers);
      } catch (error) {
        // The platform delivers the message again, and the run goes on from its last saved step.
        console.error(`[gigadrive] Workflow "${name}" could not be executed`, error);
        return refuse(500, error instanceof Error ? error.message : String(error));
      }
    },
  };
};
