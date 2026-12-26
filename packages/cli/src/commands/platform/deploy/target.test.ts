import * as NodeServices from '@effect/platform-node/NodeServices';
import { NetworkConfigLive } from '@gigadrive/network-config';
import { GigadriveClient } from '@gigadrive/sdk';
import { Console, Effect, FileSystem, Layer, Option, References, Result, Stream } from 'effect';
import { Command } from 'effect/cli';
import { describe, expect, it } from 'vitest';
import { platformCommand } from '..';
import { ApiClientService, toApiRequestError } from '../../../services/api-client';
import { ArchiveService } from '../../../services/archive';
import { DeploymentApiService } from '../../../services/deployment-api';
import { ProjectConfigService } from '../../../services/project-config';
import { ProjectLinkService } from '../../../services/project-link';
import { deployCommand } from './index';

// Shared with Network's integration tests. Stored index.txt containing UTF-8 "hello\n", dated 1980-01-01.
const zip = Buffer.from(
  'UEsDBBQAAAAAAAAAIQAgMDo2BgAAAAYAAAAJAAAAaW5kZXgudHh0aGVsbG8KUEsBAhQDFAAAAAAAAAAhACAwOjYGAAAABgAAAAkAAAAAAAAAAAAAAIABAAAAAGluZGV4LnR4dFBLBQYAAAAAAQABADcAAAAtAAAAAAA=',
  'base64'
);

const cli = Command.runWith(Command.make('gigadrive').pipe(Command.withSubcommands([deployCommand, platformCommand])), {
  version: '0.0.0',
});

// Exercise the CLI parser, deployment service and SDK down to the actual HTTP bodies.
async function run(args: string[], options: { deny?: string; failedBuild?: boolean } = {}) {
  const calls: { path: string; body: unknown }[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const events: string[] = [];
  const output =
    (lines: string[]) =>
    (...values: unknown[]) => {
      const line = values.join(' ');
      lines.push(line);
      events.push(line);
    };
  const client = new GigadriveClient({
    baseUrl: 'https://api.example.com',
    bearerToken: 'test',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const path = request.method + ' ' + new URL(request.url).pathname;
      const body =
        request.method === 'PUT'
          ? Buffer.from(await request.arrayBuffer())
          : JSON.parse((await request.text()) || 'null');
      calls.push({ path, body });
      events.push(path);
      if (path === options.deny) return Response.json({ error: 'Production upload denied' }, { status: 403 });
      switch (path) {
        case 'POST /deployments':
          return Response.json({ id: 'dep' });
        case 'POST /deployments/dep/upload/start':
          return Response.json({ uploadId: 'upload' });
        case 'POST /deployments/dep/upload/part':
          return Response.json({ url: 'https://storage.example.com/part' });
        case 'PUT /part':
          return new Response(null, { headers: { ETag: '"etag"' } });
        case 'POST /deployments/dep/upload/complete':
          return new Response(null, { status: 204 });
        case 'GET /deployments/dep':
          return Response.json({ status: options.failedBuild ? 'FAILED' : 'ACTIVE' });
        case 'GET /deployments/dep/logs':
          return Response.json({ items: [{ type: 'INFO', message: 'Build log' }] });
        case 'GET /deployments/dep/hostnames':
          return Response.json({ items: [{ active: true, hostname: 'app.example.com' }] });
        default:
          throw new Error(`Unexpected request: ${path}`);
      }
    },
  });
  const api = Layer.succeed(
    ApiClientService,
    ApiClientService.of({
      getClient: Effect.succeed(client),
      request: (call) => Effect.tryPromise({ try: () => call(client), catch: toApiRequestError }),
    })
  );
  const services = Layer.mergeAll(
    Layer.provideMerge(DeploymentApiService.DefaultWithoutDependencies, api),
    Layer.succeed(
      ProjectConfigService,
      ProjectConfigService.of({
        resolve: () =>
          Effect.succeed({
            config: {
              regions: [],
              environmentVariables: {},
              commands: [],
              entrypoints: [],
              routes: [],
              warnings: [],
              errors: [],
            },
            configPath: null,
            framework: undefined,
          }),
      })
    ),
    Layer.succeed(
      ProjectLinkService,
      ProjectLinkService.of({
        load: () => Effect.succeed(Option.some({ applicationId: 'app', organizationId: 'org' })),
        resolve: () => Effect.die('Unexpected resolve'),
        save: () => Effect.die('Unexpected save'),
        remove: () => Effect.die('Unexpected remove'),
      })
    ),
    Layer.succeed(
      ArchiveService,
      ArchiveService.of({
        createZipArchive: (_, path) => Effect.succeed({ path, size: zip.length }),
      })
    ),
    NetworkConfigLive
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const result = await cli(args).pipe(
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: output(stdout),
      warn: output(stderr),
      error: output(stderr),
    }),
    Effect.provideService(References.MinimumLogLevel, 'Warn'),
    Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ stream: () => Stream.make(zip) })),
    Effect.provide(services),
    Effect.result,
    Effect.runPromise
  );
  return { calls, stdout, stderr, events, failed: Result.isFailure(result) };
}

describe('ZIP deployment targets', () => {
  it.each([
    { args: [], target: 'preview', body: { applicationId: 'app' } },
    { args: ['--target', 'preview'], target: 'preview', body: { applicationId: 'app', target: 'preview' } },
    { args: ['--target', 'production'], target: 'production', body: { applicationId: 'app', target: 'production' } },
  ])('uploads the same archive with $args', async ({ args, target, body }) => {
    const { calls, stdout, stderr, events, failed } = await run(['deploy', ...args, '--json']);
    expect(failed).toBe(false);
    expect(calls.slice(0, 5)).toEqual([
      { path: 'POST /deployments', body },
      { path: 'POST /deployments/dep/upload/start', body: null },
      { path: 'POST /deployments/dep/upload/part', body: { uploadId: 'upload', partNumber: 1 } },
      { path: 'PUT /part', body: zip },
      {
        path: 'POST /deployments/dep/upload/complete',
        body: { uploadId: 'upload', parts: [{ partNumber: 1, etag: '"etag"' }] },
      },
    ]);
    const notice = `Deployment target: ${target}`;
    expect(stderr).toContain(notice);
    expect(events.indexOf(notice)).toBeLessThan(events.indexOf('POST /deployments/dep/upload/start'));
    expect(stderr).toContain('Build log');
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0])).toEqual({
      deploymentId: 'dep',
      target,
      status: 'ACTIVE',
      url: 'https://app.example.com',
    });
  });

  it('shows the target in human output through the platform alias', async () => {
    const { stdout, failed } = await run(['platform', 'deploy', '--target=production']);
    expect(failed).toBe(false);
    expect(stdout).toContain('Deployment target: production');
    expect(stdout.indexOf('Deployment target: production')).toBeLessThan(stdout.indexOf('Uploading archive...'));
  });

  it.each(['staging', 'Production', ''])('rejects invalid target "%s" before calling the API', async (value) => {
    const { failed, calls } = await run(['deploy', '--target', value]);
    expect(failed).toBe(true);
    expect(calls).toEqual([]);
  });

  it.each([
    'POST /deployments',
    'POST /deployments/dep/upload/start',
    'POST /deployments/dep/upload/part',
    'POST /deployments/dep/upload/complete',
    'GET /deployments/dep',
  ])('stops on a denial at %s without falling back to Preview', async (deny) => {
    const { failed, calls, stdout, stderr } = await run(['deploy', '--target', 'production', '--json'], { deny });
    expect(failed).toBe(true);
    expect(calls.filter(({ path }) => path === 'POST /deployments')).toEqual([
      { path: 'POST /deployments', body: { applicationId: 'app', target: 'production' } },
    ]);
    expect(calls.at(-1)?.path).toBe(deny);
    expect(stderr.join('\n')).toContain('Production upload denied');
    expect(stdout).toEqual([]);
  });

  it('reports the final target and fails the command for a failed build', async () => {
    const { failed, stdout } = await run(['deploy', '--json'], { failedBuild: true });
    expect(failed).toBe(true);
    expect(JSON.parse(stdout[0])).toEqual({ deploymentId: 'dep', target: 'preview', status: 'FAILED' });
  });
});
