import { createClient, type Client, type Config } from '@libsql/client';

/** Settings passed through to `createClient` of `@libsql/client`, apart from the URL and token. */
export type DatabaseOptions = Omit<Config, 'url' | 'authToken'>;

/**
 * Thrown by {@link database} when the name is invalid or the connection
 * variables for the database are not set.
 */
export class DatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConfigurationError';
  }
}

const DATABASE_NAME = /^[a-z][a-z0-9-]{0,62}$/;

const readEnv = (name: string): string | undefined => {
  if (typeof process === 'undefined' || !process.env) return undefined;
  const value = process.env[name];
  return value === '' ? undefined : value;
};

/**
 * Connects to a SQLite database of the current environment and returns a
 * `@libsql/client` {@link Client}. Each environment has its own database for
 * every name declared under `services` in `gigadrive.yaml`.
 *
 * With a name, the connection comes from `GIGADRIVE_DATABASE_<NAME>_URL` and
 * `GIGADRIVE_DATABASE_<NAME>_TOKEN`, where `<NAME>` is the name upper-cased
 * with `-` replaced by `_`. Without a name, it comes from the database named
 * `main`, falling back to `LIBSQL_URL` and `LIBSQL_AUTH_TOKEN`, which are set
 * when the environment has exactly one database. For local development, set
 * either pair yourself, for example `LIBSQL_URL=file:local.db`.
 *
 * Needs `@libsql/client` installed next to `@gigadrive/sdk`. Every call creates
 * a new client, so create one per process and reuse it.
 *
 * @param name - Name of the database as declared in `gigadrive.yaml`. Omit it for the default database.
 * @param options - Further `@libsql/client` settings, such as `intMode`.
 * @returns A client connected to the database
 * @throws {DatabaseConfigurationError} When the name is invalid or the connection variables are not set
 * @example
 * ```ts
 * import { database } from '@gigadrive/sdk/database';
 *
 * const db = database();
 * const { rows } = await db.execute('SELECT 1 AS ok');
 * ```
 */
export function database(name?: string, options: DatabaseOptions = {}): Client {
  if (name !== undefined && !DATABASE_NAME.test(name)) {
    throw new DatabaseConfigurationError(
      `Invalid database name '${name}'. Use the name from gigadrive.yaml: a lowercase letter, then up to 62 lowercase letters, digits or hyphens.`
    );
  }

  const prefix = `GIGADRIVE_DATABASE_${(name ?? 'main').toUpperCase().replace(/-/g, '_')}`;
  const candidates: Array<[url: string, token: string]> = [[`${prefix}_URL`, `${prefix}_TOKEN`]];
  if (name === undefined) candidates.push(['LIBSQL_URL', 'LIBSQL_AUTH_TOKEN']);

  for (const [urlVariable, tokenVariable] of candidates) {
    const url = readEnv(urlVariable);
    if (url !== undefined) {
      return createClient({ ...options, url, authToken: readEnv(tokenVariable) });
    }
  }

  const checked = candidates.map(([urlVariable]) => urlVariable).join(' or ');
  throw new DatabaseConfigurationError(
    name === undefined
      ? `No database is configured: ${checked} is not set. Declare a database under services in gigadrive.yaml and redeploy, or set LIBSQL_URL for local development.`
      : `Database '${name}' is not configured: ${checked} is not set. Declare it under services in gigadrive.yaml and redeploy, or set the variable for local development.`
  );
}
