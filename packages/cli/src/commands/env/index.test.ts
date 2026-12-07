import type { ApplicationEnvironment, EnvVar, GigadriveClient } from '@gigadrive/sdk';
import { Effect, Layer, Result } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../errors';
import { ApiClientService } from '../../services/api-client';
import { resolveEnvironment, setEnvVar } from './index';

/** Runs SDK calls against a stub client, mapping rejections like the real service does. */
const apiLayer = (client: unknown) =>
  Layer.succeed(
    ApiClientService,
    ApiClientService.of({
      getClient: Effect.succeed(client as GigadriveClient),
      request: <A>(run: (client: GigadriveClient) => Promise<A>) =>
        Effect.tryPromise({
          try: () => run(client as GigadriveClient),
          catch: (error) =>
            error instanceof ApiRequestError ? error : new ApiRequestError({ message: String(error) }),
        }),
    })
  );

const environment = (slug: string, name: string, id: string): ApplicationEnvironment => ({
  id,
  name,
  slug,
  type: slug,
  branchPatterns: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
});

const environments = [
  environment('production', 'Production', '0197b2f8-92a4-734f-9b90-000000000001'),
  environment('preview', 'Preview', '0197b2f8-92a4-734f-9b90-000000000002'),
];

const envVar = (overrides: Partial<EnvVar>): EnvVar => ({
  id: 'var-1',
  key: 'API_KEY',
  value: 'old',
  sensitive: false,
  scope: 'application',
  environmentId: null,
  environmentName: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const conflict = new ApiRequestError({
  message: "Environment variable 'API_KEY' already exists in this scope",
  statusCode: 409,
});

describe('resolveEnvironment', () => {
  const run = (selector: string, items = environments) => {
    const list = vi.fn().mockResolvedValue({ items, total: items.length });
    const result = Effect.runPromise(
      Effect.result(
        resolveEnvironment('app-1', selector).pipe(Effect.provide(apiLayer({ applications: { environments: list } })))
      )
    );
    return { result, list };
  };

  it('finds an environment by slug and by name in any case', async () => {
    for (const selector of ['production', 'Production', 'PRODUCTION']) {
      const result = await run(selector).result;
      expect(Result.isSuccess(result) && result.success.id).toBe('0197b2f8-92a4-734f-9b90-000000000001');
    }
  });

  it('uses an ID without listing environments, in the lowercase form the API returns', async () => {
    const { result, list } = run('0197B2F8-92A4-734F-9B90-000000000002');
    const resolved = await result;
    expect(Result.isSuccess(resolved) && resolved.success.id).toBe('0197b2f8-92a4-734f-9b90-000000000002');
    expect(list).not.toHaveBeenCalled();
  });

  it('refuses a name two environments share, and prefers an exact slug', async () => {
    const items = [
      ...environments,
      environment('production-copy', 'Production', '0197b2f8-92a4-734f-9b90-000000000003'),
    ];

    const byName = await run('Production', items).result;
    expect(Result.isFailure(byName) && byName.failure.message).toBe(
      'More than one environment is named "Production": production (0197b2f8-92a4-734f-9b90-000000000001), production-copy (0197b2f8-92a4-734f-9b90-000000000003). Pass its slug or ID instead.'
    );

    const bySlug = await run('production', items).result;
    expect(Result.isSuccess(bySlug) && bySlug.success.id).toBe('0197b2f8-92a4-734f-9b90-000000000001');
  });

  it('names the available slugs when nothing matches', async () => {
    const result = await run('staging').result;
    expect(Result.isFailure(result) && result.failure._tag).toBe('EnvironmentNotFoundError');
    expect(Result.isFailure(result) && result.failure.message).toContain('production, preview');
  });
});

describe('setEnvVar', () => {
  const run = (client: unknown, ...args: Parameters<typeof setEnvVar>) =>
    Effect.runPromise(Effect.result(setEnvVar(...args).pipe(Effect.provide(apiLayer(client)))));

  it('creates a new variable', async () => {
    const create = vi.fn().mockResolvedValue(envVar({ value: 'new' }));
    const result = await run(
      { applications: { envVars: { create } } },
      { kind: 'application', id: 'app-1' },
      { key: 'API_KEY', value: 'new', sensitive: false }
    );

    expect(Result.isSuccess(result) && result.success.updated).toBe(false);
    expect(create).toHaveBeenCalledWith('app-1', { key: 'API_KEY', value: 'new', sensitive: false });
  });

  it('updates the variable with the same key and environment when the key exists', async () => {
    const productionId = environments[0].id;
    const update = vi.fn().mockResolvedValue(envVar({ id: 'var-prod', value: 'new', environmentId: productionId }));
    const client = {
      applications: {
        envVars: {
          create: vi.fn().mockRejectedValue(conflict),
          list: vi.fn().mockResolvedValue({
            items: [
              envVar({ id: 'var-app' }),
              envVar({ id: 'var-preview', environmentId: environments[1].id }),
              envVar({ id: 'var-prod', environmentId: productionId, sensitive: true, value: null }),
            ],
          }),
          update,
        },
      },
    };

    const result = await run(
      client,
      { kind: 'application', id: 'app-1' },
      { key: 'API_KEY', value: 'new', sensitive: false, environmentId: productionId }
    );

    expect(Result.isSuccess(result) && result.success.updated).toBe(true);
    // No `sensitive` in the update, so an existing sensitive variable stays sensitive.
    expect(update).toHaveBeenCalledWith('app-1', 'var-prod', { value: 'new' });
  });

  it('updates the application-wide variable, not an environment override, without --env', async () => {
    const update = vi.fn().mockResolvedValue(envVar({ value: 'new' }));
    const client = {
      applications: {
        envVars: {
          create: vi.fn().mockRejectedValue(conflict),
          list: vi.fn().mockResolvedValue({
            items: [envVar({ id: 'var-prod', environmentId: environments[0].id }), envVar({ id: 'var-app' })],
          }),
          update,
        },
      },
    };

    await run(client, { kind: 'application', id: 'app-1' }, { key: 'API_KEY', value: 'new', sensitive: true });

    expect(update).toHaveBeenCalledWith('app-1', 'var-app', { value: 'new', sensitive: true });
  });

  it('updates an existing organization variable', async () => {
    const update = vi.fn().mockResolvedValue(envVar({ scope: 'organization', value: 'new' }));
    const client = {
      organizations: {
        envVars: {
          create: vi.fn().mockRejectedValue(conflict),
          list: vi.fn().mockResolvedValue({ items: [envVar({ id: 'var-org', scope: 'organization' })] }),
          update,
        },
      },
    };

    const result = await run(
      client,
      { kind: 'organization', id: 'org-1' },
      { key: 'API_KEY', value: 'new', sensitive: false }
    );

    expect(Result.isSuccess(result) && result.success.updated).toBe(true);
    expect(update).toHaveBeenCalledWith('org-1', 'var-org', { value: 'new' });
  });

  it('keeps the conflict when no variable with that key and environment is listed', async () => {
    const update = vi.fn();
    const client = {
      applications: {
        envVars: {
          create: vi.fn().mockRejectedValue(conflict),
          list: vi.fn().mockResolvedValue({ items: [envVar({ key: 'OTHER' })] }),
          update,
        },
      },
    };

    const result = await run(
      client,
      { kind: 'application', id: 'app-1' },
      { key: 'API_KEY', value: 'x', sensitive: false }
    );

    expect(Result.isFailure(result) && result.failure).toBe(conflict);
    expect(update).not.toHaveBeenCalled();
  });

  it('does not look for an existing variable on other API errors', async () => {
    const list = vi.fn();
    const refused = new ApiRequestError({ message: 'Sensitive variables need an environment', statusCode: 400 });
    const client = { applications: { envVars: { create: vi.fn().mockRejectedValue(refused), list } } };

    const result = await run(
      client,
      { kind: 'application', id: 'app-1' },
      { key: 'API_KEY', value: 'x', sensitive: true }
    );

    expect(Result.isFailure(result) && result.failure).toBe(refused);
    expect(list).not.toHaveBeenCalled();
  });
});
