/**
 * The World the conformance suite's server loads: `createWorld()` as an app on the platform gets it, with
 * everything from the environment. The one addition tells the queue stand-in which server sent a message, which
 * the platform knows from the deployment.
 */

import { createWorld } from '../index.js';
import { CONSUMER_ORIGIN_HEADER } from './queue-server.js';

const send = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  if (process.env.GIGADRIVE_API_BASE_URL && request.url.startsWith(process.env.GIGADRIVE_API_BASE_URL)) {
    request.headers.set(CONSUMER_ORIGIN_HEADER, `http://127.0.0.1:${process.env.PORT ?? ''}`);
  }
  return send(request);
};

export { createWorld };
