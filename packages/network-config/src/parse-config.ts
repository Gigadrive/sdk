import { Effect } from 'effect';
import { ConfigSchemaValidationError, ConfigVersionError } from './errors';
import { filterFunctionsFromAssets } from './filter-functions-from-assets';
import { CONTAINER_RUNTIME, DEFAULT_DATABASE_NAME, type NormalizedConfig } from './normalized-config';
import { RawConfigReader } from './services/raw-config-reader';
import { SchemaValidator } from './services/schema-validator';
import { V4ConfigParser } from './services/v4-config-parser';
import { VercelBuildOutputParser } from './services/vercel-build-output-parser';
import type { ConfigV4 } from './v4';
import schemaV4 from './v4/schema.json';

export interface Config {
  version: number;
  env?: Record<string, string>;
}

/**
 * Finds `services` declarations that the JSON Schema would only reject with a
 * generic message: Redis and Postgres, which are not available yet, and
 * databases in the list form that share a name. It runs before schema
 * validation so these get a message that says what to change.
 *
 * @param services - The raw `services` value of the config file
 * @returns One entry per problem, with the JSON pointer of the offending value
 */
const findServiceProblems = (services: unknown): Array<{ path: string; message: string }> => {
  if (services == null || typeof services !== 'object') return [];

  if (!Array.isArray(services)) {
    const problems: Array<{ path: string; message: string }> = [];
    if ('redis' in services) {
      problems.push({
        path: '/services/redis',
        message: 'Redis is not available yet. Remove services.redis from the config file.',
      });
    }
    if ('postgres' in services) {
      problems.push({
        path: '/services/postgres',
        message:
          'Postgres is not available yet. Remove services.postgres from the config file, or declare a SQLite database under services.databases instead.',
      });
    }
    return problems;
  }

  const seen = new Set<string>();
  const problems: Array<{ path: string; message: string }> = [];
  services.forEach((entry: unknown, index) => {
    if (entry == null || typeof entry !== 'object') return;
    const { type, name = DEFAULT_DATABASE_NAME } = entry as { type?: unknown; name?: unknown };
    if (type !== 'database' || typeof name !== 'string') return;
    if (seen.has(name)) {
      problems.push({
        path: `/services/${index}/name`,
        message: `The database name '${name}' is declared more than once. Give each database a unique name.`,
      });
    }
    seen.add(name);
  });
  return problems;
};

/**
 * Parses a config file at the given path and validates it against the appropriate
 * JSON Schema, returning a NormalizedConfig **without** post-processing.
 *
 * Use {@link parseConfig} when you also want Vercel BOv3 merging, empty-deployment
 * checks, and function/asset deduplication applied automatically.
 *
 * @param filePath - Absolute path to the config file
 * @param projectFolder - Absolute path to the project root
 */
export const parseConfigRaw = Effect.fn('parseConfigRaw')(function* (filePath: string, projectFolder: string) {
  const rawReader = yield* RawConfigReader;
  const validator = yield* SchemaValidator;
  const v4Parser = yield* V4ConfigParser;

  const parsed = yield* rawReader.readRawConfig(filePath);
  const version = parsed.version as number;

  const schemaMap: Record<number, object> = {
    4: schemaV4,
  };

  const schema = schemaMap[version];

  if (!schema) {
    return yield* Effect.fail(
      new ConfigVersionError({
        message: `Config file at ${filePath} has an unsupported version: ${version}`,
        filePath,
        version,
      })
    );
  }

  const serviceProblems = findServiceProblems(parsed.services);
  if (serviceProblems.length > 0) {
    return yield* Effect.fail(
      new ConfigSchemaValidationError({
        message: `Config file at ${filePath} is invalid: ${serviceProblems.map((problem) => problem.message).join(' ')}`,
        filePath,
        validationErrors: serviceProblems.map((problem) => `${problem.path} ${problem.message}`),
      })
    );
  }

  yield* validator.validate(parsed, schema, filePath);

  return yield* v4Parser.parse(parsed as unknown as ConfigV4, projectFolder);
});

/** Options for {@link postProcessConfig} and {@link parseConfig}. */
export interface PostProcessConfigOptions {
  /**
   * The project's build commands have not run yet, as when the CLI checks a
   * source checkout before uploading it for a remote build. Build output such
   * as a static site's assets does not exist yet, so a config that resolves to
   * nothing deployable but has build commands only warns instead of failing.
   * Leave it off once the build has run.
   */
  buildPending?: boolean;
}

/**
 * Parses a config file at the given path, validates it against the appropriate
 * JSON Schema, converts it to a NormalizedConfig, and applies post-processing.
 *
 * @param filePath - Absolute path to the config file
 * @param projectFolder - Absolute path to the project root
 * @param options - See {@link PostProcessConfigOptions}
 */
export const parseConfig = Effect.fn('parseConfig')(function* (
  filePath: string,
  projectFolder: string,
  options: PostProcessConfigOptions = {}
) {
  const parseResult: NormalizedConfig = yield* parseConfigRaw(filePath, projectFolder);
  return yield* postProcessConfig(parseResult, projectFolder, options);
});

/**
 * Applies post-processing transformers to a NormalizedConfig:
 * - Vercel Build Output v3 (merges functions/routes from .vercel/output if present)
 * - Empty deployment validation
 * - Filter functions from assets
 *
 * @param config - The parsed NormalizedConfig
 * @param projectFolder - Absolute path to the project root
 * @param options - See {@link PostProcessConfigOptions}
 * @returns The post-processed NormalizedConfig
 */
export const postProcessConfig = Effect.fn('postProcessConfig')(function* (
  config: NormalizedConfig,
  projectFolder: string,
  options: PostProcessConfigOptions = {}
) {
  const vercelParser = yield* VercelBuildOutputParser;
  let result = yield* vercelParser.parse(config, projectFolder);
  const hasAssets =
    (result.assets?.paths?.length ?? 0) > 0 ||
    (result.assets?.prefixes?.length ?? 0) > 0 ||
    (result.assets?.manifests?.length ?? 0) > 0;

  // Container functions are judged on the final config, after a framework's
  // defaults and build output have been merged in, so that one declared next
  // to a detected framework neither replaces nor shadows the framework's app.
  const containerFunctions = result.entrypoints.filter((entrypoint) => entrypoint.runtime === CONTAINER_RUNTIME);
  const [onlyFunction] = result.entrypoints;
  if (
    onlyFunction !== undefined &&
    onlyFunction.runtime === CONTAINER_RUNTIME &&
    result.entrypoints.length === 1 &&
    result.routes.length === 0 &&
    !hasAssets
  ) {
    // A project that is nothing but one container function serves every path
    // from it, the way a project with one detected framework does.
    result = {
      ...result,
      routes: [
        {
          path: '/*',
          destination: onlyFunction.path,
          handler: onlyFunction.streaming === true ? 'SERVERLESS_FUNCTION_STREAMING' : 'SERVERLESS_FUNCTION',
          methods: ['ANY'],
          headers: {},
        },
      ],
    };
  } else {
    for (const entrypoint of containerFunctions) {
      const routed = result.routes.some((route) => route.destination.replace(/^\/+/, '') === entrypoint.path);
      if (!routed && entrypoint.schedule === undefined) {
        result.warnings.push(
          `Container function '${entrypoint.displayName ?? entrypoint.path}' has no route and no schedule, so nothing reaches it. Add a route with destination '${entrypoint.path}'.`
        );
      }
    }
  }
  // A cron job calls a path on the function that serves every path, the way
  // Vercel calls a Next.js app. Without such a function there is nothing to
  // call; a function `schedule` is the way to run one of several functions.
  if ((result.crons?.length ?? 0) > 0) {
    const servesEveryPath = result.routes.some(
      (route) =>
        route.path === '/*' &&
        result.entrypoints.some((entrypoint) => route.destination.replace(/^\/+/, '') === entrypoint.path)
    );
    if (!servesEveryPath) {
      result = {
        ...result,
        crons: undefined,
        warnings: [
          ...result.warnings,
          'Cron jobs need one function that serves every path, such as a Next.js server, and this deployment has none, so they are skipped. Use a `schedule` on a function instead.',
        ],
      };
    }
  }
  if ((result.sidecars?.length ?? 0) > 0 && result.entrypoints.length === 0) {
    result.warnings.push('Sidecars run next to functions, and this deployment has none, so no sidecar will start.');
  }

  // Stricter check first: no functions, no assets, AND no routes → error,
  // unless a build that has yet to run can still produce them.
  if (
    result.entrypoints.length === 0 &&
    !hasAssets &&
    result.routes.length === 0 &&
    options.buildPending === true &&
    result.commands.length > 0
  ) {
    result.warnings.push(
      'Nothing to deploy was found before the build, so the deployment relies on the build commands to produce it.'
    );
  } else if (result.entrypoints.length === 0 && !hasAssets && result.routes.length === 0) {
    result.errors.push(
      'The current project config does not resolve to any functions, assets or routes and can not be deployed.'
    );
  } else if (result.entrypoints.length === 0 && !hasAssets) {
    result.warnings.push('The current project does not have any functions or assets to deploy.');
  }

  result = filterFunctionsFromAssets(result);

  return result;
});
