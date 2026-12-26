import { NodeServices } from '@effect/platform-node';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { Effect } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, test } from 'vitest';
import { parseConfig } from '../parse-config';
import { AVAILABLE_REGIONS } from '../regions';
import { AVAILABLE_RUNTIMES } from '../runtime';
import { NetworkConfigLive } from '../services';
import { getFunctionSettings } from '../services/v4-config-parser';
import type { ConfigV4 } from '../v4';
import { schema } from './schema';

/**
 * Thin compat helper: reads a YAML/JSON file using the real filesystem
 * for fixture-based tests that need raw parsed config (not NormalizedConfig).
 */
async function readFixture(filePath: string): Promise<Record<string, unknown>> {
  const content = fs.readFileSync(filePath, 'utf8');
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') {
    return JSON.parse(content) as Record<string, unknown>;
  }
  const { parse: parseYaml } = await import('yaml');
  return parseYaml(content) as Record<string, unknown>;
}

const createSchemaValidator = () => {
  const schemaFile = fs.readFileSync(path.join(__dirname, 'schema.json'), 'utf8');
  const ajv = new Ajv({ allErrors: true });
  addFormats(ajv);
  return ajv.compile(JSON.parse(schemaFile));
};

describe('parse config v4', function () {
  test('keeps the published JSON schema aligned with the TypeScript source', function () {
    const schemaFile = fs.readFileSync(path.join(__dirname, 'schema.json'), 'utf8');
    expect(JSON.parse(schemaFile)).toEqual(schema);
  });

  test('check if example matches schema', async function () {
    const exampleFile = path.join(__dirname, 'example.yaml');
    const config = await readFixture(exampleFile);

    const schemaFile = fs.readFileSync(path.join(__dirname, 'schema.json'), 'utf8');
    const schema = JSON.parse(schemaFile);

    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);

    const valid = validate(config);

    if (!valid) {
      console.error('Validation errors:', validate.errors);
    }

    expect(valid).toBe(true);
    expect(config).toMatchObject({
      version: 4,
      regions: ['global'],
      build_commands: ['bun install'],
      functions: {
        'src/*.ts': {
          memory: 128,
          max_duration: 15,
          runtime: 'bun-1',
          symlinks: {
            'var/log': '/tmp/logs',
          },
        },
        'src/cron.ts': {
          schedule: 'rate(5 minutes)',
        },
      },
      routes: expect.arrayContaining([
        expect.objectContaining({
          source: '/api/*',
          destination: 'src/api.ts',
        }),
      ]),
      services: {
        databases: { main: null },
        storage: {
          buckets: {
            assets: { visibility: 'public' },
            uploads: null,
          },
        },
      },
    });
  });

  test('check if example passes validation', async function () {
    const exampleFile = path.join(__dirname, 'example.yaml');
    const projectFolder = path.dirname(exampleFile);

    const config = await Effect.runPromise(
      parseConfig(exampleFile, projectFolder).pipe(
        Effect.provide(NetworkConfigLive),
        Effect.provide(NodeServices.layer)
      )
    );

    expect(config).toMatchObject({
      regions: AVAILABLE_REGIONS,
      commands: ['bun install'],
      services: [
        {
          type: 'storage',
          buckets: [
            { name: 'assets', visibility: 'public' },
            { name: 'uploads', visibility: 'private' },
          ],
        },
        { type: 'database', name: 'main', engine: 'sqlite' },
      ],
      sidecars: [
        {
          name: 'cache',
          source: { type: 'registry', reference: 'redis:7-alpine' },
          port: 6379,
          command: ['redis-server', '--save', ''],
          memory: 256,
        },
      ],
    });
  });

  it('accepts valid File Storage bucket declarations', function () {
    const validate = createSchemaValidator();

    expect(
      validate({
        version: 4,
        services: {
          storage: {
            buckets: {
              assets: null,
              'public-assets': { visibility: 'public' },
              uploads: {},
            },
          },
        },
      })
    ).toBe(true);
  });

  it.each([
    'ab',
    'a'.repeat(64),
    'User-Uploads',
    'user uploads',
    '-uploads',
    'uploads-',
    '0197b2f4-5e70-7f3b-9d5c-555555555555',
  ])('rejects invalid File Storage bucket name %s', function (name) {
    const validate = createSchemaValidator();

    expect(
      validate({
        version: 4,
        services: { storage: { buckets: { [name]: null } } },
      })
    ).toBe(false);
  });

  it('rejects unknown bucket settings and visibility values', function () {
    const validate = createSchemaValidator();

    expect(
      validate({
        version: 4,
        services: { storage: { buckets: { assets: { visibility: 'authenticated' } } } },
      })
    ).toBe(false);
    expect(
      validate({
        version: 4,
        services: { storage: { buckets: { assets: { slug: 'global-assets' } } } },
      })
    ).toBe(false);
  });

  it('accepts invocation durations up to eight hours and rejects larger values', function () {
    const schemaFile = fs.readFileSync(path.join(__dirname, 'schema.json'), 'utf8');
    const schema = JSON.parse(schemaFile);
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const config = {
      version: 4,
      functions: {
        'src/server.ts': {
          max_duration: 28_800,
        },
      },
    };

    expect(validate(config)).toBe(true);
    expect(
      validate({
        ...config,
        functions: { 'src/server.ts': { max_duration: 28_801 } },
      })
    ).toBe(false);
    expect(
      validate({
        ...config,
        functions: { 'src/server.ts': { max_duration: 0 } },
      })
    ).toBe(false);
  });

  describe.each([
    ['http_max_concurrency', 32],
    ['http_max_wait', 30],
  ])('%s', function (key, maximum) {
    const validate = createSchemaValidator();
    const inFunction = (value: unknown) => validate({ version: 4, functions: { 'src/render.ts': { [key]: value } } });
    const inContainer = (value: unknown) =>
      validate({ version: 4, containers: { web: { image: 'nginx', [key]: value } } });

    it.each([1, 2, maximum])('accepts %j', function (value) {
      expect(inFunction(value)).toBe(true);
      expect(inContainer(value)).toBe(true);
    });

    it.each([0, -1, maximum + 1, 1.5, '1', null, true])('rejects %j', function (value) {
      expect(inFunction(value)).toBe(false);
      expect(inContainer(value)).toBe(false);
    });
  });

  test('accepts container functions and sidecars', function () {
    const validate = createSchemaValidator();

    const valid = validate({
      version: 4,
      compose: 'docker-compose.yml',
      containers: {
        web: {
          build: { context: '.', dockerfile: 'Dockerfile', target: 'prod', args: { VERSION: '1' } },
          port: 3000,
          command: 'node server.js',
          entrypoint: ['tini', '--'],
          env: { NODE_ENV: 'production' },
          working_dir: '/app',
          user: 'node',
          memory: 1024,
          max_duration: 120,
          streaming: false,
          schedule: 'rate(1 hour)',
        },
        worker: { build: './worker' },
        redis: { image: 'redis:7-alpine', sidecar: true, port: 6379 },
      },
      routes: [{ source: '/*', destination: 'container:web' }],
    });

    expect(validate.errors).toBeNull();
    expect(valid).toBe(true);
  });

  test.each([
    ['both image and build', { web: { image: 'nginx', build: '.' } }],
    ['neither image nor build', { web: { port: 80 } }],
    ['an uppercase name', { Web: { image: 'nginx' } }],
    ['the reserved localhost name', { localhost: { image: 'nginx' } }],
    ['a relative working_dir', { web: { image: 'nginx', working_dir: 'app' } }],
    ['a port out of range', { web: { image: 'nginx', port: 70000 } }],
    ['an image with whitespace', { web: { image: 'nginx latest' } }],
    ['an unknown key', { web: { image: 'nginx', volumes: ['/data'] } }],
    ['an invalid schedule', { web: { image: 'nginx', schedule: 'every hour' } }],
    ['too little memory', { web: { image: 'nginx', memory: 64 } }],
    ['fractional memory', { web: { image: 'nginx', memory: 512.5 } }],
    ['a numeric name', { 1234: { image: 'nginx' } }],
    ['a name starting with a digit', { '1web': { image: 'nginx' } }],
    ['a name with a dot', { 'web.app': { image: 'nginx' } }],
    ['an empty user', { web: { image: 'nginx', user: '' } }],
    ['a negative numeric user', { web: { image: 'nginx', user: -1 } }],
    ['a fractional numeric user', { web: { image: 'nginx', user: 1000.5 } }],
  ])('rejects a container with %s', function (_label, containers) {
    const validate = createSchemaValidator();

    expect(validate({ version: 4, containers })).toBe(false);
  });

  test('accepts a numeric user and names that start with a letter', function () {
    const validate = createSchemaValidator();

    expect(validate({ version: 4, containers: { a: { image: 'nginx', user: 1000 } } })).toBe(true);
    expect(validate({ version: 4, containers: { web_1: { image: 'nginx', user: 0 } } })).toBe(true);
    expect(validate({ version: 4, containers: { 'w-2': { image: 'nginx', user: '1000:1000' } } })).toBe(true);
  });

  test('accepts a Dockerfile function with a port', function () {
    const validate = createSchemaValidator();

    expect(validate({ version: 4, functions: { Dockerfile: { runtime: 'docker', port: 3000, memory: 512 } } })).toBe(
      true
    );
    expect(validate({ version: 4, functions: { 'api/index.js': { runtime: 'node-22' } } })).toBe(true);
  });

  test('accepts every available runtime, including node-26', function () {
    const validate = createSchemaValidator();

    for (const runtime of AVAILABLE_RUNTIMES) {
      expect(validate({ version: 4, functions: { 'api/index.js': { runtime } } }), runtime).toBe(true);
    }
    expect(AVAILABLE_RUNTIMES).toContain('node-26');
  });

  test.each([
    ['an unknown runtime', { Dockerfile: { runtime: 'dockerfile' } }],
    ['a fractional port', { Dockerfile: { runtime: 'docker', port: 80.5 } }],
    ['a port out of range', { Dockerfile: { runtime: 'docker', port: 0 } }],
  ])('rejects a function with %s', function (_label, functions) {
    const validate = createSchemaValidator();

    expect(validate({ version: 4, functions })).toBe(false);
  });

  test('getFunctionSettings', async () => {
    const exampleFile = path.join(__dirname, 'example.yaml');
    const config = await readFixture(exampleFile);

    expect(getFunctionSettings('src/index.ts', config as unknown as ConfigV4)).toEqual({
      runtime: 'bun-1',
      memory: 128,
      max_duration: 15,
      schedule: undefined,
      excludeFiles: undefined,
      includeFiles: undefined,
      symlinks: {
        'var/log': '/tmp/logs',
      },
    });

    expect(getFunctionSettings('src/cron.ts', config as unknown as ConfigV4)).toEqual({
      runtime: 'bun-1',
      memory: 128,
      max_duration: 15,
      schedule: 'rate(5 minutes)',
      excludeFiles: undefined,
      includeFiles: undefined,
      symlinks: {
        'var/log': '/tmp/logs',
      },
    });

    expect(getFunctionSettings('app/test.ts', config as unknown as ConfigV4)).toBeUndefined();

    expect(getFunctionSettings('test/index.ts', config as unknown as ConfigV4)).toBeUndefined();
  });
});

describe('parse config v4 HTTP limits', function () {
  const parseProject = async (functions: Record<string, unknown>) => {
    const projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'network-config-http-limits-'));
    try {
      fs.writeFileSync(path.join(projectFolder, 'app.js'), '');
      fs.writeFileSync(path.join(projectFolder, 'render.js'), '');
      const filePath = path.join(projectFolder, 'gigadrive.json');
      fs.writeFileSync(filePath, JSON.stringify({ version: 4, functions }));
      const config = await Effect.runPromise(
        parseConfig(filePath, projectFolder).pipe(Effect.provide(NetworkConfigLive), Effect.provide(NodeServices.layer))
      );
      // The build hands the config to the platform as JSON.
      expect(JSON.parse(JSON.stringify(config.entrypoints))).toEqual(config.entrypoints);
      return Object.fromEntries(config.entrypoints.map((entrypoint) => [entrypoint.path, entrypoint]));
    } finally {
      fs.rmSync(projectFolder, { recursive: true, force: true });
    }
  };

  it.each(AVAILABLE_RUNTIMES)('carries the limits of a %s function through parsing and JSON', async function (runtime) {
    const { 'render.js': render } = await parseProject({
      'render.js': { runtime, http_max_concurrency: 1, http_max_wait: 15 },
    });

    expect(render).toMatchObject({ runtime, httpMaxConcurrency: 1, httpMaxWaitSeconds: 15 });
  });

  it('leaves out each limit the config omits', async function () {
    const { 'app.js': app, 'render.js': render } = await parseProject({
      'app.js': { http_max_wait: 5 },
      'render.js': { runtime: 'node-22' },
    });

    expect(app).toHaveProperty('httpMaxWaitSeconds', 5);
    expect(app).not.toHaveProperty('httpMaxConcurrency');
    expect(render).not.toHaveProperty('httpMaxConcurrency');
    expect(render).not.toHaveProperty('httpMaxWaitSeconds');
    expect(render).toEqual({ path: 'render.js', runtime: 'node-22', memory: 128, maxDuration: 30, streaming: true });
  });

  it('merges the limits of overlapping patterns like any other setting', async function () {
    const { 'app.js': app, 'render.js': render } = await parseProject({
      '*.js': { http_max_concurrency: 8, http_max_wait: 5 },
      'render.js': { http_max_concurrency: 1 },
    });

    expect(app).toMatchObject({ httpMaxConcurrency: 8, httpMaxWaitSeconds: 5 });
    expect(render).toMatchObject({ httpMaxConcurrency: 1, httpMaxWaitSeconds: 5 });
  });

  it('fails to parse a limit outside its bounds and names the setting', async function () {
    await expect(parseProject({ 'app.js': { http_max_concurrency: 33 } })).rejects.toThrow(
      /http_max_concurrency must be <= 32/
    );
    await expect(parseProject({ 'app.js': { http_max_wait: 0.5 } })).rejects.toThrow(
      /http_max_wait must be integer|http_max_wait must be >= 1/
    );
  });
});

describe('parse config v4 services', function () {
  const parseYamlConfig = async (yaml: string) => {
    const projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'network-config-services-'));
    try {
      const filePath = path.join(projectFolder, 'gigadrive.yaml');
      fs.writeFileSync(filePath, yaml);
      return await Effect.runPromise(
        parseConfig(filePath, projectFolder).pipe(
          Effect.map((config) => ({ ok: true as const, config })),
          Effect.catchTag('ConfigSchemaValidationError', (error) => Effect.succeed({ ok: false as const, error })),
          Effect.provide(NetworkConfigLive),
          Effect.provide(NodeServices.layer)
        )
      );
    } finally {
      fs.rmSync(projectFolder, { recursive: true, force: true });
    }
  };

  it('parses the list form of services into database entries', async function () {
    const result = await parseYamlConfig(
      'version: 4\nservices:\n  - type: database\n  - type: database\n    name: analytics\n'
    );

    expect(result.ok && result.config.services).toEqual([
      { type: 'database', name: 'analytics', engine: 'sqlite' },
      { type: 'database', name: 'main', engine: 'sqlite' },
    ]);
  });

  it.each([
    ['redis', 'version: 4\nservices:\n  redis: ~\n', 'Redis is not available yet'],
    ['postgres', 'version: 4\nservices:\n  postgres:\n    postgresVersion: "17"\n', 'Postgres is not available yet'],
  ])('rejects services.%s as not available yet', async function (key, yaml, sentence) {
    const result = await parseYamlConfig(yaml);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain(sentence);
    expect(result.error.message).toContain('gigadrive.yaml is invalid');
    expect(result.error.validationErrors).toEqual([expect.stringMatching(new RegExp(`^/services/${key} ${sentence}`))]);
  });

  it('reports both Redis and Postgres when both are declared', async function () {
    const result = await parseYamlConfig('version: 4\nservices:\n  redis: ~\n  postgres: ~\n');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.validationErrors).toHaveLength(2);
  });

  it('rejects two databases with the same name, including two that default to main', async function () {
    const explicit = await parseYamlConfig(
      'version: 4\nservices:\n  - type: database\n    name: main\n  - type: database\n    name: other\n  - type: database\n    name: other\n'
    );
    const defaulted = await parseYamlConfig(
      'version: 4\nservices:\n  - type: database\n  - type: database\n    name: main\n'
    );

    expect(explicit.ok).toBe(false);
    expect(!explicit.ok && explicit.error.validationErrors).toEqual([
      "/services/2/name The database name 'other' is declared more than once. Give each database a unique name.",
    ]);
    expect(defaulted.ok).toBe(false);
    expect(!defaulted.ok && defaulted.error.validationErrors).toEqual([
      "/services/1/name The database name 'main' is declared more than once. Give each database a unique name.",
    ]);
  });

  it('still rejects malformed database entries through the schema', async function () {
    const result = await parseYamlConfig('version: 4\nservices:\n  - type: database\n    name: Main\n');

    expect(result.ok).toBe(false);
  });

  it('combines databases with storage buckets in the object form', async function () {
    const result = await parseYamlConfig(
      'version: 4\nservices:\n  databases:\n    main: ~\n  storage:\n    buckets:\n      uploads: ~\n'
    );

    expect(result.ok && result.config.services).toEqual([
      { type: 'storage', buckets: [{ name: 'uploads', visibility: 'private' }] },
      { type: 'database', name: 'main', engine: 'sqlite' },
    ]);
  });
});
