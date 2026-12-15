import * as NodePath from '@effect/platform-node/NodePath';
import type { DetectionResult, NormalizedConfig } from '@gigadrive/network-config';
import { FrameworkNotDetectedError } from '@gigadrive/network-config';
import { Effect, FileSystem, Layer, References } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectConfigService } from './project-config';

// ---------------------------------------------------------------------------
// Mock @gigadrive/network-config — keep real service classes, mock functions
// ---------------------------------------------------------------------------

vi.mock('@gigadrive/network-config', async (importOriginal) => {
  const original = await importOriginal<typeof import('@gigadrive/network-config')>();
  return {
    ...original,
    parseConfig: vi.fn(),
    parseConfigRaw: vi.fn(),
    postProcessConfig: vi.fn(),
    detectFramework: vi.fn(),
    mergeWithFrameworkDefaults: vi.fn(),
  };
});

import {
  detectFramework,
  mergeWithFrameworkDefaults,
  NetworkConfigLive,
  parseConfig,
  parseConfigRaw,
  postProcessConfig,
} from '@gigadrive/network-config';

const mockedParseConfig = vi.mocked(parseConfig);
const mockedParseConfigRaw = vi.mocked(parseConfigRaw);
const mockedDetectFramework = vi.mocked(detectFramework);
const mockedPostProcessConfig = vi.mocked(postProcessConfig);
const mockedMergeWithFrameworkDefaults = vi.mocked(mergeWithFrameworkDefaults);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeNormalizedConfig = (overrides: Partial<NormalizedConfig> = {}): NormalizedConfig => ({
  warnings: [],
  errors: [],
  commands: [],
  entrypoints: [],
  routes: [],
  regions: ['us-east-1'],
  environmentVariables: {},
  ...overrides,
});

// Control which files exist in the stub filesystem. RawConfigReader.findConfig
// iterates over ALLOWED_CONFIG_NAMES and calls fs.exists for each.
let existingFiles: Set<string> = new Set();

const StubFileSystem = Layer.succeed(FileSystem.FileSystem, {
  exists: (filePath: string) => Effect.succeed(existingFiles.has(filePath)),
  realPath: (filePath: string) =>
    existingFiles.has(filePath) ? Effect.succeed(filePath) : Effect.fail(new Error('Not implemented in test stub')),
  readFileString: () => Effect.fail(new Error('Not implemented in test stub')),
  stat: () => Effect.fail(new Error('Not implemented in test stub')),
  readDirectory: () => Effect.succeed([]),
} as unknown as FileSystem.FileSystem);

// ProjectConfigService.Default includes NetworkConfigLive via dependencies,
// which needs FileSystem.FileSystem. We provide StubFileSystem to satisfy it.
// NetworkConfigLive is also merged so its services (RawConfigReader, SchemaValidator, etc.)
// are available for the runtime effects called by resolve (parseConfig, postProcessConfig).
const TestLayer = Layer.mergeAll(
  ProjectConfigService.Default,
  NetworkConfigLive,
  Layer.succeed(References.MinimumLogLevel, 'None')
).pipe(Layer.provideMerge(Layer.mergeAll(StubFileSystem, NodePath.layer)));

const runEffect = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof TestLayer>>) =>
  Effect.runPromise(Effect.provide(effect, TestLayer));

// Helper: make detectFramework return a "not detected" Effect
const mockNoFrameworkDetected = () => {
  mockedDetectFramework.mockReturnValue(
    Effect.fail(new FrameworkNotDetectedError({ message: 'No framework detected', directory: '/project' })) as never
  );
};

// Helper: make detectFramework return a detected framework
const mockFrameworkDetected = (slug = 'nextjs', name = 'Next.js') => {
  mockedDetectFramework.mockReturnValue(
    Effect.succeed({
      framework: { slug, name },
      packageManager: 'npm',
      config: makeNormalizedConfig({
        warnings: [`Auto-detected framework: ${name}. Create a gigadrive.yaml to customize.`],
        commands: ['npm install', 'next build'],
        entrypoints: [{ path: '.next/standalone/server.js', runtime: 'node-22', memory: 256, maxDuration: 30 }],
        routes: [
          {
            path: '/*',
            destination: '.next/standalone/server.js',
            handler: 'SERVERLESS_FUNCTION',
            methods: ['ANY'],
            headers: {},
          },
        ],
        environmentVariables: { NODE_ENV: 'production' },
      }),
    } as DetectionResult) as never
  );
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ProjectConfigService.resolve', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    existingFiles = new Set();
  });

  it('should fail with ConfigNotFoundError when no config file and no framework detected', async () => {
    mockNoFrameworkDetected();

    const result = await runEffect(
      ProjectConfigService.use((s) => s.resolve('/project')).pipe(
        Effect.catchTag('ConfigNotFoundError', (err) =>
          Effect.succeed({ _tag: 'caught' as const, message: err.message, directory: err.directory })
        )
      )
    );

    expect(result).toMatchObject({
      _tag: 'caught',
      directory: '/project',
    });
  });

  it('should deploy a root Dockerfile as a container function when nothing else is found', async () => {
    existingFiles.add('/project/Dockerfile');
    mockNoFrameworkDetected();
    mockedPostProcessConfig.mockImplementation((config) => Effect.succeed(config) as never);

    const result = await runEffect(ProjectConfigService.use((s) => s.resolve('/project')));

    expect(result.configPath).toBeNull();
    expect(result.framework).toBeUndefined();
    expect(result.config.entrypoints).toMatchObject([
      { path: 'container:app', runtime: 'docker', container: { source: { type: 'dockerfile', context: '.' } } },
    ]);
    expect(result.config.routes).toMatchObject([{ path: '/*', destination: 'container:app' }]);
  });

  it('should surface an unreadable Compose file as a ConfigParseError', async () => {
    existingFiles.add('/project/compose.yaml');
    mockNoFrameworkDetected();

    const result = await runEffect(
      ProjectConfigService.use((s) => s.resolve('/project')).pipe(
        Effect.catchTag('ConfigParseError', (err) => Effect.succeed({ caught: err.message, cause: err.cause }))
      )
    );

    expect(result).toEqual({ caught: "Compose file 'compose.yaml' could not be read.", cause: 'compose.yaml' });
  });

  it('should return config and configPath when config file is valid and no framework detected', async () => {
    existingFiles.add('/project/gigadrive.yaml');
    mockedParseConfig.mockReturnValue(
      Effect.succeed(
        makeNormalizedConfig({
          commands: ['bun install'],
        })
      ) as never
    );
    mockNoFrameworkDetected();

    const result = await runEffect(ProjectConfigService.use((s) => s.resolve('/project')));

    expect(result).toMatchObject({
      config: { warnings: [], errors: [] },
      configPath: '/project/gigadrive.yaml',
    });
    // The checkout is resolved before the platform builds it.
    expect(mockedParseConfig).toHaveBeenCalledWith('/project/gigadrive.yaml', '/project', { buildPending: true });
  });

  it('should resolve a gigadrive.ts config file, preferring it over gigadrive.yaml', async () => {
    existingFiles.add('/project/gigadrive.ts');
    existingFiles.add('/project/gigadrive.yaml');
    mockedParseConfig.mockReturnValue(Effect.succeed(makeNormalizedConfig()) as never);
    mockNoFrameworkDetected();

    const result = await runEffect(ProjectConfigService.use((s) => s.resolve('/project')));

    expect(result.configPath).toBe('/project/gigadrive.ts');
  });

  it('should fail with ConfigParseError when a gigadrive.ts module fails to load', async () => {
    existingFiles.add('/project/gigadrive.ts');
    mockedParseConfig.mockReturnValue(
      Effect.fail({
        _tag: 'ConfigModuleLoadError',
        message: 'Failed to load config module at /project/gigadrive.ts: unexpected token',
        filePath: '/project/gigadrive.ts',
        cause: 'unexpected token',
      }) as never
    );
    mockNoFrameworkDetected();

    const result = await runEffect(
      ProjectConfigService.use((s) => s.resolve('/project')).pipe(
        Effect.catchTag('ConfigParseError', (err) =>
          Effect.succeed({ _tag: 'caught' as const, message: err.message, cause: err.cause })
        )
      )
    );

    expect(result).toMatchObject({
      _tag: 'caught',
      message: 'Failed to load config module at /project/gigadrive.ts: unexpected token',
      cause: 'unexpected token',
    });
  });

  it('should fail with ConfigParseError when parseConfig fails', async () => {
    existingFiles.add('/project/gigadrive.yaml');
    mockedParseConfig.mockReturnValue(
      Effect.fail({
        _tag: 'ConfigFileParseError',
        message: 'YAML syntax error',
        filePath: '/project/gigadrive.yaml',
        cause: 'invalid character at line 3',
      }) as never
    );
    mockNoFrameworkDetected();

    const result = await runEffect(
      ProjectConfigService.use((s) => s.resolve('/project')).pipe(
        Effect.catchTag('ConfigParseError', (err) =>
          Effect.succeed({ _tag: 'caught' as const, message: err.message, cause: err.cause })
        )
      )
    );

    expect(result).toMatchObject({
      _tag: 'caught',
      message: 'YAML syntax error',
      cause: 'invalid character at line 3',
    });
  });

  it('should fail with ConfigValidationError when config has errors', async () => {
    existingFiles.add('/project/gigadrive.yaml');
    mockedParseConfig.mockReturnValue(
      Effect.succeed(
        makeNormalizedConfig({
          errors: ['Invalid region', 'Missing name'],
        })
      ) as never
    );
    mockNoFrameworkDetected();

    const result = await runEffect(
      ProjectConfigService.use((s) => s.resolve('/project')).pipe(
        Effect.catchTag('ConfigValidationError', (err) =>
          Effect.succeed({ _tag: 'caught' as const, errors: err.errors })
        )
      )
    );

    expect(result).toMatchObject({
      _tag: 'caught',
      errors: ['Invalid region', 'Missing name'],
    });
  });

  it('should still return config when there are warnings but no errors', async () => {
    existingFiles.add('/project/gigadrive.yaml');
    mockedParseConfig.mockReturnValue(
      Effect.succeed(
        makeNormalizedConfig({
          warnings: ['Deprecated option used'],
        })
      ) as never
    );
    mockNoFrameworkDetected();

    const result = await runEffect(ProjectConfigService.use((s) => s.resolve('/project')));

    expect(result.config.warnings).toEqual(['Deprecated option used']);
  });

  it('should use auto-detected framework config when no config file exists', async () => {
    mockFrameworkDetected();
    mockedPostProcessConfig.mockReturnValue(
      Effect.succeed(
        makeNormalizedConfig({
          warnings: ['Auto-detected framework: Next.js. Create a gigadrive.yaml to customize.'],
          commands: ['npm install', 'next build'],
          entrypoints: [{ path: '.next/standalone/server.js', runtime: 'node-22', memory: 256, maxDuration: 30 }],
          environmentVariables: {},
        })
      ) as never
    );

    const result = await runEffect(ProjectConfigService.use((s) => s.resolve('/project')));

    expect(result.configPath).toBeNull();
    expect(result.framework).toEqual({ name: 'Next.js', slug: 'nextjs' });
    expect(mockedPostProcessConfig).toHaveBeenCalledWith(expect.anything(), '/project', { buildPending: true });
  });

  it('should merge framework defaults with user config when both exist', async () => {
    existingFiles.add('/project/gigadrive.yaml');
    mockFrameworkDetected();

    const userConfig = makeNormalizedConfig({
      commands: ['npm run build'],
    });

    const mergedConfig = makeNormalizedConfig({
      warnings: ['Auto-detected framework: Next.js. Create a gigadrive.yaml to customize.'],
      commands: ['npm run build'],
      entrypoints: [{ path: '.next/standalone/server.js', runtime: 'node-22', memory: 256, maxDuration: 30 }],
      environmentVariables: { NODE_ENV: 'production' },
    });

    const postProcessedConfig = makeNormalizedConfig({
      ...mergedConfig,
    });

    mockedParseConfigRaw.mockReturnValue(Effect.succeed(userConfig) as never);
    mockedMergeWithFrameworkDefaults.mockReturnValue(Effect.succeed(mergedConfig) as never);
    mockedPostProcessConfig.mockReturnValue(Effect.succeed(postProcessedConfig) as never);

    const result = await runEffect(ProjectConfigService.use((s) => s.resolve('/project')));

    expect(result.configPath).toBe('/project/gigadrive.yaml');
    expect(result.framework).toEqual({ name: 'Next.js', slug: 'nextjs' });
    expect(mockedParseConfigRaw).toHaveBeenCalled();
    expect(mockedMergeWithFrameworkDefaults).toHaveBeenCalled();
    expect(mockedPostProcessConfig).toHaveBeenCalledWith(mergedConfig, '/project', { buildPending: true });
  });

  it('should catch FunctionConfigError from postProcessConfig in Case C', async () => {
    mockFrameworkDetected();
    mockedPostProcessConfig.mockReturnValue(
      Effect.fail({
        _tag: 'FunctionConfigError',
        message: 'Failed to resolve function',
        functionPath: 'src/api.ts',
      }) as never
    );

    const result = await runEffect(
      ProjectConfigService.use((s) => s.resolve('/project')).pipe(
        Effect.catchTag('ConfigParseError', (err) =>
          Effect.succeed({ _tag: 'caught' as const, message: err.message, cause: err.cause })
        )
      )
    );

    expect(result).toMatchObject({
      _tag: 'caught',
      message: 'Failed to resolve function',
      cause: 'src/api.ts',
    });
  });
});
