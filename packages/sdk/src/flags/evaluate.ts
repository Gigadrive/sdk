import { flagBucket } from './bucket';
import { fits, isRecord, type FlagObject, type FlagValue } from './json';
import {
  FLAG_LIMITS,
  FLAG_UNIT_KINDS,
  isEncodable,
  segmentKey,
  type DecodedFlagSnapshot,
  type FlagAttribute,
  type FlagCondition,
  type FlagDefinition,
  type FlagSegmentCondition,
  type FlagUnitKind,
} from './wire';

/** Who and what a flag is decided for. */
export interface FlagContext {
  /** Opaque, stable IDs. Only the kind that the flag declares is used. */
  readonly units?: { readonly [Kind in FlagUnitKind]?: string };
  /** Flat values that rules can compare. Leave out names, email addresses and secrets. */
  readonly attributes?: Readonly<Record<string, FlagAttribute>>;
}

/** Why the flag decided as it did, in the order the evaluator checks. */
export type FlagDecisionReason =
  /** The flag is off. */
  | 'off'
  /** The context has no valid ID of the flag's unit kind, so the default applies. */
  | 'missing_unit'
  | 'denied'
  | 'allowed'
  | 'test_grant'
  | 'rule'
  | 'rollout'
  /** Nothing matched. */
  | 'default';

/** Why the caller's fallback was returned instead of a decision. */
export type FlagFallbackReason =
  | 'unknown_flag'
  | 'archived_flag'
  /** The flag has another type than the fallback, or its JSON value lacks something that the fallback has. */
  | 'type_mismatch'
  /** The runtime has no SHA-256, so a percentage could not be decided. */
  | 'hash_unavailable';

/** The value of a flag, and what led to it. */
export interface FlagDecision<T extends FlagValue> {
  readonly value: T;
  readonly reason: FlagDecisionReason | FlagFallbackReason;
  /** ID of the served variation, or `null` when the value is the caller's fallback. */
  readonly variation: string | null;
  /** ID of the matched allow entry, test grant, rule or rollout. */
  readonly rule: string | null;
  /** Enrollment bucket from 0 to 9999, when the unit was eligible for a rollout. */
  readonly bucket: number | null;
  /** Bucket that picked the variation, when the unit is enrolled in a rollout. */
  readonly variantBucket: number | null;
  /** Revision of the snapshot that was evaluated. */
  readonly revision: number;
}

/** Input of {@link evaluateFlag}. */
export interface EvaluateFlagInput<T extends FlagValue> {
  /** A snapshot from `parseFlagSnapshot` or `decodeFlagSnapshot`. */
  readonly snapshot: DecodedFlagSnapshot;
  readonly key: string;
  /**
   * Returned when the flag cannot be decided. Its type is the type the flag has to have. An object is for a JSON flag,
   * whose value then has to have its fields, with values of the same types.
   */
  readonly fallback: T;
  readonly context: FlagContext;
  /**
   * Current Unix time in milliseconds, which decides whether a test grant expired. Every grant counts
   * as expired when this is negative or not a finite number.
   */
  readonly now: number;
}

type Live = Exclude<FlagDefinition, { state: 'archived' }>;
type Outcome = Pick<FlagDecision<boolean>, 'variation' | 'rule' | 'bucket' | 'variantBucket'> & {
  readonly reason: FlagDecisionReason;
};

const matches = (
  condition: FlagSegmentCondition,
  unitId: string,
  attributes: Readonly<Record<string, unknown>>
): boolean => {
  if (condition.op === 'unit_in') return condition.values.includes(unitId);
  if (!Object.hasOwn(attributes, condition.attribute)) return false;
  const actual = attributes[condition.attribute];
  // Strict equality never coerces, and no decoded value is NaN or an object.
  if (condition.op === 'equals') return actual === condition.value;
  // Many times faster than a callback for each value, and a list can have thousands.
  if (condition.op === 'in') return (condition.values as readonly unknown[]).includes(actual);
  if (typeof actual !== 'number' || !Number.isFinite(actual)) return false;
  switch (condition.op) {
    case 'lt':
      return actual < condition.value;
    case 'lte':
      return actual <= condition.value;
    case 'gt':
      return actual > condition.value;
    case 'gte':
      return actual >= condition.value;
  }
};

/** An own object field of the context. Anything else counts as empty, so a prototype or a list cannot add a target. */
const contextField = (context: unknown, field: keyof FlagContext): Record<string, unknown> => {
  const value = isRecord(context) && Object.hasOwn(context, field) ? context[field] : undefined;
  return isRecord(value) ? value : {};
};

/** What `read` returns, or undefined when it throws. The getter of a context can do anything. */
const attempt = (read: () => unknown): unknown => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

/**
 * A context of its own, whose fields were read once. So a caller can use the object again for somebody else. What
 * cannot be read is left out, so only flags that need it notice.
 */
export const copyContext = (context: unknown): FlagContext => {
  const copyOf = (field: keyof FlagContext, names: (given: Record<string, unknown>) => readonly string[]): unknown =>
    attempt(() => {
      const given = contextField(context, field);
      return Object.fromEntries(names(given).map((name) => [name, attempt(() => given[name])]));
    });
  return {
    units: copyOf('units', (given) => FLAG_UNIT_KINDS.filter((kind) => Object.hasOwn(given, kind))),
    attributes: copyOf('attributes', (given) => Object.getOwnPropertyNames(given)),
  } as FlagContext;
};

/** The ID that a flag is decided for. Null when it needs none or gets none that is valid. */
const unitIdOf = (flag: Live, context: unknown): string | null => {
  if (flag.state === 'off') return null;
  const units = contextField(context, 'units');
  const unitId = Object.hasOwn(units, flag.unit) ? units[flag.unit] : undefined;
  const isValid = typeof unitId === 'string' && unitId !== '' && isEncodable(unitId, FLAG_LIMITS.idBytes);
  return isValid ? unitId : null;
};

/** Decides a live flag, or returns `null` when the runtime cannot hash. */
const decide = async (
  flag: Live,
  unitId: string | null,
  { snapshot, context, now }: Pick<EvaluateFlagInput<boolean>, 'snapshot' | 'context' | 'now'>,
  onPercentage?: () => void
): Promise<Outcome | null> => {
  const outcome = (reason: FlagDecisionReason, variation: string, rule: string | null = null): Outcome => ({
    reason,
    variation,
    rule,
    bucket: null,
    variantBucket: null,
  });

  if (flag.state === 'off') return outcome('off', flag.offVariation);
  if (unitId === null) return outcome('missing_unit', flag.defaultVariation);
  if (flag.deny.includes(unitId)) return outcome('denied', flag.offVariation);

  const allow = flag.allow.find((entry) => entry.units.includes(unitId));
  if (allow) return outcome('allowed', allow.variation, allow.id);

  // Without a usable clock every grant counts as expired. `null` and -Infinity are below any expiry.
  const hasTime = Number.isFinite(now) && now >= 0;
  const grant = hasTime && flag.testGrants.find((entry) => entry.unitId === unitId && now < entry.expiresAt);
  if (grant) return outcome('test_grant', grant.variation, grant.id);

  const attributes = contextField(context, 'attributes');
  // Each segment is evaluated once per decision. Many rules can refer to the same large segment.
  const segmentResults = new Map<string, boolean>();
  const matchesSegment = (reference: { id: string; version: number }): boolean => {
    const key = segmentKey(reference);
    let result = segmentResults.get(key);
    if (result === undefined) {
      const segment = snapshot.segments.find(
        (candidate) => candidate.id === reference.id && candidate.version === reference.version
      );
      result = segment?.conditions.every((condition) => matches(condition, unitId, attributes)) ?? false;
      segmentResults.set(key, result);
    }
    return result;
  };
  const matchesAll = (conditions: readonly FlagCondition[]): boolean =>
    conditions.every((condition) =>
      condition.op === 'segment' ? matchesSegment(condition) : matches(condition, unitId, attributes)
    );

  const rule = flag.rules.find((entry) => matchesAll(entry.conditions));
  if (rule) return outcome('rule', rule.variation, rule.id);

  const { rollout } = flag;
  if (!rollout || !matchesAll(rollout.conditions)) return outcome('default', flag.defaultVariation);

  onPercentage?.();
  const identity = {
    scope: snapshot.scope,
    flagId: flag.id,
    allocationId: rollout.allocationId,
    unitKind: flag.unit,
    unitId,
  };
  const bucket = await flagBucket({ ...identity, purpose: 'enrollment' }).catch(() => null);
  if (bucket === null) return null;
  if (bucket >= rollout.basisPoints) return { ...outcome('default', flag.defaultVariation), bucket };

  const variantBucket = await flagBucket({ ...identity, purpose: 'variant' }).catch(() => null);
  if (variantBucket === null) return null;
  let end = 0;
  const share = rollout.split.find((entry) => variantBucket < (end += entry.weight));
  // The weights add up to 10000 and a bucket is below that, so a share is always found.
  return { ...outcome('rollout', share?.variation ?? flag.defaultVariation, rollout.id), bucket, variantBucket };
};

const indexes = new WeakMap<DecodedFlagSnapshot, ReadonlyMap<string, FlagDefinition>>();
/** A flag by its key. A decoded snapshot never changes, so its index is built once. */
export const flagOf = (snapshot: DecodedFlagSnapshot, key: string): FlagDefinition | undefined => {
  let index = indexes.get(snapshot);
  if (!index) indexes.set(snapshot, (index = new Map(snapshot.flags.map((flag) => [flag.key, flag]))));
  return index.get(key);
};

/**
 * The same as `evaluateFlag`, with the ID that it used. Whoever reads the context again can get another one.
 * `onPercentage` is called when only the percentage is left to decide, and before it takes any time.
 */
export const evaluateWithUnit = async (
  input: EvaluateFlagInput<FlagValue>,
  onPercentage?: () => void
): Promise<{ readonly decision: FlagDecision<FlagValue>; readonly unitId: string | null }> => {
  const { snapshot, key, fallback } = input;
  const fallBack = (reason: FlagFallbackReason) => ({
    decision: {
      value: fallback,
      reason,
      variation: null,
      rule: null,
      bucket: null,
      variantBucket: null,
      revision: snapshot.revision,
    },
    unitId: null,
  });

  const flag = flagOf(snapshot, key);
  if (!flag) return fallBack('unknown_flag');
  if (flag.state === 'archived') return fallBack('archived_flag');
  if (flag.type !== (isRecord(fallback) ? 'json' : typeof fallback)) return fallBack('type_mismatch');

  const unitId = unitIdOf(flag, input.context);
  const outcome = await decide(flag, unitId, input, onPercentage);
  if (!outcome) return fallBack('hash_unavailable');
  const served = (flag.variations as ReadonlyArray<{ id: string; value: FlagValue }>).find(
    (entry) => entry.id === outcome.variation
  );
  const value = served?.value ?? fallback;
  if (!fits(value, fallback)) return fallBack('type_mismatch');
  return { decision: { value, ...outcome, revision: snapshot.revision }, unitId };
};

/**
 * Decides one flag. The answer depends only on the input: the function has no state, reads no clock
 * or environment and makes no request. It checks, in this order: off, missing unit, denied, allowed,
 * unexpired test grant, first matching rule, percentage rollout, default.
 *
 * @param input - Snapshot, flag key, typed fallback, context and current time.
 * @returns The value with its reason. It does not reject for a decoded snapshot.
 *
 * @example
 * const { value, reason } = await evaluateFlag({
 *   snapshot,
 *   key: 'new-dashboard',
 *   fallback: false,
 *   context: { units: { organization: 'org_123' } },
 *   now: Date.now(),
 * });
 */
export async function evaluateFlag(input: EvaluateFlagInput<boolean>): Promise<FlagDecision<boolean>>;
export async function evaluateFlag(input: EvaluateFlagInput<string>): Promise<FlagDecision<string>>;
export async function evaluateFlag(input: EvaluateFlagInput<boolean | string>): Promise<FlagDecision<boolean | string>>;
export async function evaluateFlag(input: EvaluateFlagInput<number>): Promise<FlagDecision<number>>;
export async function evaluateFlag(input: EvaluateFlagInput<FlagObject>): Promise<FlagDecision<FlagObject>>;
export async function evaluateFlag(input: EvaluateFlagInput<FlagValue>): Promise<FlagDecision<FlagValue>>;
export async function evaluateFlag(input: EvaluateFlagInput<FlagValue>): Promise<FlagDecision<FlagValue>> {
  return (await evaluateWithUnit(input)).decision;
}
