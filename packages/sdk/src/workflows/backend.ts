import { readEnv } from '../auth/credential-provider';
import { GigadriveClient } from '../client';
import type { WorkflowsApi, WorkflowsResource } from '../resources/workflows';
import { LocalWorkflows } from './local';

const LOCAL = Symbol.for('gigadrive.workflows.local');

/**
 * Whether this is a development machine: no credentials, and not a production build.
 * With credentials in the environment, `trigger()` always starts real runs.
 */
const isLocal = () =>
  readEnv('NODE_ENV') !== 'production' &&
  !readEnv('GIGADRIVE_CLIENT_ID') &&
  !readEnv('GIGADRIVE_BEARER_TOKEN') &&
  !readEnv('GIGADRIVE_DEPLOYMENT_ID');

/** Runs workflows in this process. One per process, although a bundler may copy this module per route. */
const localWorkflows = (): WorkflowsApi => {
  const scope = globalThis as { [LOCAL]?: WorkflowsApi };
  if (!scope[LOCAL]) {
    console.info(
      '[gigadrive] No Gigadrive credentials found: workflows run inside this process, and their runs are lost when it stops. Schedules do not run.'
    );
    scope[LOCAL] = new LocalWorkflows();
  }
  return scope[LOCAL];
};

let client: GigadriveClient | undefined;

/** @internal The platform, with the credentials of the environment. Created on first use. */
export const platformWorkflows = (): WorkflowsResource => {
  client ??= new GigadriveClient();
  return client.workflows;
};

/**
 * Where a workflow without a client of its own starts its runs.
 *
 * @internal
 */
export const defaultWorkflowsApi = (): WorkflowsApi => (isLocal() ? localWorkflows() : platformWorkflows());
