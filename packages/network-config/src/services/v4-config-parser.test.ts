import { NodeServices } from '@effect/platform-node';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { Effect, FileSystem, Layer } from 'effect';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { NormalizedConfig, NormalizedConfigEntrypoint, NormalizedConfigRoute } from '../normalized-config';
import { postProcessConfig } from '../parse-config';
import { AVAILABLE_REGIONS } from '../regions';
import { makeTestFs, TestPathLayer } from '../test-utils';
import type { ConfigV4 } from '../v4';
import { RawConfigReader } from './raw-config-reader';
import { getFunctionSettings, V4ConfigParser } from './v4-config-parser';
import { VercelBuildOutputParser } from './vercel-build-output-parser';

/** Load the example.yaml fixture as a raw object. */
const loadExample = (): Record<string, unknown> => {
  const content = fs.readFileSync(path.join(__dirname, '../v4/example.yaml'), 'utf8');
  return parseYaml(content) as Record<string, unknown>;
};

const withTempFunctionProject = async <T>(run: (projectFolder: string) => Promise<T>): Promise<T> => {
  const projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'network-config-v4-'));
  try {
    fs.mkdirSync(path.join(projectFolder, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(projectFolder, 'dist/main.js'), 'exports.handler = () => {}');
    fs.writeFileSync(path.join(projectFolder, 'dist/health.js'), 'exports.handler = () => {}');
    return await run(projectFolder);
  } finally {
    fs.rmSync(projectFolder, { recursive: true, force: true });
  }
};

const requireAssets = (result: NormalizedConfig): NonNullable<NormalizedConfig['assets']> => {
  if (result.assets == null) throw new Error('Expected assets to be defined');
  return result.assets;
};

const requireAssetPaths = (result: NormalizedConfig): string[] => {
  const paths = requireAssets(result).paths;
  if (paths == null) throw new Error('Expected asset paths to be defined');
  return paths;
};

const requireEntrypoint = (result: NormalizedConfig, index = 0): NormalizedConfigEntrypoint => {
  const entrypoint = result.entrypoints[index];
  if (entrypoint == null) throw new Error(`Expected entrypoint at index ${index}`);
  return entrypoint;
};

const requireRoute = (result: NormalizedConfig, index = 0): NormalizedConfigRoute => {
  const route = result.routes[index];
  if (route == null) throw new Error(`Expected route at index ${index}`);
  return route;
};

describe('V4ConfigParser', () => {
  it('check if example matches schema', () => {
    const config = loadExample();

    const schemaFile = fs.readFileSync(path.join(__dirname, '../v4/schema.json'), 'utf8');
    const schema = JSON.parse(schemaFile);

    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const valid = validate(config);

    expect(valid).toBe(true);
    expect(config).toMatchObject({
      version: 4,
      regions: ['global'],
      build_commands: ['bun install'],
    });
  });

  it('should parse a V4 config into NormalizedConfig', async () => {
    const config = loadExample() as unknown as ConfigV4;
    const projectFolder = path.join(__dirname, '../v4');

    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(NodeServices.layer)
      )
    );

    expect(result.regions).toEqual(AVAILABLE_REGIONS);
    expect(result.commands).toEqual(['bun install']);
  });

  it('normalizes managed services and deterministic File Storage bucket declarations', async () => {
    const config: ConfigV4 = {
      version: 4,
      services: {
        databases: { main: null, analytics: { engine: 'sqlite' } },
        storage: {
          buckets: {
            uploads: null,
            assets: { visibility: 'public' },
            backups: {},
          },
        },
      },
    };

    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, path.join(__dirname, '../v4'))).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(NodeServices.layer)
      )
    );

    expect(result.services).toEqual([
      {
        type: 'storage',
        buckets: [
          { name: 'assets', visibility: 'public' },
          { name: 'backups', visibility: 'private' },
          { name: 'uploads', visibility: 'private' },
        ],
      },
      { type: 'database', name: 'analytics', engine: 'sqlite' },
      { type: 'database', name: 'main', engine: 'sqlite' },
    ]);
  });

  it('normalizes the list form of services into one database entry each, defaulting the name to main', async () => {
    const config: ConfigV4 = {
      version: 4,
      services: [
        { type: 'database', name: 'reports-2024' },
        { type: 'database' },
        { type: 'database', name: 'cache', engine: 'sqlite' },
      ],
    };

    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, path.join(__dirname, '../v4'))).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(NodeServices.layer)
      )
    );

    expect(result.services).toEqual([
      { type: 'database', name: 'cache', engine: 'sqlite' },
      { type: 'database', name: 'main', engine: 'sqlite' },
      { type: 'database', name: 'reports-2024', engine: 'sqlite' },
    ]);
  });

  it('leaves services undefined for an empty list', async () => {
    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse({ version: 4, services: [] }, path.join(__dirname, '../v4'))).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(NodeServices.layer)
      )
    );

    expect(result.services).toBeUndefined();
  });

  it('validates database declarations against the published schema', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../v4/schema.json'), 'utf8'));
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const withServices = (services: unknown) => validate({ version: 4, services });

    // List form
    expect(withServices([{ type: 'database' }])).toBe(true);
    expect(withServices([{ type: 'database', name: 'main', engine: 'sqlite' }])).toBe(true);
    expect(withServices([{ type: 'database', name: 'a' }])).toBe(true);
    expect(withServices([{ type: 'database', name: `a${'b'.repeat(62)}` }])).toBe(true);
    expect(withServices([])).toBe(true);
    expect(withServices([{ name: 'main' }])).toBe(false);
    expect(withServices([{ type: 'storage' }])).toBe(false);
    expect(withServices([{ type: 'database', engine: 'postgres' }])).toBe(false);
    expect(withServices([{ type: 'database', size: 10 }])).toBe(false);
    expect(withServices(['database'])).toBe(false);
    for (const name of ['', 'Main', '1st', '-main', 'my_db', 'my db', `a${'b'.repeat(63)}`]) {
      expect(withServices([{ type: 'database', name }])).toBe(false);
    }

    // Object form
    expect(withServices({ databases: { main: null, 'reports-2024': { engine: 'sqlite' } } })).toBe(true);
    expect(withServices({ databases: {}, storage: { buckets: { uploads: null } } })).toBe(true);
    expect(withServices({ databases: { Main: null } })).toBe(false);
    expect(withServices({ databases: { main: { engine: 'mysql' } } })).toBe(false);
    expect(withServices({ databases: { main: { name: 'other' } } })).toBe(false);
    expect(withServices({ databases: ['main'] })).toBe(false);

    // Not available yet
    expect(withServices({ redis: null })).toBe(false);
    expect(withServices({ postgres: { postgresVersion: '17' } })).toBe(false);
    expect(withServices('database')).toBe(false);
  });

  it('preserves an explicitly empty File Storage desired state', async () => {
    const config: ConfigV4 = {
      version: 4,
      services: { storage: { buckets: {} } },
    };

    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, path.join(__dirname, '../v4'))).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(NodeServices.layer)
      )
    );

    expect(result.services).toEqual([{ type: 'storage', buckets: [] }]);
  });

  it('normalizes queue declarations: durations to seconds, schedule bodies to strings, sorted by name', async () => {
    const config: ConfigV4 = {
      version: 4,
      services: {
        queues: {
          jobs: null,
          emails: {
            consumer: '/api/queues/emails',
            visibilityTimeout: '2m',
            retention: '4d',
            maxAttempts: 5,
            retryBackoff: { min: 10, max: '1h' },
            deduplicationWindow: '12h',
            concurrency: 10,
            rateLimit: { count: 50 },
            deadLetter: false,
            schedules: {
              'weekly-report': { cron: '@weekly', body: 'plain text', contentType: 'text/plain' },
              'daily-digest': {
                cron: '0 8 * * MON-FRI',
                timezone: 'Europe/Berlin',
                body: { kind: 'digest' },
                headers: { 'x-source': 'cron' },
                enabled: false,
              },
            },
          },
        },
      },
    };

    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, path.join(__dirname, '../v4'))).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(NodeServices.layer)
      )
    );

    expect(result.services).toEqual([
      {
        type: 'queues',
        queues: [
          {
            name: 'emails',
            consumer: '/api/queues/emails',
            visibilityTimeoutSeconds: 120,
            retentionSeconds: 345_600,
            maxAttempts: 5,
            retryBackoffMinSeconds: 10,
            retryBackoffMaxSeconds: 3_600,
            deduplicationWindowSeconds: 43_200,
            concurrency: 10,
            rateLimit: { count: 50, periodSeconds: 1 },
            deadLetter: false,
            schedules: [
              {
                name: 'daily-digest',
                cron: '0 8 * * MON-FRI',
                timezone: 'Europe/Berlin',
                body: '{"kind":"digest"}',
                headers: { 'x-source': 'cron' },
                enabled: false,
              },
              { name: 'weekly-report', cron: '@weekly', body: 'plain text', contentType: 'text/plain' },
            ],
          },
          { name: 'jobs' },
        ],
      },
    ]);
  });

  it('labels a plain-text schedule body as text and accepts fractional and zero durations', async () => {
    const config: ConfigV4 = {
      version: 4,
      services: {
        queues: {
          digests: {
            retryBackoff: { min: 0, max: '1.5h' },
            schedules: { nightly: { cron: '@daily', body: 'digest' } },
          },
        },
      },
    };
    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, path.join(__dirname, '../v4'))).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(NodeServices.layer)
      )
    );
    expect(result.services).toEqual([
      {
        type: 'queues',
        queues: [
          {
            name: 'digests',
            retryBackoffMinSeconds: 0,
            retryBackoffMaxSeconds: 5_400,
            schedules: [{ name: 'nightly', cron: '@daily', body: 'digest', contentType: 'text/plain; charset=utf-8' }],
          },
        ],
      },
    ]);
  });

  it.each([
    [{ path: '/jobs/run' }, '/jobs/run'],
    [{}, '/api/workflows'],
    [null, '/api/workflows'],
  ])('normalizes the workflows declaration %j', async (workflows, servedAt) => {
    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) =>
        parser.parse({ version: 4, services: { workflows } }, path.join(__dirname, '../v4'))
      ).pipe(Effect.provide(V4ConfigParser.Default), Effect.provide(NodeServices.layer))
    );
    expect(result.services).toEqual([{ type: 'workflows', path: servedAt }]);
  });

  it('validates workflow declarations against the published schema', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../v4/schema.json'), 'utf8'));
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const withWorkflows = (workflows: unknown) => validate({ version: 4, services: { workflows } });

    expect(withWorkflows(null)).toBe(true);
    expect(withWorkflows({ path: '/api/workflows' })).toBe(true);
    expect(withWorkflows({ path: 'api/workflows' })).toBe(false);
    expect(withWorkflows({ path: 'https://example.com/hook' })).toBe(false);
    expect(withWorkflows({ path: '//example.com/hook' })).toBe(false);
    expect(withWorkflows({ timeout: '5m' })).toBe(false);
  });

  it('validates queue declarations against the published schema', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../v4/schema.json'), 'utf8'));
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const withQueues = (queues: unknown) => validate({ version: 4, services: { queues } });

    expect(
      withQueues({ emails: { consumer: '/api/queues/emails', retention: '4d', rateLimit: { count: 5, period: '1m' } } })
    ).toBe(true);
    expect(withQueues({ 'orders.v2': null })).toBe(true);
    expect(withQueues({ emails: { deduplicationWindow: 0, retryBackoff: { max: '1.5h' } } })).toBe(true);
    expect(withQueues({ emails: { consumer: 'https://example.com/hook' } })).toBe(false);
    expect(withQueues({ emails: { retention: '10 minutes' } })).toBe(false);
    expect(withQueues({ emails: { maxAttempts: 0 } })).toBe(false);
    expect(withQueues({ 'bad name': null })).toBe(false);
    expect(withQueues({ emails: { schedules: { digest: { timezone: 'UTC' } } } })).toBe(false);
    expect(withQueues({ emails: { unknownSetting: true } })).toBe(false);
  });

  it('getFunctionSettings', () => {
    const config = loadExample();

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

  it('should preserve function includeFiles and excludeFiles as package rules', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
            includeFiles: ['maxmind/**'],
            excludeFiles: ['**/*.map'],
          },
        },
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).package).toEqual({
        includeFiles: ['maxmind/**'],
        excludeFiles: ['**/*.map'],
      });
    });
  });

  it('should default Node functions to response streaming', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
          },
        },
        routes: [{ source: '/*', destination: 'dist/main.js' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).streaming).toBe(true);
      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION_STREAMING');
    });
  });

  it('should preserve Bun functions as response streaming by default', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'bun-1',
          },
        },
        routes: [{ source: '/*', destination: 'dist/main.js' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).streaming).toBe(true);
      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION_STREAMING');
    });
  });

  it('should allow explicitly disabling function streaming', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
            streaming: false,
          },
        },
        routes: [{ source: '/*', destination: 'dist/main.js' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).streaming).toBe(false);
      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION');
    });
  });

  it('should preserve explicitly enabled function streaming and route handlers', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
            streaming: true,
          },
        },
        routes: [{ source: '/*', destination: 'dist/main.js' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).streaming).toBe(true);
      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION_STREAMING');
    });
  });

  it('should match streaming function routes with absolute destinations', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
          },
        },
        routes: [{ source: '/*', destination: '/dist/main.js' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION_STREAMING');
    });
  });

  it('should match streaming function routes with substituted destinations', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      fs.mkdirSync(path.join(projectFolder, 'pages'), { recursive: true });
      fs.writeFileSync(path.join(projectFolder, 'pages/user.tsx'), 'exports.handler = () => {}');

      const config: ConfigV4 = {
        version: 4,
        functions: {
          'pages/*.tsx': {
            runtime: 'node-22',
          },
        },
        routes: [{ source: '/pages/(.*)', destination: '/pages/$1.tsx?name=$1' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION_STREAMING');
    });
  });

  it('should match streaming function routes with nested substituted destinations', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      fs.mkdirSync(path.join(projectFolder, 'pages/blog'), { recursive: true });
      fs.writeFileSync(path.join(projectFolder, 'pages/blog/post.tsx'), 'exports.handler = () => {}');

      const config: ConfigV4 = {
        version: 4,
        functions: {
          'pages/**/*.tsx': {
            runtime: 'node-22',
          },
        },
        routes: [{ source: '/pages/(.*)', destination: '/pages/$1.tsx' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION_STREAMING');
    });
  });

  it('should match streaming function routes with named substituted destinations', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      fs.mkdirSync(path.join(projectFolder, 'sites/acme'), { recursive: true });
      fs.writeFileSync(path.join(projectFolder, 'sites/acme/index.js'), 'exports.handler = () => {}');

      const config: ConfigV4 = {
        version: 4,
        functions: {
          'sites/*/index.js': {
            runtime: 'node-22',
          },
        },
        routes: [{ source: '/sites/(?<tenant>.*)', destination: '/sites/$tenant/index.js' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION_STREAMING');
    });
  });

  it('should use non-streaming handlers for substituted routes with mixed streaming entrypoints', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      fs.mkdirSync(path.join(projectFolder, 'pages'), { recursive: true });
      fs.writeFileSync(path.join(projectFolder, 'pages/user.tsx'), 'exports.handler = () => {}');
      fs.writeFileSync(path.join(projectFolder, 'pages/admin.tsx'), 'exports.handler = () => {}');

      const config: ConfigV4 = {
        version: 4,
        functions: {
          'pages/*.tsx': {
            runtime: 'node-22',
          },
          'pages/admin.*': {
            streaming: false,
          },
        },
        routes: [{ source: '/pages/(.*)', destination: '/pages/$1.tsx' }],
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      const admin = result.entrypoints.find((entrypoint) => entrypoint.path === 'pages/admin.tsx');
      expect(admin?.streaming).toBe(false);
      expect(requireRoute(result).handler).toBe('SERVERLESS_FUNCTION');
    });
  });

  it('should normalize scalar includeFiles and excludeFiles into package rule arrays', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
            includeFiles: 'maxmind/**',
            excludeFiles: '**/*.map',
          },
        },
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).package).toEqual({
        includeFiles: ['maxmind/**'],
        excludeFiles: ['**/*.map'],
      });
    });
  });

  it('should preserve package rules when only includeFiles is configured', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
            includeFiles: ['maxmind/**'],
          },
        },
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).package).toEqual({
        includeFiles: ['maxmind/**'],
        excludeFiles: undefined,
      });
    });
  });

  it('should preserve package rules when only excludeFiles is configured', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
            excludeFiles: ['**/*.map'],
          },
        },
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).package).toEqual({
        includeFiles: undefined,
        excludeFiles: ['**/*.map'],
      });
    });
  });

  it('should not create package metadata when includeFiles and excludeFiles are absent', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/main.js': {
            runtime: 'node-22',
          },
        },
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      expect(requireEntrypoint(result).package).toBeUndefined();
    });
  });

  it('should merge package rules from broad function settings into matching concrete functions', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const config: ConfigV4 = {
        version: 4,
        functions: {
          'dist/*.js': {
            runtime: 'node-22',
            includeFiles: ['shared/**'],
            excludeFiles: ['**/*.map'],
          },
          'dist/main.js': {
            memory: 512,
            includeFiles: ['maxmind/**'],
          },
        },
      };

      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(NodeServices.layer)
        )
      );

      const main = result.entrypoints.find((entrypoint) => entrypoint.path === 'dist/main.js');
      const health = result.entrypoints.find((entrypoint) => entrypoint.path === 'dist/health.js');

      expect(main).toMatchObject({
        memory: 512,
        package: {
          includeFiles: ['maxmind/**'],
          excludeFiles: ['**/*.map'],
        },
      });
      expect(health?.package).toEqual({
        includeFiles: ['shared/**'],
        excludeFiles: ['**/*.map'],
      });
    });
  });

  it('should collect assets from nested directories', async () => {
    const testFs = makeTestFs({
      '/project/public/index.html': '<html></html>',
      '/project/public/css/style.css': 'body{}',
      '/project/public/images/logo.png': 'png-data',
      '/project/public/images/icons/favicon.ico': 'ico-data',
    });

    const config: ConfigV4 = {
      version: 4,
      assets: 'public',
    };

    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, '/project')).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(Layer.merge(testFs, TestPathLayer))
      )
    );

    const assets = requireAssets(result);
    expect(requireAssetPaths(result)).toEqual([
      'public/css/style.css',
      'public/images/icons/favicon.ico',
      'public/images/logo.png',
      'public/index.html',
    ]);
    expect(assets.prefixToStrip).toBe('public/');
  });

  it('should filter disallowed asset extensions', async () => {
    const testFs = makeTestFs({
      '/project/public/index.html': '<html></html>',
      '/project/public/.htaccess': 'deny all',
      '/project/public/.htpasswd': 'user:pass',
    });

    const config: ConfigV4 = {
      version: 4,
      assets: 'public',
    };

    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, '/project')).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(Layer.merge(testFs, TestPathLayer))
      )
    );

    expect(requireAssetPaths(result)).toEqual(['public/index.html']);
  });

  it('should terminate when directory structure contains a symlink loop', async () => {
    // Simulate a symlink loop: a directory entry that always contains another
    // subdirectory with the same name, creating an infinite chain of paths like
    // /project/public/loop/loop/loop/...
    // The depth limit (MAX_ASSET_DEPTH = 100) prevents infinite recursion.
    let readDirCalls = 0;

    const loopFs = Layer.succeed(FileSystem.FileSystem, {
      exists: (p: string) => Effect.succeed(p === '/project/public' || p.startsWith('/project/public/')),
      readFileString: () => Effect.fail(new Error('Not implemented')),
      readDirectory: (p: string) => {
        readDirCalls++;
        if (p === '/project/public' || p.startsWith('/project/public/')) {
          // Every directory contains a file and another directory, simulating a symlink loop
          return Effect.succeed(['file.txt', 'loop']);
        }
        return Effect.succeed([]);
      },
      stat: (p: string) => {
        if (p.endsWith('/file.txt')) {
          return Effect.succeed({ type: 'File' } as unknown as FileSystem.File.Info);
        }
        if (p.endsWith('/loop') || p === '/project/public') {
          return Effect.succeed({ type: 'Directory' } as unknown as FileSystem.File.Info);
        }
        return Effect.fail(new Error(`Not found: ${p}`));
      },
    } as unknown as FileSystem.FileSystem);

    const config: ConfigV4 = {
      version: 4,
      assets: 'public',
    };

    const result = await Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, '/project')).pipe(
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(Layer.merge(loopFs, TestPathLayer))
      )
    );

    // The function should terminate (not hang) and collect files up to the depth limit.
    // With depth limit of 100, we expect 101 readDirectory calls (depth 0 through 100).
    expect(readDirCalls).toBe(101);
    const assetPaths = requireAssetPaths(result);
    expect(assetPaths.length).toBeGreaterThan(0);
    expect(assetPaths.length).toBeLessThanOrEqual(101);
  });
});

describe('V4ConfigParser containers', () => {
  // Parsed and post-processed, as every caller sees a config: the catch-all
  // route and the route warnings are decided on the final config.
  const parse = (config: ConfigV4, files: Record<string, string> = {}) =>
    Effect.runPromise(
      Effect.result(
        V4ConfigParser.use((parser) => parser.parse(config, '/project')).pipe(
          Effect.flatMap((parsed) => postProcessConfig(parsed, '/project')),
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(VercelBuildOutputParser.Default),
          Effect.provide(RawConfigReader.Default),
          Effect.provide(Layer.merge(makeTestFs(files), TestPathLayer))
        )
      )
    );

  it('serves every path from a lone container function', async () => {
    const result = await parse({ version: 4, containers: { web: { image: 'nginx:1.27', port: 80 } } });

    if (result._tag === 'Failure') throw new Error(result.failure.message);
    expect(result.success.entrypoints).toEqual([
      {
        path: 'container:web',
        displayName: 'web',
        runtime: 'docker',
        memory: 512,
        maxDuration: 30,
        streaming: true,
        container: { name: 'web', source: { type: 'registry', reference: 'nginx:1.27' }, port: 80 },
      },
    ]);
    expect(result.success.routes).toEqual([
      {
        path: '/*',
        destination: 'container:web',
        handler: 'SERVERLESS_FUNCTION_STREAMING',
        headers: {},
        methods: ['ANY'],
        positiveRequirements: undefined,
        negativeRequirements: undefined,
        status: undefined,
      },
    ]);
    expect(result.success.warnings).toEqual([]);
    expect(result.success.sidecars).toBeUndefined();
  });

  it('routes explicitly declared destinations to container functions', async () => {
    const result = await parse({
      version: 4,
      containers: {
        api: { image: 'acme/api', streaming: false },
        admin: { image: 'acme/admin' },
        cron: { image: 'acme/cron', schedule: 'rate(1 hour)' },
      },
      routes: [{ source: '/api/*', destination: '/container:api' }],
    });

    if (result._tag === 'Failure') throw new Error(result.failure.message);
    expect(result.success.routes.map((route) => [route.path, route.destination, route.handler])).toEqual([
      ['/api/*', '/container:api', 'SERVERLESS_FUNCTION'],
    ]);
    expect(result.success.warnings).toEqual([
      "Container function 'admin' has no route and no schedule, so nothing reaches it. Add a route with destination 'container:admin'.",
    ]);
  });

  it('does not add a catch-all next to static assets', async () => {
    const result = await parse(
      { version: 4, assets: 'public', containers: { api: { image: 'acme/api' } } },
      { '/project/public/index.html': '<html></html>' }
    );

    if (result._tag === 'Failure') throw new Error(result.failure.message);
    expect(result.success.routes).toEqual([]);
  });

  it('carries sidecars next to file functions', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const result = await Effect.runPromise(
        V4ConfigParser.use((parser) =>
          parser.parse(
            {
              version: 4,
              functions: { 'dist/main.js': { runtime: 'node-22' } },
              containers: { redis: { image: 'redis:7-alpine', sidecar: true, port: 6379 } },
            },
            projectFolder
          )
        ).pipe(Effect.provide(V4ConfigParser.Default), Effect.provide(NodeServices.layer))
      );

      expect(result.entrypoints.map((entrypoint) => entrypoint.path)).toEqual(['dist/main.js']);
      expect(result.sidecars).toEqual([
        { name: 'redis', source: { type: 'registry', reference: 'redis:7-alpine' }, port: 6379, memory: 256 },
      ]);
      expect(result.warnings).toEqual([]);
    });
  });

  it('refuses a sidecar on the port of a managed runtime', async () => {
    await withTempFunctionProject(async (projectFolder) => {
      const result = await Effect.runPromise(
        Effect.result(
          V4ConfigParser.use((parser) =>
            parser.parse(
              {
                version: 4,
                functions: { 'dist/main.js': { runtime: 'php-84' } },
                containers: { fpm: { image: 'acme/fpm', sidecar: true, port: 9000 } },
              },
              projectFolder
            )
          ).pipe(Effect.provide(V4ConfigParser.Default), Effect.provide(NodeServices.layer))
        )
      );

      expect(result._tag === 'Failure' && result.failure.message).toBe(
        "Sidecar 'fpm' listens on port 9000, which the php-84 runtime of 'dist/main.js' uses inside the same microVM. Choose another port."
      );
    });
  });

  it('warns when sidecars have no function to run next to', async () => {
    const result = await parse({ version: 4, containers: { redis: { image: 'redis', sidecar: true } } });

    if (result._tag === 'Failure') throw new Error(result.failure.message);
    expect(result.success.warnings).toEqual([
      'Sidecars run next to functions, and this deployment has none, so no sidecar will start.',
    ]);
  });

  it('imports a Compose file and lets containers override its services', async () => {
    const result = await parse(
      {
        version: 4,
        compose: 'compose.yaml',
        containers: { cache: { image: 'valkey/valkey:8', sidecar: true, port: 6379 } },
      },
      {
        '/project/compose.yaml': 'services:\n  web:\n    build: .\n    ports: ["3000"]\n  cache:\n    image: redis\n',
        '/project/Dockerfile': 'FROM node:22',
      }
    );

    if (result._tag === 'Failure') throw new Error(result.failure.message);
    expect(result.success.entrypoints.map((entrypoint) => entrypoint.container)).toEqual([
      { name: 'web', source: { type: 'dockerfile', context: '.', dockerfile: 'Dockerfile' }, port: 3000 },
    ]);
    expect(result.success.sidecars).toEqual([
      { name: 'cache', source: { type: 'registry', reference: 'valkey/valkey:8' }, port: 6379, memory: 256 },
    ]);
    expect(result.success.routes.map((route) => route.destination)).toEqual(['container:web']);
  });
});

describe('V4ConfigParser runtime docker functions', () => {
  const withProject = async <T>(files: Record<string, string>, run: (projectFolder: string) => Promise<T>) => {
    const projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'network-config-docker-'));
    try {
      for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(projectFolder, file)), { recursive: true });
        fs.writeFileSync(path.join(projectFolder, file), content);
      }
      return await run(projectFolder);
    } finally {
      fs.rmSync(projectFolder, { recursive: true, force: true });
    }
  };
  const parseIn = (config: ConfigV4, projectFolder: string) =>
    Effect.runPromise(
      Effect.result(
        V4ConfigParser.use((parser) => parser.parse(config, projectFolder)).pipe(
          Effect.flatMap((parsed) => postProcessConfig(parsed, projectFolder)),
          Effect.provide(V4ConfigParser.Default),
          Effect.provide(VercelBuildOutputParser.Default),
          Effect.provide(RawConfigReader.Default),
          Effect.provide(NodeServices.layer)
        )
      )
    );

  it('builds a Dockerfile listed under functions and routes to it by its path', async () => {
    await withProject({ Dockerfile: 'FROM node:22', 'dist/main.js': 'exports.handler = () => {}' }, async (dir) => {
      const result = await parseIn(
        {
          version: 4,
          functions: { Dockerfile: { runtime: 'docker', port: 3000 }, 'dist/main.js': { runtime: 'node-22' } },
          containers: { redis: { image: 'redis:7-alpine', sidecar: true, port: 6379 } },
          routes: [
            { source: '/api/*', destination: 'dist/main.js' },
            { source: '/*', destination: '/Dockerfile' },
          ],
        },
        dir
      );

      if (result._tag === 'Failure') throw new Error(result.failure.message);
      expect(result.success.entrypoints).toEqual([
        expect.objectContaining({ path: 'dist/main.js', runtime: 'node-22', memory: 128 }),
        {
          path: 'container:app',
          displayName: 'app',
          runtime: 'docker',
          memory: 512,
          maxDuration: 30,
          streaming: true,
          container: {
            name: 'app',
            source: { type: 'dockerfile', context: '.', dockerfile: 'Dockerfile' },
            port: 3000,
          },
        },
      ]);
      expect(result.success.routes.map((route) => [route.path, route.destination, route.handler])).toEqual([
        ['/api/*', 'dist/main.js', 'SERVERLESS_FUNCTION_STREAMING'],
        ['/*', 'container:app', 'SERVERLESS_FUNCTION_STREAMING'],
      ]);
      expect(result.success.sidecars).toEqual([
        { name: 'redis', source: { type: 'registry', reference: 'redis:7-alpine' }, port: 6379, memory: 256 },
      ]);
      expect(result.success.warnings).toEqual([]);
    });
  });

  it('turns every Dockerfile a glob matches into its own function, with the settings it declares', async () => {
    await withProject(
      { 'services/api/Dockerfile': 'FROM node:22', 'services/worker/Dockerfile.prod': 'FROM node:22' },
      async (dir) => {
        const result = await parseIn(
          {
            version: 4,
            functions: {
              'services/*/Dockerfile*': { runtime: 'docker', memory: 1024, max_duration: 120, streaming: false },
              'services/worker/Dockerfile.prod': { schedule: 'rate(1 hour)' },
            },
            routes: [{ source: '/api/*', destination: 'services/api/Dockerfile' }],
          },
          dir
        );

        if (result._tag === 'Failure') throw new Error(result.failure.message);
        expect(result.success.entrypoints).toEqual([
          {
            path: 'container:api',
            displayName: 'api',
            runtime: 'docker',
            memory: 1024,
            maxDuration: 120,
            streaming: false,
            container: {
              name: 'api',
              source: { type: 'dockerfile', context: 'services/api', dockerfile: 'Dockerfile' },
            },
          },
          {
            path: 'container:worker-prod',
            displayName: 'worker-prod',
            runtime: 'docker',
            memory: 1024,
            maxDuration: 120,
            streaming: false,
            schedule: 'rate(1 hour)',
            container: {
              name: 'worker-prod',
              source: { type: 'dockerfile', context: 'services/worker', dockerfile: 'Dockerfile.prod' },
            },
          },
        ]);
        expect(result.success.routes.map((route) => route.destination)).toEqual(['container:api']);
        expect(result.success.warnings).toEqual([]);
      }
    );
  });

  it('carries the HTTP limits a Dockerfile function declares, also from a broader pattern', async () => {
    await withProject({ 'api/Dockerfile': 'FROM node:22', 'web/Dockerfile': 'FROM node:22' }, async (dir) => {
      const result = await parseIn(
        {
          version: 4,
          functions: {
            '*/Dockerfile': { runtime: 'docker', http_max_wait: 15 },
            'api/Dockerfile': { http_max_concurrency: 1 },
          },
        },
        dir
      );

      if (result._tag === 'Failure') throw new Error(result.failure.message);
      const byPath = new Map(result.success.entrypoints.map((entrypoint) => [entrypoint.path, entrypoint]));
      expect(byPath.get('container:api')).toMatchObject({ httpMaxConcurrency: 1, httpMaxWaitSeconds: 15 });
      expect(byPath.get('container:web')).toMatchObject({ httpMaxWaitSeconds: 15 });
      expect(byPath.get('container:web')).not.toHaveProperty('httpMaxConcurrency');
    });
  });

  it('serves every path from a lone Dockerfile function and names the file in its warnings', async () => {
    await withProject({ 'app/Dockerfile': 'FROM nginx', 'cron/Dockerfile': 'FROM alpine' }, async (dir) => {
      const lone = await parseIn({ version: 4, functions: { 'app/Dockerfile': { runtime: 'docker' } } }, dir);
      if (lone._tag === 'Failure') throw new Error(lone.failure.message);
      expect(lone.success.routes.map((route) => [route.path, route.destination])).toEqual([['/*', 'container:app']]);

      const two = await parseIn({ version: 4, functions: { '*/Dockerfile': { runtime: 'docker' } } }, dir);
      if (two._tag === 'Failure') throw new Error(two.failure.message);
      expect(two.success.routes).toEqual([]);
      expect(two.success.warnings).toEqual([
        "Container function 'app' has no route and no schedule, so nothing reaches it. Add a route with destination 'container:app'.",
        "Container function 'cron' has no route and no schedule, so nothing reaches it. Add a route with destination 'container:cron'.",
      ]);
    });
  });

  it('refuses settings that do not apply, and names that collide', async () => {
    await withProject(
      { Dockerfile: 'FROM nginx', 'a/web/Dockerfile': 'FROM nginx', 'b/web/Dockerfile': 'FROM nginx', 'main.js': '' },
      async (dir) => {
        const message = async (config: ConfigV4) => {
          const result = await parseIn(config, dir);
          return result._tag === 'Failure' ? result.failure.message : undefined;
        };

        expect(await message({ version: 4, functions: { 'main.js': { runtime: 'node-22', port: 3000 } } })).toBe(
          "Function 'main.js' sets port, which only applies to 'runtime: docker'."
        );
        expect(
          await message({ version: 4, functions: { Dockerfile: { runtime: 'docker', includeFiles: 'assets/**' } } })
        ).toBe(
          "Function 'Dockerfile' runs a Dockerfile, so includeFiles do not apply. Copy files in the Dockerfile instead."
        );
        expect(await message({ version: 4, functions: { '*/web/Dockerfile': { runtime: 'docker' } } })).toBe(
          "Functions 'a/web/Dockerfile' and 'b/web/Dockerfile' would both be named 'web'. Declare one of them under 'containers' with an explicit name."
        );
        expect(
          await message({
            version: 4,
            functions: { Dockerfile: { runtime: 'docker' } },
            containers: { app: { image: 'redis', sidecar: true } },
          })
        ).toBe(
          "Function 'Dockerfile' runs as container 'app', which 'containers' or the Compose file already declares. Rename one of them."
        );
      }
    );
  });
});

describe('V4ConfigParser crons', () => {
  const parse = (config: ConfigV4, files: Record<string, string> = {}) =>
    Effect.runPromise(
      V4ConfigParser.use((parser) => parser.parse(config, '/project')).pipe(
        Effect.flatMap((parsed) => postProcessConfig(parsed, '/project')),
        Effect.provide(V4ConfigParser.Default),
        Effect.provide(VercelBuildOutputParser.Default),
        Effect.provide(RawConfigReader.Default),
        Effect.provide(Layer.merge(makeTestFs(files), TestPathLayer))
      )
    );

  const validate = (crons: unknown) => {
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../v4/schema.json'), 'utf8'));
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    return ajv.compile(schema)({ version: 4, crons });
  };

  it('keeps cron jobs for the function that serves every path, with whitespace collapsed', async () => {
    const result = await parse({
      version: 4,
      containers: { web: { image: 'acme/web', port: 3000 } },
      crons: [
        { path: '/api/cron', schedule: '0 5 * * *' },
        { path: '/api/cleanup?scope=all', schedule: '*/15  *  * * 1-5' },
      ],
    });

    expect(result.crons).toEqual([
      { path: '/api/cron', schedule: '0 5 * * *' },
      { path: '/api/cleanup?scope=all', schedule: '*/15 * * * 1-5' },
    ]);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('keeps an explicitly empty list, so it can switch off the cron jobs of vercel.json', async () => {
    const result = await parse({ version: 4, containers: { web: { image: 'acme/web' } }, crons: [] });

    expect(result.crons).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('leaves crons out when the config file does not declare them', async () => {
    const result = await parse({ version: 4, containers: { web: { image: 'acme/web' } }, crons: null });

    expect(result).not.toHaveProperty('crons');
  });

  it('reports a schedule whose fields are out of range as a config error', async () => {
    const result = await parse({
      version: 4,
      containers: { web: { image: 'acme/web' } },
      crons: [
        { path: '/api/ok', schedule: '0 5 * * *' },
        { path: '/api/minute', schedule: '75 * * * *' },
        { path: '/api/month', schedule: '0 0 1 13 *' },
        { path: '/api/backwards', schedule: '0 10-2 * * *' },
      ],
    });

    expect(result.crons).toEqual([{ path: '/api/ok', schedule: '0 5 * * *' }]);
    expect(result.errors).toEqual([
      'Cron job 2 in the config file (/api/minute at "75 * * * *") is invalid: minute "75" is outside 0-59.',
      'Cron job 3 in the config file (/api/month at "0 0 1 13 *") is invalid: month "13" is outside 1-12.',
      'Cron job 4 in the config file (/api/backwards at "0 10-2 * * *") is invalid: hour "10-2" starts after it ends.',
    ]);
  });

  it('skips cron jobs with a warning when no function serves every path', async () => {
    const result = await parse(
      { version: 4, assets: 'public', crons: [{ path: '/api/cron', schedule: '0 5 * * *' }] },
      { '/project/public/index.html': '<html></html>' }
    );

    expect(result.crons).toBeUndefined();
    expect(result.warnings).toContain(
      'Cron jobs need one function that serves every path, such as a Next.js server, and this deployment has none, so they are skipped. Use a `schedule` on a function instead.'
    );
  });

  it('validates cron jobs against the published schema', () => {
    expect(validate([{ path: '/api/cron', schedule: '0 5 * * *' }])).toBe(true);
    expect(validate([{ path: '/api/cron?x=1', schedule: '*/10 0-6,22-23 1,15 * 1-5' }])).toBe(true);
    expect(validate(null)).toBe(true);
    expect(validate([])).toBe(true);
    // Vercel's shape only: a path relative to the host, a five-field numeric expression.
    expect(validate([{ path: 'api/cron', schedule: '0 5 * * *' }])).toBe(false);
    expect(validate([{ path: '/api/cron', schedule: '0 5 * * MON' }])).toBe(false);
    expect(validate([{ path: '/api/cron', schedule: '@daily' }])).toBe(false);
    expect(validate([{ path: '/api/cron', schedule: '0 0 5 * * *' }])).toBe(false);
    expect(validate([{ path: '/api/cron', schedule: 'rate(1 hour)' }])).toBe(false);
    expect(validate([{ path: '/api/cron' }])).toBe(false);
    expect(validate([{ path: '/api/cron', schedule: '0 5 * * *', method: 'POST' }])).toBe(false);
    expect(validate([{ path: `/${'a'.repeat(512)}`, schedule: '0 5 * * *' }])).toBe(false);
    expect(validate(Array.from({ length: 101 }, () => ({ path: '/api/cron', schedule: '0 5 * * *' })))).toBe(false);
  });
});
