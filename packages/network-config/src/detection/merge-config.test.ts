import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type { NormalizedImagePolicy } from '../image-policy';
import type { NormalizedConfig } from '../normalized-config';
import { mergeWithFrameworkDefaults } from './merge-config';

const makeConfig = (overrides: Partial<NormalizedConfig> = {}): NormalizedConfig => ({
  regions: ['us-east-1'],
  commands: [],
  entrypoints: [],
  routes: [],
  environmentVariables: {},
  warnings: [],
  errors: [],
  ...overrides,
});

describe('mergeWithFrameworkDefaults', () => {
  it('should use user commands when non-empty', async () => {
    const user = makeConfig({ commands: ['npm run build'] });
    const framework = makeConfig({ commands: ['next build'] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.commands).toEqual(['npm run build']);
  });

  it('should use framework commands when user commands are empty', async () => {
    const user = makeConfig({ commands: [] });
    const framework = makeConfig({ commands: ['next build'] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.commands).toEqual(['next build']);
  });

  it('should use user entrypoints when non-empty', async () => {
    const userEntrypoint = { path: 'custom.js', runtime: 'node-22' as const, memory: 512, maxDuration: 60 };
    const frameworkEntrypoint = { path: 'dist/main.js', runtime: 'node-22' as const, memory: 256, maxDuration: 30 };

    const user = makeConfig({ entrypoints: [userEntrypoint] });
    const framework = makeConfig({ entrypoints: [frameworkEntrypoint] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.entrypoints).toEqual([userEntrypoint]);
  });

  it('should use framework entrypoints when user has none', async () => {
    const frameworkEntrypoint = { path: 'dist/main.js', runtime: 'node-22' as const, memory: 256, maxDuration: 30 };

    const user = makeConfig({ entrypoints: [] });
    const framework = makeConfig({ entrypoints: [frameworkEntrypoint] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.entrypoints).toEqual([frameworkEntrypoint]);
  });

  it('should use user routes when non-empty', async () => {
    const userRoute = {
      path: '/api/*',
      destination: 'api.js',
      handler: 'SERVERLESS_FUNCTION' as const,
      methods: ['ANY' as const],
      headers: {},
    };
    const frameworkRoute = {
      path: '/*',
      destination: 'dist/main.js',
      handler: 'SERVERLESS_FUNCTION' as const,
      methods: ['ANY' as const],
      headers: {},
    };

    const user = makeConfig({ routes: [userRoute] });
    const framework = makeConfig({ routes: [frameworkRoute] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.routes).toEqual([userRoute]);
  });

  it('should use framework routes when user has none', async () => {
    const frameworkRoute = {
      path: '/*',
      destination: 'dist/main.js',
      handler: 'SERVERLESS_FUNCTION' as const,
      methods: ['ANY' as const],
      headers: {},
    };

    const user = makeConfig({ routes: [] });
    const framework = makeConfig({ routes: [frameworkRoute] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.routes).toEqual([frameworkRoute]);
  });

  it('should deep merge environment variables with user taking precedence', async () => {
    const user = makeConfig({ environmentVariables: { NODE_ENV: 'development', CUSTOM: 'value' } });
    const framework = makeConfig({ environmentVariables: { NODE_ENV: 'production', FRAMEWORK_KEY: 'default' } });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.environmentVariables).toEqual({
      NODE_ENV: 'development',
      FRAMEWORK_KEY: 'default',
      CUSTOM: 'value',
    });
  });

  it('should always use user regions', async () => {
    const user = makeConfig({ regions: ['eu-central-1'] });
    const framework = makeConfig({ regions: ['us-east-1', 'us-west-1'] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.regions).toEqual(['eu-central-1']);
  });

  it('should always use user services', async () => {
    const user = makeConfig({ services: [{ type: 'database', name: 'main', engine: 'sqlite' }] });
    const framework = makeConfig({});

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.services).toEqual([{ type: 'database', name: 'main', engine: 'sqlite' }]);
  });

  it('should concatenate warnings from both configs', async () => {
    const user = makeConfig({ warnings: ['user warning'] });
    const framework = makeConfig({ warnings: ['framework warning'] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.warnings).toEqual(['framework warning', 'user warning']);
  });

  it('should concatenate errors from both configs', async () => {
    const user = makeConfig({ errors: ['user error'] });
    const framework = makeConfig({ errors: ['framework error'] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.errors).toEqual(['framework error', 'user error']);
  });

  it('should use user assets when user has paths', async () => {
    const userAssets = { paths: ['public/index.html'], prefixToStrip: 'public/' };
    const frameworkAssets = { paths: [], prefixToStrip: 'dist/' };

    const user = makeConfig({ assets: userAssets });
    const framework = makeConfig({ assets: frameworkAssets });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.assets).toEqual(userAssets);
  });

  it('should use user assets when user has a manifest-backed collection', async () => {
    const userAssets = { manifests: [{ source: '.gigadrive/assets/custom.json' }] };
    const frameworkAssets = { paths: [], prefixToStrip: 'dist/' };

    const user = makeConfig({ assets: userAssets });
    const framework = makeConfig({ assets: frameworkAssets });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.assets).toEqual(userAssets);
  });

  it('should use framework assets when user has no asset paths', async () => {
    const frameworkAssets = { paths: [], prefixToStrip: 'dist/', dynamicRoutes: true, populateCache: true };

    const user = makeConfig({ assets: { paths: [] } });
    const framework = makeConfig({ assets: frameworkAssets });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.assets).toEqual(frameworkAssets);
  });

  it('should use user excludeFiles when non-empty', async () => {
    const user = makeConfig({ excludeFiles: ['vendor/', 'tmp/'] });
    const framework = makeConfig({ excludeFiles: ['tests/', 'storage/'] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.excludeFiles).toEqual(['vendor/', 'tmp/']);
  });

  it('should use framework excludeFiles when user has none', async () => {
    const user = makeConfig({});
    const framework = makeConfig({ excludeFiles: ['tests/', 'storage/', '.ddev', 'node_modules/'] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.excludeFiles).toEqual(['tests/', 'storage/', '.ddev', 'node_modules/']);
  });

  it('should use framework excludeFiles when user has empty array', async () => {
    const user = makeConfig({ excludeFiles: [] });
    const framework = makeConfig({ excludeFiles: ['tests/', '.ddev'] });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, framework));
    expect(result.excludeFiles).toEqual(['tests/', '.ddev']);
  });

  it('should keep the user image policy next to a framework without one', async () => {
    const images: NormalizedImagePolicy = {
      localPatterns: [{ pathname: '/**' }],
      remotePatterns: [],
      widths: [640],
      heights: [],
      qualities: [75],
      formats: ['image/webp'],
      minimumCacheTTL: 60,
      dangerouslyAllowSVG: false,
      contentSecurityPolicy: "default-src 'none'",
      contentDispositionType: 'inline',
      maximumRedirects: 3,
      maximumResponseBody: 50_000_000,
      variants: {},
    };
    const user = makeConfig({ images });

    const result = await Effect.runPromise(mergeWithFrameworkDefaults(user, makeConfig()));
    expect(result.images).toEqual(images);
    expect(result.framework).toBeUndefined();
  });

  it('should keep user sidecars and never take them from the framework', async () => {
    const sidecar = { name: 'redis', source: { type: 'registry' as const, reference: 'redis' }, memory: 256 };

    const withSidecars = await Effect.runPromise(
      mergeWithFrameworkDefaults(makeConfig({ sidecars: [sidecar] }), makeConfig())
    );
    const withoutSidecars = await Effect.runPromise(
      mergeWithFrameworkDefaults(makeConfig(), makeConfig({ sidecars: [sidecar] }))
    );

    expect(withSidecars.sidecars).toEqual([sidecar]);
    expect(withoutSidecars).not.toHaveProperty('sidecars');
  });

  describe('with container functions', () => {
    const container = {
      path: 'container:api',
      displayName: 'api',
      runtime: 'docker' as const,
      memory: 512,
      maxDuration: 30,
      streaming: true,
      container: { name: 'api', source: { type: 'registry' as const, reference: 'acme/api' } },
    };
    const framework = makeConfig({
      entrypoints: [{ path: 'server.js', runtime: 'node-22', memory: 1024, maxDuration: 30, streaming: true }],
      routes: [
        {
          path: '/*',
          destination: 'server.js',
          handler: 'SERVERLESS_FUNCTION_STREAMING',
          methods: ['ANY'],
          headers: {},
        },
      ],
    });

    it('keeps the framework app next to a container function the config declares', async () => {
      const merged = await Effect.runPromise(
        mergeWithFrameworkDefaults(makeConfig({ entrypoints: [container] }), framework)
      );

      expect(merged.entrypoints.map((entrypoint) => entrypoint.path)).toEqual(['server.js', 'container:api']);
      expect(merged.routes).toEqual(framework.routes);
    });

    it('puts routes to container functions ahead of the framework routes', async () => {
      const apiRoute = {
        path: '/api/*',
        destination: 'container:api',
        handler: 'SERVERLESS_FUNCTION_STREAMING' as const,
        methods: ['ANY' as const],
        headers: {},
      };
      const merged = await Effect.runPromise(
        mergeWithFrameworkDefaults(makeConfig({ entrypoints: [container], routes: [apiRoute] }), framework)
      );

      expect(merged.routes.map((route) => [route.path, route.destination])).toEqual([
        ['/api/*', 'container:api'],
        ['/*', 'server.js'],
      ]);
    });

    it('keeps the user routes as written once they route anything else', async () => {
      const routes = [
        {
          path: '/api/*',
          destination: 'container:api',
          handler: 'SERVERLESS_FUNCTION_STREAMING' as const,
          methods: ['ANY' as const],
          headers: {},
        },
        {
          path: '/*',
          destination: 'server.js',
          handler: 'SERVERLESS_FUNCTION' as const,
          methods: ['GET' as const],
          headers: {},
        },
      ];
      const merged = await Effect.runPromise(
        mergeWithFrameworkDefaults(makeConfig({ entrypoints: [container], routes }), framework)
      );

      expect(merged.routes).toEqual(routes);
    });
  });
});
