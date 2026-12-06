import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { makeTestFs, TestPathLayer } from '../test-utils';
import { detectContainerProject } from './detect-container-project';

const detect = (files: Record<string, string>) =>
  Effect.runPromise(
    Effect.result(
      detectContainerProject('/project').pipe(Effect.provide(Layer.merge(makeTestFs(files), TestPathLayer)))
    )
  );

describe('detectContainerProject', () => {
  it('returns undefined when there is neither a Compose file nor a Dockerfile', async () => {
    expect(await detect({ '/project/README.md': '# hi' })).toMatchObject({ _tag: 'Success', success: undefined });
  });

  it('deploys a root Dockerfile as one container function behind a catch-all route', async () => {
    const result = await detect({ '/project/Dockerfile': 'FROM golang:1.23' });

    if (result._tag === 'Failure' || result.success === undefined) throw new Error('expected a detection');
    expect(result.success.kind).toBe('dockerfile');
    expect(result.success.file).toBe('Dockerfile');
    expect(result.success.config).toEqual({
      regions: expect.any(Array),
      environmentVariables: {},
      commands: [],
      entrypoints: [
        {
          path: 'container:app',
          displayName: 'app',
          runtime: 'docker',
          memory: 512,
          maxDuration: 30,
          streaming: true,
          container: { name: 'app', source: { type: 'dockerfile', context: '.', dockerfile: 'Dockerfile' } },
        },
      ],
      routes: [
        {
          path: '/*',
          destination: 'container:app',
          handler: 'SERVERLESS_FUNCTION_STREAMING',
          methods: ['ANY'],
          headers: {},
        },
      ],
      warnings: ['Auto-detected Dockerfile project (Dockerfile). Create a gigadrive.yaml to customize.'],
      errors: [],
    });
  });

  it('prefers a Compose file over a Dockerfile, in docker compose lookup order', async () => {
    const result = await detect({
      '/project/Dockerfile': 'FROM python:3.13',
      '/project/docker-compose.yml': 'services:\n  ignored:\n    image: nginx\n    ports: ["80"]\n',
      '/project/compose.yaml':
        'services:\n  web:\n    build: .\n    ports: ["8000"]\n  redis:\n    image: redis:7\n    volumes: [data:/data]\n',
    });

    if (result._tag === 'Failure' || result.success === undefined) throw new Error('expected a detection');
    expect(result.success.kind).toBe('compose');
    expect(result.success.file).toBe('compose.yaml');
    expect(result.success.config.entrypoints.map((entrypoint) => entrypoint.path)).toEqual(['container:web']);
    expect(result.success.config.sidecars).toEqual([
      { name: 'redis', source: { type: 'registry', reference: 'redis:7' }, memory: 256 },
    ]);
    expect(result.success.config.routes.map((route) => route.destination)).toEqual(['container:web']);
    expect(result.success.config.warnings).toEqual([
      'Auto-detected Docker Compose project (compose.yaml). Create a gigadrive.yaml to customize.',
      "Compose service 'redis' declares volumes. Containers on Gigadrive Network have no persistent volumes, so anything written there is lost when the instance stops.",
    ]);
  });

  it('ignores a Compose file that only runs services for local development', async () => {
    const result = await detect({
      '/project/compose.yml': 'services:\n  db:\n    image: postgres:17\n    ports: ["5432:5432"]\n',
    });

    expect(result).toMatchObject({ _tag: 'Success', success: undefined });
  });

  it('falls back to the root Dockerfile next to a development-only Compose file', async () => {
    const result = await detect({
      '/project/Dockerfile': 'FROM node:22',
      '/project/docker-compose.yml': 'services:\n  redis:\n    image: redis:7\n',
    });

    if (result._tag === 'Failure' || result.success === undefined) throw new Error('expected a detection');
    expect(result.success.kind).toBe('dockerfile');
    expect(result.success.config.sidecars).toBeUndefined();
  });

  it('detects a Compose file whose image service is marked public', async () => {
    const result = await detect({
      '/project/compose.yaml':
        'services:\n  web:\n    image: nginx\n    x-gigadrive: { public: true }\n  cache:\n    image: redis\n',
    });

    if (result._tag === 'Failure' || result.success === undefined) throw new Error('expected a detection');
    expect(result.success.kind).toBe('compose');
    expect(result.success.config.routes.map((route) => route.destination)).toEqual(['container:web']);
  });

  it('fails with the Compose error when the application is ambiguous', async () => {
    const result = await detect({
      '/project/Dockerfile': 'FROM scratch',
      '/project/compose.yml': 'services:\n  web:\n    build: .\n  worker:\n    build: .\n',
    });

    expect(result._tag === 'Failure' && result.failure.message).toContain('so it is unclear which service serves HTTP');
  });
});
