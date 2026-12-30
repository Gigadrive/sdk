import { ConfigurationError } from '../errors';

/** Stands in for `@gigadrive/sdk/flags` in bundles for the browser, so that a mistake is easy to understand. */
export const createFlags = (): never => {
  throw new ConfigurationError(
    '@gigadrive/sdk/flags works only on a server, because the rules can name your users. Decide flags there and pass the values to the browser.'
  );
};
