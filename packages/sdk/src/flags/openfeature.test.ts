import { OpenFeature, ProviderEvents, ProviderStatus, type EvaluationContext } from '@openfeature/server-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlagReader, FlagResult } from './client';
import { createOpenFeatureProvider, type OpenFeatureProviderOptions } from './openfeature';

const LIVE: FlagResult<unknown> = {
  value: true,
  reason: 'rule',
  variation: 'on',
  rule: 'beta',
  bucket: null,
  variantBucket: null,
  revision: 3,
  freshness: 'live',
  error: null,
};
const GONE: Partial<FlagResult<unknown>> = {
  ...{ value: false, reason: 'unavailable', variation: null, rule: null, revision: null, freshness: 'none' },
  error: 'network_error',
};

/** A reader whose decision a test changes, behind the client of OpenFeature. */
const setup = async (options?: OpenFeatureProviderOptions, first: Partial<FlagResult<unknown>> = {}) => {
  const state = { decision: { ...LIVE, ...first } };
  const decide = vi.fn((..._input: unknown[]) => Promise.resolve(state.decision));
  // SAFETY: The provider calls nothing else.
  const provider = createOpenFeatureProvider({ decide } as unknown as FlagReader, options);
  const events: unknown[] = [];
  for (const type of [ProviderEvents.Ready, ProviderEvents.Stale, ProviderEvents.Error] as const) {
    OpenFeature.addHandler(type, (details) => void events.push([type, details?.message]));
  }
  const ready = await OpenFeature.setProviderAndWait(provider).then(
    () => true,
    (error: Error) => error.message
  );
  decide.mockClear();
  events.length = 0;
  return { state, decide, events, ready, client: OpenFeature.getClient() };
};
afterEach(async () => {
  OpenFeature.clearHandlers();
  await OpenFeature.clearProviders();
});

describe('createOpenFeatureProvider', () => {
  it.each<[FlagResult<unknown>['reason'], string, string | undefined]>([
    ['off', 'DISABLED', undefined],
    ['missing_unit', 'DEFAULT', undefined],
    ['denied', 'TARGETING_MATCH', undefined],
    ['allowed', 'TARGETING_MATCH', undefined],
    ['test_grant', 'TARGETING_MATCH', undefined],
    ['rule', 'TARGETING_MATCH', undefined],
    ['rollout', 'SPLIT', undefined],
    ['default', 'DEFAULT', undefined],
    ['unknown_flag', 'ERROR', 'FLAG_NOT_FOUND'],
    ['archived_flag', 'ERROR', 'FLAG_NOT_FOUND'],
    ['type_mismatch', 'ERROR', 'TYPE_MISMATCH'],
    ['hash_unavailable', 'ERROR', 'GENERAL'],
    ['unavailable', 'ERROR', 'PROVIDER_NOT_READY'],
  ])('translates %s', async (reason, expected, errorCode) => {
    const { client, state } = await setup();
    state.decision = { ...LIVE, reason };
    const details = await client.getBooleanDetails('new-checkout', false);
    expect(details).toMatchObject({ value: errorCode === undefined, reason: expected });
    expect(details.errorCode).toBe(errorCode);
  });

  it('says why a flag has its fallback, and not that newer rules are missing', async () => {
    const { client, state } = await setup();
    state.decision = { ...LIVE, reason: 'unknown_flag', freshness: 'stale', error: 'timeout' };
    expect(await client.getBooleanDetails('new-checkout', false)).toMatchObject({
      errorCode: 'FLAG_NOT_FOUND',
      errorMessage: 'The decision ended with "unknown_flag"',
    });
  });

  it('returns the variation, and tells what the reader knows', async () => {
    const { client } = await setup();
    expect(await client.getBooleanDetails('new-checkout', false)).toMatchObject({
      variant: 'on',
      flagMetadata: { reason: 'rule', rule: 'beta', revision: 3, freshness: 'live' },
    });
  });

  it('takes the targeting key for a user, and invents no organization', async () => {
    const { client, decide } = await setup();
    const context: EvaluationContext = {
      targetingKey: 'ann',
      organization: 'acme',
      seats: 3,
      isTrial: false,
      since: new Date(0),
      roles: ['admin'],
      address: { city: 'Berlin' },
      nothing: null,
    };
    await client.getBooleanValue('new-checkout', false, context);
    expect(decide.mock.lastCall?.[2]).toEqual({
      units: { user: 'ann' },
      attributes: { organization: 'acme', seats: 3, isTrial: false },
    });
    await client.getBooleanValue('new-checkout', false);
    expect(decide.mock.lastCall?.[2]).toEqual({ units: { user: undefined }, attributes: {} });
  });

  it('reads other IDs when it is told where they are', async () => {
    const { client, decide } = await setup({ units: ({ team }) => ({ organization: team }) });
    OpenFeature.setContext({ team: 'acme', plan: 'free' });
    // The context of the call replaces a field with the same name.
    await client.getBooleanValue('new-checkout', false, { plan: 'pro' });
    OpenFeature.setContext({});
    expect(decide.mock.lastCall?.[2]).toEqual({
      units: { organization: 'acme' },
      attributes: { team: 'acme', plan: 'pro' },
    });
  });

  it('returns the default when the function for the IDs throws', async () => {
    const { client } = await setup({
      units: () => {
        throw new Error('No session');
      },
    });
    expect(await client.getBooleanDetails('new-checkout', false)).toMatchObject({
      ...{ value: false, reason: 'ERROR', errorMessage: 'No session' },
    });
  });

  it('gives each caller an object of its own', async () => {
    const shared = Object.freeze({ limits: Object.freeze([1]) });
    const { client } = await setup({}, { value: shared });
    const value = await client.getObjectValue<{ limits: number[] }>('search', { limits: [] });
    value.limits.push(2);
    expect(shared.limits).toEqual([1]);
  });

  it('is not ready without rules, and says when that changes', async () => {
    const { client, state, events, ready } = await setup({}, GONE);
    expect(ready).toBe('The rules could not be read: network_error');
    expect(client.providerStatus).toBe(ProviderStatus.ERROR);
    expect(await client.getStringDetails('theme', 'light')).toMatchObject({
      value: 'light',
      errorCode: 'PROVIDER_NOT_READY',
      errorMessage: 'The rules could not be read: network_error',
    });
    expect(events).toEqual([]);
    state.decision = LIVE;
    expect(await client.getBooleanValue('new-checkout', false)).toBe(true);
    expect(client.providerStatus).toBe(ProviderStatus.READY);
    state.decision = { ...LIVE, freshness: 'stale', error: 'timeout' };
    await client.getBooleanValue('new-checkout', false);
    await client.getBooleanValue('new-checkout', false);
    expect(client.providerStatus).toBe(ProviderStatus.STALE);
    expect(events).toEqual([
      [ProviderEvents.Ready, undefined],
      [ProviderEvents.Stale, 'The rules could not be read: timeout'],
    ]);
  });

  it('does not become ready after it was closed while it started', async () => {
    const answers: Array<(result: FlagResult<unknown>) => void> = [];
    const signals: Array<AbortSignal | undefined> = [];
    const provider = createOpenFeatureProvider({
      decide: ((_key: string, _fallback: unknown, _context: unknown, options?: { signal?: AbortSignal }) => {
        signals.push(options?.signal);
        return new Promise((resolve) => answers.push(resolve));
      }) as FlagReader['decide'],
    });
    const started = expect(provider.initialize?.()).rejects.toThrow('closed while it started');
    await provider.onClose?.();
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
    const startedAgain = provider.initialize?.();
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
    for (const answer of answers) answer(LIVE);
    await started;
    await expect(startedAgain).resolves.toBeUndefined();
  });

  it('ignores what an evaluation from before a restart says about the rules', async () => {
    const answers: Array<(result: FlagResult<unknown>) => void> = [];
    const provider = createOpenFeatureProvider({
      decide: (() => new Promise((resolve) => answers.push(resolve))) as FlagReader['decide'],
    });
    const seen = vi.fn();
    for (const type of [ProviderEvents.Error, ProviderEvents.Stale]) provider.events?.addHandler(type, seen);
    const late = provider.resolveBooleanEvaluation('new-checkout', false, {}, console);
    await provider.onClose?.();
    const started = provider.initialize?.();
    answers[1](LIVE);
    await started;
    answers[0]({ ...LIVE, ...GONE });
    await late;
    expect(seen).not.toHaveBeenCalled();
    const next = provider.resolveBooleanEvaluation('new-checkout', false, {}, console);
    answers[2]({ ...LIVE, ...GONE });
    await next;
    expect(seen).toHaveBeenCalledOnce();
  });

  it('stops waiting when it is closed, and can be used again', async () => {
    const { client, decide } = await setup();
    await client.getBooleanValue('new-checkout', false);
    // SAFETY: The provider always passes these options.
    const signalOf = () => (decide.mock.lastCall?.[3] as { signal: AbortSignal }).signal;
    const signal = signalOf();
    expect(signal.aborted).toBe(false);
    await OpenFeature.close();
    expect(signal.aborted).toBe(true);
    await setup();
    expect(await OpenFeature.getClient().getBooleanValue('new-checkout', false)).toBe(true);
  });
});
