import {
  ErrorCode,
  OpenFeatureEventEmitter,
  ProviderEvents,
  StandardResolutionReasons,
  type EvaluationContext,
  type JsonValue,
  type Provider,
  type ResolutionDetails,
} from '@openfeature/server-sdk';
import type { FlagReader, FlagResult } from './client';
import type { FlagAttribute, FlagContext, FlagUnitKind } from './index';

/** Options of {@link createOpenFeatureProvider}. */
export interface OpenFeatureProviderOptions {
  /**
   * Reads the IDs that flags are decided for from the context of an evaluation. By default, `targetingKey` is the ID of
   * a user, and no organization is known. A flag for organizations then has its default variation. Return values as they
   * are: anything but a string counts as missing.
   *
   * @example
   * units: ({ targetingKey, organizationId }) => ({ user: targetingKey, organization: organizationId })
   */
  readonly units?: (context: EvaluationContext) => { readonly [Kind in FlagUnitKind]?: unknown };
}

const REASONS: Record<FlagResult<unknown>['reason'], { readonly reason: string; readonly errorCode?: ErrorCode }> = {
  off: { reason: StandardResolutionReasons.DISABLED },
  missing_unit: { reason: StandardResolutionReasons.DEFAULT },
  denied: { reason: StandardResolutionReasons.TARGETING_MATCH },
  allowed: { reason: StandardResolutionReasons.TARGETING_MATCH },
  test_grant: { reason: StandardResolutionReasons.TARGETING_MATCH },
  rule: { reason: StandardResolutionReasons.TARGETING_MATCH },
  rollout: { reason: StandardResolutionReasons.SPLIT },
  default: { reason: StandardResolutionReasons.DEFAULT },
  unknown_flag: { reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.FLAG_NOT_FOUND },
  archived_flag: { reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.FLAG_NOT_FOUND },
  type_mismatch: { reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.TYPE_MISMATCH },
  hash_unavailable: { reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.GENERAL },
  unavailable: { reason: StandardResolutionReasons.ERROR, errorCode: ErrorCode.PROVIDER_NOT_READY },
};

const isAttribute = (value: unknown): value is FlagAttribute =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/** Rules only compare flat values, so a date, a list or an object is left out and never matches. */
const attributesOf = (context: EvaluationContext): Record<string, FlagAttribute> =>
  Object.fromEntries(
    Object.entries(context).filter(
      (field): field is [string, FlagAttribute] => field[0] !== 'targetingKey' && isAttribute(field[1])
    )
  );

const problemOf = ({ reason, error }: FlagResult<unknown>): string =>
  error === null ? undecided(reason) : `The rules could not be read: ${error}`;

const undecided = (reason: FlagResult<unknown>['reason']): string => `The decision ended with "${reason}"`;

/**
 * A provider for the server SDK of OpenFeature. It decides with the reader that you pass, so it shares its rules and
 * credential and adds no cache. The reason of the reader, the revision and the freshness are in `flagMetadata`.
 *
 * `setProviderAndWait` rejects when the rules cannot be read. Evaluations still try again after that.
 *
 * @example
 * import { OpenFeature } from '@openfeature/server-sdk';
 * import { createFlags } from '@gigadrive/sdk/flags';
 * import { createOpenFeatureProvider } from '@gigadrive/sdk/flags/openfeature';
 *
 * await OpenFeature.setProviderAndWait(createOpenFeatureProvider(createFlags()));
 * await OpenFeature.getClient().getBooleanValue('new-checkout', false, { targetingKey: user.id });
 */
export const createOpenFeatureProvider = (
  flags: Pick<FlagReader, 'decide'>,
  { units = ({ targetingKey }) => ({ user: targetingKey }) }: OpenFeatureProviderOptions = {}
): Provider => {
  const events = new OpenFeatureEventEmitter();
  let state: ProviderEvents = ProviderEvents.Ready;
  let closed = new AbortController();

  /** Tells OpenFeature when the rules become unusable, too old or good again. */
  const watch = (result: FlagResult<unknown>, signal: AbortSignal): void => {
    const next =
      result.reason === 'unavailable'
        ? ProviderEvents.Error
        : result.freshness === 'stale'
          ? ProviderEvents.Stale
          : ProviderEvents.Ready;
    if (next === state || signal.aborted) return;
    state = next;
    events.emit(next, next === ProviderEvents.Ready ? {} : { message: problemOf(result) });
  };

  const resolve = async <Value>(
    key: string,
    fallback: Value,
    context: EvaluationContext
  ): Promise<ResolutionDetails<Value>> => {
    // One that was started before the provider was closed says nothing about a later start.
    const { signal } = closed;
    const result: FlagResult<unknown> = await flags.decide(
      key,
      // The reader refuses a list or `null`, which no flag has.
      fallback as string,
      { units: units(context) as FlagContext['units'], attributes: attributesOf(context) },
      { signal }
    );
    watch(result, signal);
    const { reason, errorCode } = REASONS[result.reason];
    const { variation, rule, revision, freshness } = result;
    return {
      // A copy, because OpenFeature lets the caller change it.
      value: errorCode ? fallback : structuredClone(result.value as Value),
      reason,
      ...(variation !== null && { variant: variation }),
      ...(errorCode && {
        errorCode,
        // With older rules, what went wrong with the newer ones is not why this flag has its fallback.
        errorMessage: result.reason === 'unavailable' ? problemOf(result) : undecided(result.reason),
      }),
      flagMetadata: {
        reason: result.reason,
        freshness,
        ...(rule !== null && { rule }),
        ...(revision !== null && { revision }),
      },
    };
  };

  return {
    metadata: { name: 'gigadrive' },
    runsOn: 'server',
    events,
    initialize: async () => {
      if (closed.signal.aborted) closed = new AbortController();
      const { signal } = closed;
      // No flag has an empty key, so this only loads the rules.
      const result = await flags.decide('', false, {}, { signal });
      if (signal.aborted) throw new Error('The provider was closed while it started');
      state = result.reason === 'unavailable' ? ProviderEvents.Error : ProviderEvents.Ready;
      if (state === ProviderEvents.Error) throw new Error(problemOf(result));
    },
    // Evaluations that wait for the API stop waiting. The reader stays usable for others.
    onClose: () => {
      closed.abort();
      return Promise.resolve();
    },
    resolveBooleanEvaluation: resolve<boolean>,
    resolveStringEvaluation: resolve<string>,
    resolveNumberEvaluation: resolve<number>,
    resolveObjectEvaluation: <Value extends JsonValue>(key: string, fallback: Value, context: EvaluationContext) =>
      resolve(key, fallback, context),
  };
};
