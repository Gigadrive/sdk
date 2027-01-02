import { isPlain, isRecord, type FlagJson, type FlagObject, type FlagValue } from './json';

/**
 * Flags wire format, versions 1 and 2.
 *
 * A snapshot is plain JSON that holds every flag of one scope at one revision. The full specification
 * and the golden fixtures are in `fixtures/flags/v1`, and what version 2 adds is in `fixtures/flags/v2`.
 * A released version never changes: a new field or operator needs a new version, because a reader of the
 * others rejects what it does not know.
 */

/**
 * The version for snapshots with boolean and string flags only. Every evaluator reads it, so publish this one unless a
 * flag needs more.
 */
export const FLAG_WIRE_VERSION = 1;

/** The versions that this evaluator reads. Version 2 adds number and JSON flags. */
export const FLAG_WIRE_VERSIONS = Object.freeze([1, 2] as const);

/** A version that this evaluator reads. */
export type FlagWireVersion = (typeof FLAG_WIRE_VERSIONS)[number];

/** Upper bounds of a snapshot. The decoder rejects anything above them. A publisher may set lower ones. */
export const FLAG_LIMITS = Object.freeze({
  /** UTF-8 bytes of a serialized snapshot, both as received and as `JSON.stringify` writes it. */
  snapshotBytes: 16_777_216,
  flags: 10_000,
  segments: 500,
  variations: 20,
  /** Entries in each of `allow`, `testGrants` and `rules` of one flag. */
  rules: 100,
  /** Conditions of one rule, segment or rollout. */
  conditions: 20,
  /** Entries in one list of units or values. */
  listItems: 1_000,
  /** UTF-8 bytes of an ID, unit ID or attribute name. */
  idBytes: 256,
  /** UTF-8 bytes of a string that is a variation value or is compared with an attribute. */
  stringBytes: 1_024,
  /** UTF-8 bytes of the value of a JSON variation, as `JSON.stringify` writes it. */
  jsonBytes: 16_384,
  /** Objects and lists inside each other in the value of a JSON variation, including the value itself. */
  jsonDepth: 8,
  /** Fields of one object, or entries of one list, in the value of a JSON variation. */
  jsonItems: 500,
} as const);

/** What a flag is decided for. A flag declares one kind, and only that kind can be targeted. */
export type FlagUnitKind = (typeof FLAG_UNIT_KINDS)[number];

export const FLAG_UNIT_KINDS = ['organization', 'user'] as const;

/** A value an attribute can have. Lists and objects are not supported. */
export type FlagAttribute = string | number | boolean;

/** A condition on the unit or on one attribute. A missing attribute or one of another type never matches. */
export type FlagSegmentCondition =
  | { readonly op: 'unit_in'; readonly values: readonly string[] }
  | { readonly op: 'equals'; readonly attribute: string; readonly value: FlagAttribute }
  | { readonly op: 'in'; readonly attribute: string; readonly values: readonly FlagAttribute[] }
  | { readonly op: 'lt' | 'lte' | 'gt' | 'gte'; readonly attribute: string; readonly value: number };

/** A condition of a rule or rollout. Unlike a segment, these can refer to a segment. */
export type FlagCondition =
  FlagSegmentCondition | { readonly op: 'segment'; readonly id: string; readonly version: number };

/** A reusable audience. All conditions have to match. */
export interface FlagSegment {
  readonly id: string;
  readonly version: number;
  readonly unit: FlagUnitKind;
  readonly conditions: readonly FlagSegmentCondition[];
}

/** One named outcome of a flag. */
export interface FlagVariation<T extends FlagValue = FlagValue> {
  readonly id: string;
  readonly value: T;
}

/** Units that always get a variation. */
export interface FlagAllow {
  readonly id: string;
  readonly units: readonly string[];
  readonly variation: string;
}

/** A variation for one test unit until a point in time. */
export interface FlagTestGrant {
  readonly id: string;
  readonly unitId: string;
  readonly variation: string;
  /** Unix time in milliseconds. The grant no longer applies at this instant. */
  readonly expiresAt: number;
}

/** A variation for everything that matches all conditions. */
export interface FlagRule {
  readonly id: string;
  readonly conditions: readonly FlagCondition[];
  readonly variation: string;
}

/** A stable percentage of the units that match all conditions. No conditions means every unit. */
export interface FlagRollout {
  readonly id: string;
  /** Changing this draws new buckets. Keep it to grow a percentage without moving anybody out. */
  readonly allocationId: string;
  readonly conditions: readonly FlagCondition[];
  /** Enrolled share in basis points: 0 is nobody, 10000 is everybody. */
  readonly basisPoints: number;
  /** How enrolled units are split. The weights are basis points and add up to 10000. */
  readonly split: ReadonlyArray<{ readonly variation: string; readonly weight: number }>;
}

interface LiveFlag<Type extends string, Value extends FlagValue> {
  /** The name that code asks for. */
  readonly key: string;
  /** Opaque ID that buckets are bound to. */
  readonly id: string;
  /** `off` serves the off variation to everybody, before any other rule. */
  readonly state: 'on' | 'off';
  readonly type: Type;
  readonly unit: FlagUnitKind;
  readonly variations: ReadonlyArray<FlagVariation<Value>>;
  /** Served while the flag is off, and to denied units. */
  readonly offVariation: string;
  /** Served without the declared unit, and when nothing else matches. */
  readonly defaultVariation: string;
  readonly deny: readonly string[];
  readonly allow: readonly FlagAllow[];
  readonly testGrants: readonly FlagTestGrant[];
  readonly rules: readonly FlagRule[];
  readonly rollout: FlagRollout | null;
}

/** A retired flag. It keeps its key reserved and carries no targeting. */
export interface ArchivedFlag {
  readonly key: string;
  readonly id: string;
  readonly state: 'archived';
}

/** One flag of a snapshot. Number and JSON flags need version 2. */
export type FlagDefinition =
  | LiveFlag<'boolean', boolean>
  | LiveFlag<'string', string>
  | LiveFlag<'number', number>
  | LiveFlag<'json', FlagObject>
  | ArchivedFlag;

/** Every flag of one scope at one revision, as published. */
export interface FlagSnapshot {
  readonly version: FlagWireVersion;
  /** Opaque ID of the stage or environment the flags belong to. Buckets are bound to it. */
  readonly scope: string;
  /** Goes up when a restored store starts a new history. Compared before `revision`. */
  readonly epoch: number;
  /** Goes up with every publication within an epoch. A new epoch can start at a lower one. */
  readonly revision: number;
  readonly segments: readonly FlagSegment[];
  readonly flags: readonly FlagDefinition[];
}

declare const decoded: unique symbol;

/** A snapshot that passed the decoder. It is a frozen copy, so later changes to the input do not affect it. */
export type DecodedFlagSnapshot = FlagSnapshot & { readonly [decoded]: true };

/** Why a snapshot was rejected. */
export interface FlagSnapshotIssue {
  readonly code: 'invalid_json' | 'unsupported_version' | 'malformed' | 'limit_exceeded';
  /** Where the problem is, such as `flags[0].rules[2].variation`. Empty for the snapshot itself. */
  readonly path: string;
  /** Explains the problem without repeating values from the snapshot. */
  readonly message: string;
}

/** Result of decoding a snapshot. */
export type FlagSnapshotResult =
  | { readonly ok: true; readonly snapshot: DecodedFlagSnapshot }
  | { readonly ok: false; readonly issue: FlagSnapshotIssue };

class SnapshotFailure extends Error {
  constructor(readonly issue: FlagSnapshotIssue) {
    super(issue.message);
  }
}

const fail = (path: string, message: string, code: FlagSnapshotIssue['code'] = 'malformed'): never => {
  throw new SnapshotFailure({ code, path, message });
};

/**
 * Whether paths are written. They are only needed for the one entry that has a problem, and writing them for thousands of
 * flags took longer than the checks. See {@link located}.
 */
let isLocating = false;

const at = (path: string, key: string): string => (isLocating ? (path === '' ? key : `${path}.${key}`) : '');

const entryOf = (path: string, index: number): string => (isLocating ? `${path}[${index}]` : '');

/** Runs a check without paths, and once more with them when it finds a problem. Each run has to do the same. */
const located = <T>(check: () => T): T => {
  try {
    return check();
  } catch (error) {
    if (!(error instanceof SnapshotFailure) || isLocating) throw error;
  }
  isLocating = true;
  try {
    return check();
  } finally {
    isLocating = false;
  }
};

const bytesOf = (value: string): number => new TextEncoder().encode(value).length;

/** No character of a string takes more than three bytes, so most of them need no count. */
const hasAtMost = (value: string, maxBytes: number): boolean =>
  value.length * 3 <= maxBytes || (value.length <= maxBytes && bytesOf(value) <= maxBytes);

const SURROGATE = /\p{Surrogate}/u;

/** Whether a string has a UTF-8 form of at most `maxBytes`. A lone surrogate has none. */
export const isEncodable = (value: string, maxBytes: number): boolean =>
  value.length <= maxBytes && !SURROGATE.test(value) && hasAtMost(value, maxBytes);

const record = (value: unknown, path: string, keys: readonly string[]): Record<string, unknown> => {
  if (!isRecord(value)) return fail(path, 'Expected an object');
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(at(path, key), 'Required field is missing');
  if (Object.keys(value).length !== keys.length) fail(path, `Expected only these fields: ${keys.join(', ')}`);
  return value;
};

const list = <T>(
  value: unknown,
  path: string,
  max: number,
  item: (value: unknown, path: string) => T,
  min = 0
): readonly T[] => {
  if (!Array.isArray(value)) return fail(path, 'Expected a list');
  if (value.length > max) fail(path, `Expected at most ${max} entries`, 'limit_exceeded');
  if (value.length < min) fail(path, `Expected at least ${min} entries`);
  // `Array.from` with a callback takes several times as long while the code is cold.
  const items: T[] = [];
  for (let index = 0; index < value.length; index++) items.push(item(value[index], entryOf(path, index)));
  return Object.freeze(items);
};

const text = (value: unknown, path: string, maxBytes: number): string => {
  if (typeof value !== 'string') return fail(path, 'Expected a string');
  if (value.length > maxBytes) fail(path, `Expected at most ${maxBytes} bytes`, 'limit_exceeded');
  if (SURROGATE.test(value)) fail(path, 'Expected well-formed Unicode');
  if (!hasAtMost(value, maxBytes)) fail(path, `Expected at most ${maxBytes} bytes`, 'limit_exceeded');
  return value;
};

const id = (value: unknown, path: string): string => {
  const result = text(value, path, FLAG_LIMITS.idBytes);
  return result === '' ? fail(path, 'Expected a non-empty string') : result;
};

const integer = (value: unknown, path: string, min: number, max: number = Number.MAX_SAFE_INTEGER): number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : fail(path, `Expected an integer from ${min} to ${max}`);

const oneOf = <const T extends string>(value: unknown, path: string, options: readonly T[]): T =>
  options.find((option) => option === value) ?? fail(path, `Expected one of: ${options.join(', ')}`);

const finite = (value: unknown, path: string): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fail(path, 'Expected a finite number');

const attribute = (value: unknown, path: string): FlagAttribute => {
  if (typeof value === 'boolean') return value;
  return typeof value === 'number' ? finite(value, path) : text(value, path, FLAG_LIMITS.stringBytes);
};

/** Names that reach a prototype when code copies an object field by field. */
const UNSAFE_FIELDS = ['__proto__', 'constructor', 'prototype'];

/** Checks a part of a JSON value. A problem is reported at the whole value, because field names belong to the flag. */
const json = (value: unknown, path: string, depth: number): FlagJson => {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return finite(value, path);
  if (typeof value === 'string') return text(value, path, FLAG_LIMITS.jsonBytes);
  if (depth === 0) fail(path, `Expected at most ${FLAG_LIMITS.jsonDepth} levels`, 'limit_exceeded');
  return Array.isArray(value)
    ? list(value, path, FLAG_LIMITS.jsonItems, (entry) => json(entry, path, depth - 1))
    : jsonObject(value, path, depth);
};

const jsonObject = (value: unknown, path: string, depth: number): FlagObject => {
  if (!isRecord(value) || !isPlain(value)) return fail(path, 'Expected JSON');
  const fields = Object.entries(value);
  if (fields.length > FLAG_LIMITS.jsonItems) {
    fail(path, `Expected at most ${FLAG_LIMITS.jsonItems} fields`, 'limit_exceeded');
  }
  if (fields.some(([field]) => UNSAFE_FIELDS.includes(field))) {
    fail(path, `Expected no field with the name ${UNSAFE_FIELDS.join(', ')}`);
  }
  return Object.freeze(
    Object.fromEntries(fields.map(([field, entry]) => [id(field, path), json(entry, path, depth - 1)]))
  );
};

const jsonValue = (value: unknown, path: string): FlagObject => {
  const checked = isRecord(value) ? jsonObject(value, path, FLAG_LIMITS.jsonDepth) : fail(path, 'Expected an object');
  return bytesOf(JSON.stringify(checked)) > FLAG_LIMITS.jsonBytes
    ? fail(path, `Expected at most ${FLAG_LIMITS.jsonBytes} bytes`, 'limit_exceeded')
    : checked;
};

const unique = <T>(entries: readonly T[], path: string, field: string, identify: (entry: T) => string): void => {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const identity = identify(entry);
    if (seen.has(identity)) fail(at(entryOf(path, index), field), 'Expected a unique value');
    seen.add(identity);
  });
};

/** One expression for all of them, because a snapshot can have hundreds of thousands. Anything unusual goes the long way. */
const isShortId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length * 3 <= FLAG_LIMITS.idBytes && !SURROGATE.test(value);

const units = (value: unknown, path: string): readonly string[] => {
  if (!Array.isArray(value) || value.length > FLAG_LIMITS.listItems)
    return list(value, path, FLAG_LIMITS.listItems, id);
  const items: string[] = [];
  // By index, because `every` skips the holes of a list.
  for (let index = 0; index < value.length; index++) {
    const item: unknown = value[index];
    if (!isShortId(item)) return list(value, path, FLAG_LIMITS.listItems, id);
    items.push(item);
  }
  return Object.freeze(items);
};

/** Reads a field that decides how the rest is checked. An inherited one counts as missing, like all others. */
const own = (value: Record<string, unknown>, key: string): unknown =>
  Object.hasOwn(value, key) ? value[key] : undefined;

const opOf = (value: unknown, path: string): unknown =>
  isRecord(value) ? own(value, 'op') : fail(path, 'Expected an object');

const segmentCondition = (value: unknown, path: string): FlagSegmentCondition => {
  const op = oneOf(opOf(value, path), at(path, 'op'), ['unit_in', 'equals', 'in', 'lt', 'lte', 'gt', 'gte']);
  if (op === 'unit_in') {
    const input = record(value, path, ['op', 'values']);
    return Object.freeze({ op, values: units(input.values, at(path, 'values')) });
  }
  if (op === 'in') {
    const input = record(value, path, ['op', 'attribute', 'values']);
    return Object.freeze({
      op,
      attribute: id(input.attribute, at(path, 'attribute')),
      values: list(input.values, at(path, 'values'), FLAG_LIMITS.listItems, attribute),
    });
  }
  const input = record(value, path, ['op', 'attribute', 'value']);
  const name = id(input.attribute, at(path, 'attribute'));
  return op === 'equals'
    ? Object.freeze({ op, attribute: name, value: attribute(input.value, at(path, 'value')) })
    : Object.freeze({ op, attribute: name, value: finite(input.value, at(path, 'value')) });
};

const segment = (value: unknown, path: string): FlagSegment => {
  const input = record(value, path, ['id', 'version', 'unit', 'conditions']);
  return Object.freeze({
    id: id(input.id, at(path, 'id')),
    version: integer(input.version, at(path, 'version'), 1),
    unit: oneOf(input.unit, at(path, 'unit'), FLAG_UNIT_KINDS),
    conditions: list(input.conditions, at(path, 'conditions'), FLAG_LIMITS.conditions, segmentCondition, 1),
  });
};

/** Identifies one version of a segment. The version comes first, so no ID can imitate another pair. */
export const segmentKey = (reference: { id: string; version: number }): string =>
  `${reference.version}:${reference.id}`;

const flag = (
  value: unknown,
  path: string,
  version: FlagWireVersion,
  segments: ReadonlyMap<string, FlagSegment>
): FlagDefinition => {
  if (!isRecord(value)) return fail(path, 'Expected an object');
  const state = oneOf(own(value, 'state'), at(path, 'state'), ['on', 'off', 'archived']);
  if (state === 'archived') {
    const input = record(value, path, ['key', 'id', 'state']);
    return Object.freeze({ key: id(input.key, at(path, 'key')), id: id(input.id, at(path, 'id')), state });
  }

  const input = record(value, path, [
    'key',
    'id',
    'state',
    'type',
    'unit',
    'variations',
    'offVariation',
    'defaultVariation',
    'deny',
    'allow',
    'testGrants',
    'rules',
    'rollout',
  ]);
  const type = oneOf(
    input.type,
    at(path, 'type'),
    version === 1 ? ['boolean', 'string'] : ['boolean', 'string', 'number', 'json']
  );
  const unit: FlagUnitKind = oneOf(input.unit, at(path, 'unit'), FLAG_UNIT_KINDS);

  const variationsOf = <T extends FlagValue>(
    valueOf: (value: unknown, path: string) => T
  ): ReadonlyArray<FlagVariation<T>> => {
    const variations = list(
      input.variations,
      at(path, 'variations'),
      FLAG_LIMITS.variations,
      (entry, entryPath) => {
        const fields = record(entry, entryPath, ['id', 'value']);
        return Object.freeze({
          id: id(fields.id, at(entryPath, 'id')),
          value: valueOf(fields.value, at(entryPath, 'value')),
        });
      },
      1
    );
    unique(variations, at(path, 'variations'), 'id', (entry) => entry.id);
    return variations;
  };
  const typedVariations = () => {
    switch (type) {
      case 'boolean':
        return {
          type,
          variations: variationsOf((entry, entryPath) =>
            typeof entry === 'boolean' ? entry : fail(entryPath, 'Expected a boolean')
          ),
        };
      case 'string':
        return {
          type,
          variations: variationsOf((entry, entryPath) => text(entry, entryPath, FLAG_LIMITS.stringBytes)),
        };
      case 'number':
        return { type, variations: variationsOf(finite) };
      case 'json':
        return { type, variations: variationsOf(jsonValue) };
    }
  };
  const typed = typedVariations();

  const variationIds = new Set(typed.variations.map((entry) => entry.id));
  const variation = (entry: unknown, entryPath: string): string => {
    const reference = id(entry, entryPath);
    return variationIds.has(reference) ? reference : fail(entryPath, 'Expected the ID of a variation of this flag');
  };

  const condition = (entry: unknown, entryPath: string): FlagCondition => {
    if (opOf(entry, entryPath) !== 'segment') return segmentCondition(entry, entryPath);
    const fields = record(entry, entryPath, ['op', 'id', 'version']);
    const reference = {
      op: 'segment' as const,
      id: id(fields.id, at(entryPath, 'id')),
      version: integer(fields.version, at(entryPath, 'version'), 1),
    };
    const target = segments.get(segmentKey(reference));
    if (target === undefined) return fail(entryPath, 'Expected a segment of this snapshot');
    if (target.unit !== unit) fail(entryPath, 'Expected a segment with the same unit as the flag');
    return Object.freeze(reference);
  };

  const rules = <T extends { id: string }>(
    field: 'allow' | 'testGrants' | 'rules',
    item: (value: unknown, path: string) => T
  ): readonly T[] => {
    const entries = list(input[field], at(path, field), FLAG_LIMITS.rules, item);
    unique(entries, at(path, field), 'id', (entry) => entry.id);
    return entries;
  };

  const rollout = (entry: unknown, entryPath: string): FlagRollout | null => {
    if (entry === null) return null;
    const fields = record(entry, entryPath, ['id', 'allocationId', 'conditions', 'basisPoints', 'split']);
    const split = list(
      fields.split,
      at(entryPath, 'split'),
      FLAG_LIMITS.variations,
      (share, sharePath) => {
        const shareFields = record(share, sharePath, ['variation', 'weight']);
        return Object.freeze({
          variation: variation(shareFields.variation, at(sharePath, 'variation')),
          weight: integer(shareFields.weight, at(sharePath, 'weight'), 0, 10_000),
        });
      },
      1
    );
    if (split.reduce((sum, share) => sum + share.weight, 0) !== 10_000) {
      fail(at(entryPath, 'split'), 'Expected weights that add up to 10000');
    }
    return Object.freeze({
      id: id(fields.id, at(entryPath, 'id')),
      allocationId: id(fields.allocationId, at(entryPath, 'allocationId')),
      conditions: list(fields.conditions, at(entryPath, 'conditions'), FLAG_LIMITS.conditions, condition),
      basisPoints: integer(fields.basisPoints, at(entryPath, 'basisPoints'), 0, 10_000),
      split,
    });
  };

  return Object.freeze({
    key: id(input.key, at(path, 'key')),
    id: id(input.id, at(path, 'id')),
    state,
    unit,
    ...typed,
    offVariation: variation(input.offVariation, at(path, 'offVariation')),
    defaultVariation: variation(input.defaultVariation, at(path, 'defaultVariation')),
    deny: units(input.deny, at(path, 'deny')),
    allow: rules('allow', (entry, entryPath) => {
      const fields = record(entry, entryPath, ['id', 'units', 'variation']);
      return Object.freeze({
        id: id(fields.id, at(entryPath, 'id')),
        units: units(fields.units, at(entryPath, 'units')),
        variation: variation(fields.variation, at(entryPath, 'variation')),
      });
    }),
    testGrants: rules('testGrants', (entry, entryPath) => {
      const fields = record(entry, entryPath, ['id', 'unitId', 'variation', 'expiresAt']);
      return Object.freeze({
        id: id(fields.id, at(entryPath, 'id')),
        unitId: id(fields.unitId, at(entryPath, 'unitId')),
        variation: variation(fields.variation, at(entryPath, 'variation')),
        expiresAt: integer(fields.expiresAt, at(entryPath, 'expiresAt'), 0),
      });
    }),
    rules: rules('rules', (entry, entryPath) => {
      const fields = record(entry, entryPath, ['id', 'conditions', 'variation']);
      return Object.freeze({
        id: id(fields.id, at(entryPath, 'id')),
        conditions: list(fields.conditions, at(entryPath, 'conditions'), FLAG_LIMITS.conditions, condition, 1),
        variation: variation(fields.variation, at(entryPath, 'variation')),
      });
    }),
    rollout: rollout(input.rollout, at(path, 'rollout')),
  });
};

const TOO_LARGE: FlagSnapshotIssue = {
  code: 'limit_exceeded',
  path: '',
  message: `Expected at most ${FLAG_LIMITS.snapshotBytes} bytes`,
};

/** Checks the entries of a list one by one. When asked to, adds up what `JSON.stringify` writes for the list. */
function* listInSteps<T>(
  value: unknown,
  path: string,
  max: number,
  isMeasured: boolean,
  item: (value: unknown, path: string) => T
): Generator<undefined, { readonly items: readonly T[]; readonly bytes: number }> {
  const items: T[] = [];
  let bytes = 0;
  for (const [index, entry] of located(() => list(value, path, max, (each) => each)).entries()) {
    const checked = located(() => item(entry, entryOf(path, index)));
    if (isMeasured) bytes += bytesOf(JSON.stringify(checked)) + (index === 0 ? 0 : 1);
    items.push(checked);
    yield;
  }
  return { items: Object.freeze(items), bytes };
}

/**
 * Checks a snapshot, and stops after each flag and segment so that the caller can let others work in between. The size
 * is measured on the checked copy, which always has a JSON form, unless the caller knows that it is within the limit.
 */
function* snapshotInSteps(value: unknown, isMeasured = true): Generator<undefined, FlagSnapshot> {
  if (!isRecord(value)) return fail('', 'Expected an object');
  const named = own(value, 'version');
  const version = FLAG_WIRE_VERSIONS.find((known) => known === named);
  if (version === undefined) {
    return Number.isInteger(named)
      ? fail('version', `Expected version ${FLAG_WIRE_VERSIONS.join(' or ')}`, 'unsupported_version')
      : fail('version', 'Expected an integer');
  }
  const input = located(() => record(value, '', ['version', 'scope', 'epoch', 'revision', 'segments', 'flags']));
  const { items: segments, bytes: segmentBytes } = yield* listInSteps(
    input.segments,
    'segments',
    FLAG_LIMITS.segments,
    isMeasured,
    segment
  );
  located(() => unique(segments, 'segments', 'id', segmentKey));
  const segmentsByKey = new Map(segments.map((entry) => [segmentKey(entry), entry]));
  const { items: flags, bytes: flagBytes } = yield* listInSteps(
    input.flags,
    'flags',
    FLAG_LIMITS.flags,
    isMeasured,
    (entry, path) => flag(entry, path, version, segmentsByKey)
  );
  located(() => {
    unique(flags, 'flags', 'key', (entry) => entry.key);
    unique(flags, 'flags', 'id', (entry) => entry.id);
  });
  const head = {
    version,
    scope: id(input.scope, 'scope'),
    epoch: integer(input.epoch, 'epoch', 1),
    revision: integer(input.revision, 'revision', 1),
  };
  if (isMeasured) {
    const headBytes = bytesOf(JSON.stringify({ ...head, segments: [], flags: [] }));
    if (headBytes + segmentBytes + flagBytes > FLAG_LIMITS.snapshotBytes) throw new SnapshotFailure(TOO_LARGE);
  }
  return Object.freeze({ ...head, segments, flags });
}

/** Whether a snapshot is above the size limit as text. Cheap for one that is far above it. */
export const isTooLarge = (json: string): boolean =>
  json.length > FLAG_LIMITS.snapshotBytes || bytesOf(json) > FLAG_LIMITS.snapshotBytes;

const tooLarge = (): FlagSnapshotResult => ({ ok: false, issue: TOO_LARGE });

/** Returns the problem that a check ended with. Anything else is a fault of this code or of the runtime. */
const rejected = (error: unknown): FlagSnapshotResult => {
  if (error instanceof SnapshotFailure) return { ok: false, issue: error.issue };
  // The JSON of one flag is longer than the longest string the runtime can hold.
  if (error instanceof RangeError) return tooLarge();
  throw error;
};

const accepted = (checked: FlagSnapshot): FlagSnapshotResult => ({
  ok: true,
  snapshot: checked as DecodedFlagSnapshot,
});

/**
 * Whether `JSON.stringify` can write more than the text has. It writes everything in its shortest form, except for a
 * number with an exponent, because `1e20` becomes 21 digits, and for one with more digits than a number can keep:
 * `9999999999999999` becomes `10000000000000000`. What looks like one inside a string only costs the measurement.
 */
const canGrow = (json: string): boolean => /[:,[]\s*-?\d(?:[\d.]*e|[\d.]{15})/i.test(json);

/** The value of a JSON text, or why it has none. */
const valueOf = (json: string): { readonly value: unknown; readonly isMeasured: boolean } | FlagSnapshotResult => {
  if (isTooLarge(json)) return tooLarge();
  try {
    return { value: JSON.parse(json) as unknown, isMeasured: canGrow(json) };
  } catch {
    return { ok: false, issue: { code: 'invalid_json', path: '', message: 'Expected valid JSON' } };
  }
};

/**
 * Checks a parsed snapshot. Nothing is coerced, defaulted or dropped: one unknown field, operator or
 * reference rejects the whole snapshot, so a reader never applies a rule it only half understands.
 * The size limit applies to what `JSON.stringify` writes for the snapshot.
 *
 * @param value - The parsed JSON value.
 * @returns The snapshot, or the first problem found. Never throws for JSON data.
 */
export const decodeFlagSnapshot = (value: unknown): FlagSnapshotResult => decodeAtOnce(value);

const decodeAtOnce = (value: unknown, isMeasured?: boolean): FlagSnapshotResult => {
  try {
    const steps = snapshotInSteps(value, isMeasured);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return accepted(step.value);
  } catch (error) {
    return rejected(error);
  }
};

/**
 * Parses and checks a serialized snapshot, including its size.
 *
 * @param json - The snapshot as JSON text.
 * @returns The snapshot, or the first problem found.
 */
export const parseFlagSnapshot = (json: string): FlagSnapshotResult => {
  const parsed = valueOf(json);
  return 'value' in parsed ? decodeAtOnce(parsed.value, parsed.isMeasured) : parsed;
};

/** How long it works before others get a turn. */
const STEP_MS = 10;
/**
 * How long it waits for others in total. On a server that is busy all the time, one turn can take as long as the
 * whole check. New rules matter there too, so it then finishes without another pause.
 */
const WAIT_MS = 500;

export interface FlagSnapshotCheckOptions {
  /**
   * An `AbortSignal`, which ends the check at the start or at the next pause. It then rejects with the reason of the
   * signal. Described by what it needs, because this file also works without the types of a browser or of Node.js.
   */
  signal?: { throwIfAborted(): void };
}

/** Works for a few milliseconds at a time. In between, everything runs that waits, such as other requests. */
const createPauses = (signal: FlagSnapshotCheckOptions['signal']) => {
  signal?.throwIfAborted();
  let since = performance.now();
  let left = WAIT_MS;
  return {
    isDue: (): boolean => left > 0 && performance.now() - since >= STEP_MS,
    take: async (): Promise<void> => {
      const from = performance.now();
      await new Promise((resolve) => setTimeout(resolve));
      signal?.throwIfAborted();
      since = performance.now();
      left -= since - from;
    },
  };
};

const decodeWithPauses = async (
  value: unknown,
  pauses: ReturnType<typeof createPauses>,
  isMeasured?: boolean
): Promise<FlagSnapshotResult> => {
  const steps = snapshotInSteps(value, isMeasured);
  for (;;) {
    // What the pause rejects with is no problem of the snapshot.
    if (pauses.isDue()) await pauses.take();
    try {
      const step = steps.next();
      if (step.done) return accepted(step.value);
    } catch (error) {
      return rejected(error);
    }
  }
};

/**
 * The same as {@link decodeFlagSnapshot}, for a server that answers requests at the same time. Thousands of flags take
 * long enough to hold up the others, so it stops for them every few milliseconds. After half a second of waiting for
 * others, it finishes in one go. Do not change `value` until it is done.
 *
 * @param value - The parsed JSON value.
 * @returns The snapshot, or the first problem found. Rejects only when `signal` ends the check.
 */
export const decodeFlagSnapshotAsync = async (
  value: unknown,
  { signal }: FlagSnapshotCheckOptions = {}
): Promise<FlagSnapshotResult> => decodeWithPauses(value, createPauses(signal));

/**
 * The same as {@link parseFlagSnapshot}, with pauses like {@link decodeFlagSnapshotAsync}. Only `JSON.parse` runs in one
 * go, which takes about 40 ms for 5,000 flags.
 *
 * @param json - The snapshot as JSON text.
 * @returns The snapshot, or the first problem found. Rejects only when `signal` ends the check.
 */
export const parseFlagSnapshotAsync = async (
  json: string,
  { signal }: FlagSnapshotCheckOptions = {}
): Promise<FlagSnapshotResult> => {
  const pauses = createPauses(signal);
  const parsed = valueOf(json);
  return 'value' in parsed ? decodeWithPauses(parsed.value, pauses, parsed.isMeasured) : parsed;
};
