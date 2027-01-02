import { afterEach, describe, expect, it, vi } from 'vitest';
import buckets from '../../fixtures/flags/v1/buckets.json';
import decisions from '../../fixtures/flags/v1/decisions.json';
import invalid from '../../fixtures/flags/v1/invalid-snapshots.json';
import decisions2 from '../../fixtures/flags/v2/decisions.json';
import invalid2 from '../../fixtures/flags/v2/invalid-snapshots.json';
import {
  decodeFlagSnapshot,
  decodeFlagSnapshotAsync,
  evaluateFlag,
  FLAG_LIMITS,
  flagBucket,
  parseFlagSnapshot,
  parseFlagSnapshotAsync,
  type DecodedFlagSnapshot,
  type EvaluateFlagInput,
  type FlagBucketInput,
  type FlagContext,
} from './evaluator';

type Json = Record<string | number, any>;
interface Edit {
  path: Array<string | number>;
  value?: unknown;
  remove?: boolean;
}

const edited = (edits: Edit[] = [], original: unknown = decisions.snapshot): Json => {
  const snapshot = structuredClone(original) as Json;
  for (const { path, value, remove } of edits) {
    const parent = path.slice(0, -1).reduce((node, key) => node[key], snapshot);
    const key = path[path.length - 1];
    if (remove) delete parent[key];
    else parent[key] = value;
  }
  return snapshot;
};

const decode = (value: unknown): DecodedFlagSnapshot => {
  const result = decodeFlagSnapshot(value);
  if (!result.ok) throw new Error(`${result.issue.path}: ${result.issue.message}`);
  return result.snapshot;
};

const evaluate = (input: unknown) => evaluateFlag(input as EvaluateFlagInput<boolean | string>);
/** For tests with megabytes of rules, which take a while on a busy machine. */
const SLOW_MS = 30_000;
const ORG = { units: { organization: 'org-408' } }; // bucket 0 of the "rollout" flag

/** A runtime without the modules of Node.js, such as a browser or a worker at the edge. */
const onlyWebCrypto = () => vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('flagBucket', () => {
  it.each(buckets.vectors)('matches the golden vector: $name', async (vector) => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const modules = onlyWebCrypto();
    const { scope, flagId, allocationId, unitKind, unitId, purpose } = vector;
    const input = { scope, flagId, allocationId, unitKind, unitId, purpose } as FlagBucketInput;
    expect(await flagBucket(input)).toBe(vector.bucket);
    expect(Buffer.from(digest.mock.calls[0][1] as Uint8Array).toString('hex')).toBe(vector.messageHex);
    // Node.js hashes at once, and has to come to the same bucket.
    modules.mockRestore();
    expect(await flagBucket(input)).toBe(vector.bucket);
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0x00000000, 0],
    [0x00068db8, 0], // the last value of bucket 0
    [0x00068db9, 1],
    [0xfff97247, 9998],
    [0xfff97248, 9999],
    [0xffffffff, 9999],
  ])('rounds the hash prefix %i down to bucket %i', async (prefix, bucket) => {
    const digest = new Uint8Array(32).fill(0xff);
    new DataView(digest.buffer).setUint32(0, prefix);
    onlyWebCrypto();
    vi.stubGlobal('crypto', { subtle: { digest: () => Promise.resolve(digest.buffer) } });
    const input = { scope: 's', flagId: 'f', allocationId: 'a', unitKind: 'user', unitId: 'u' } as const;
    expect(await flagBucket({ ...input, purpose: 'enrollment' })).toBe(bucket);
  });

  it('uses node:crypto when an older Node.js has no global Web Crypto', async () => {
    onlyWebCrypto();
    vi.stubGlobal('crypto', undefined);
    const [vector] = buckets.vectors;
    expect(await flagBucket(vector as FlagBucketInput)).toBe(vector.bucket);
  });
});

describe('evaluateFlag', () => {
  it.each(decisions.cases)('decides: $name', async ({ edits, key, fallback, context, now, expected }) => {
    const snapshot = decode(edited(edits));
    expect(await evaluate({ snapshot, key, fallback, context, now })).toEqual(expected);
  });

  it.each(decisions2.cases)('decides in version 2: $name', async ({ edits, key, fallback, context, now, expected }) => {
    const snapshot = decode(edited(edits, decisions2.snapshot));
    expect(await evaluate({ snapshot, key, fallback, context, now })).toEqual(expected);
  });

  it('keeps every unit of 10% enrolled with the same variation at 20%', async () => {
    const at = (basisPoints: number, revision: number) =>
      decode(
        edited([
          { path: ['revision'], value: revision },
          { path: ['flags', 4, 'rollout', 'basisPoints'], value: basisPoints },
        ])
      );
    const [ten, twenty] = [at(1000, 1), at(2000, 2)];
    const enrolled = { ten: 0, twenty: 0 };
    for (let n = 0; n < 2000; n++) {
      const input = {
        key: 'experiment',
        fallback: '',
        context: { units: { organization: `org-${n}` }, attributes: { plan: 'pro' } },
        now: 0,
      };
      const [before, after] = await Promise.all([
        evaluateFlag({ ...input, snapshot: ten }),
        evaluateFlag({ ...input, snapshot: twenty }),
      ]);
      if (after.reason === 'rollout') enrolled.twenty++;
      if (before.reason !== 'rollout') continue;
      enrolled.ten++;
      expect(after).toEqual({ ...before, revision: 2 });
    }
    // Loose bounds: the hash is fixed, so these counts never change.
    expect(enrolled.ten).toBeGreaterThan(150);
    expect(enrolled.ten).toBeLessThan(250);
    expect(enrolled.twenty).toBeGreaterThan(340);
    expect(enrolled.twenty).toBeLessThan(460);
  });

  it('evaluates a segment once, however many rules refer to it', async () => {
    const reference = { op: 'segment', id: 'big-pro', version: 1 };
    const never = { op: 'equals', attribute: 'plan', value: 'never' };
    const rules = Array.from({ length: FLAG_LIMITS.rules }, (_, n) => ({
      id: `r${n}`,
      conditions: [reference, reference, never],
      variation: 'on',
    }));
    const snapshot = decode(edited([{ path: ['flags', 1, 'rules'], value: rules }]));
    let reads = 0;
    const attributes = {
      plan: 'pro',
      get seats() {
        reads++;
        return 50;
      },
    };
    const context = { ...ORG, attributes };
    expect(await evaluateFlag({ snapshot, key: 'dashboard', fallback: true, context, now: 0 })).toMatchObject({
      reason: 'default',
    });
    expect(reads).toBe(1);
  });

  it('never matches NaN, infinity or an inherited attribute', async () => {
    const snapshot = decode(decisions.snapshot);
    const inherited = Object.create({ plan: '1' }) as Record<string, string>;
    for (const attributes of [{ age: NaN }, { age: -Infinity }, { plan: NaN }, inherited]) {
      const context = { ...ORG, attributes };
      expect(await evaluateFlag({ snapshot, key: 'attributes', fallback: '', context, now: 0 })).toMatchObject({
        reason: 'default',
      });
    }
  });

  it('treats a unit that is not a well-formed string as missing', async () => {
    const snapshot = decode(decisions.snapshot);
    for (const organization of ['\ud800', 7, null]) {
      const input = { snapshot, key: 'rollout', fallback: false, context: { units: { organization } }, now: 0 };
      expect(await evaluate(input)).toMatchObject({ reason: 'missing_unit', variation: 'off' });
    }
  });

  it('works without optional context', async () => {
    const snapshot = decode(decisions.snapshot);
    expect(await evaluateFlag({ snapshot, key: 'rollout', fallback: true, context: {}, now: 0 })).toMatchObject({
      reason: 'missing_unit',
    });
    expect(await evaluateFlag({ snapshot, key: 'attributes', fallback: '', context: ORG, now: 0 })).toMatchObject({
      reason: 'default',
    });
  });

  it('treats a context, units or attributes that are not objects as empty', async () => {
    const rules = [{ id: 'first', conditions: [{ op: 'equals', attribute: '0', value: 'p' }], variation: 'on' }];
    const snapshot = decode(edited([{ path: ['flags', 1, 'rules'], value: rules }]));
    const decideFor = (context: unknown) =>
      evaluateFlag({ snapshot, key: 'dashboard', fallback: true, context: context as FlagContext, now: 0 });
    expect(await decideFor({ ...ORG, attributes: { 0: 'p' } })).toMatchObject({ reason: 'rule', rule: 'first' });
    for (const attributes of [['p'], 'p', 1, null]) {
      expect((await decideFor({ ...ORG, attributes })).rule).not.toBe('first');
    }
    for (const context of [undefined, null, 'org', [], { units: null }, { units: ['org-1'] }, { units: 'org-1' }]) {
      expect(await decideFor(context)).toMatchObject({ reason: 'missing_unit', value: false });
    }
  });

  it('ignores inherited units and attributes', async () => {
    const snapshot = decode(decisions.snapshot);
    const units = { organization: 'org-allowed' };
    const decideFor = (context: unknown) => evaluate({ snapshot, key: 'dashboard', fallback: false, context, now: 0 });
    expect(await decideFor({ units: Object.create(units) as unknown })).toMatchObject({ reason: 'missing_unit' });
    expect(await decideFor(Object.create({ units }))).toMatchObject({ reason: 'missing_unit' });
    const attributes = { plan: 'pro', seats: 50 };
    expect(await decideFor({ ...ORG, attributes })).toMatchObject({ reason: 'rule', rule: 'big-pro' });
    expect(await decideFor(Object.assign(Object.create({ attributes }) as object, ORG))).toMatchObject({
      reason: 'default',
    });
  });

  it.each([NaN, Infinity, -Infinity, -1, null, undefined, '', '0', false, []])(
    'treats every grant as expired when the time is %j',
    async (now) => {
      const snapshot = decode(decisions.snapshot);
      const context = { units: { organization: 'org-test' } };
      expect(await evaluate({ snapshot, key: 'dashboard', fallback: true, context, now })).toMatchObject({
        reason: 'default',
      });
    }
  );

  it('returns the fallback only for a percentage when hashing fails', async () => {
    const snapshot = decode(decisions.snapshot);
    onlyWebCrypto();
    vi.stubGlobal('crypto', { subtle: { digest: () => Promise.reject(new Error('disabled')) } });
    expect(await evaluateFlag({ snapshot, key: 'rollout', fallback: true, context: ORG, now: 0 })).toMatchObject({
      value: true,
      reason: 'hash_unavailable',
      variation: null,
    });
    const allowed = { units: { organization: 'org-allowed' } };
    expect(await evaluateFlag({ snapshot, key: 'dashboard', fallback: false, context: allowed, now: 0 })).toMatchObject(
      { value: true, reason: 'allowed' }
    );
  });

  it('returns no bucket when only the second hash fails', async () => {
    const snapshot = decode(decisions.snapshot);
    onlyWebCrypto();
    const { subtle } = crypto;
    const digest = vi.fn(() => Promise.reject(new Error('disabled')));
    digest.mockImplementationOnce(((...input: Parameters<typeof subtle.digest>) => subtle.digest(...input)) as never);
    vi.stubGlobal('crypto', { subtle: { digest } });
    expect(await evaluateFlag({ snapshot, key: 'rollout', fallback: true, context: ORG, now: 0 })).toEqual({
      value: true,
      reason: 'hash_unavailable',
      variation: null,
      rule: null,
      bucket: null,
      variantBucket: null,
      revision: 42,
    });
    expect(digest).toHaveBeenCalledTimes(2);
  });

  it('makes no request and reads no clock', async () => {
    const forbidden = vi.fn(() => {
      throw new Error('not allowed');
    });
    vi.stubGlobal('fetch', forbidden);
    const clock = vi.spyOn(Date, 'now').mockImplementation(forbidden);
    try {
      const snapshot = decode(decisions.snapshot);
      await evaluateFlag({ snapshot, key: 'rollout', fallback: false, context: ORG, now: 0 });
    } finally {
      clock.mockRestore();
    }
    expect(forbidden).not.toHaveBeenCalled();
  });
});

describe('decodeFlagSnapshot', () => {
  // This evaluator also reads version 2, which has its own cases.
  it.each(invalid.cases.filter(({ edits }) => !edits.some(({ value }) => value === 2)))(
    'rejects: $name',
    ({ edits, code, path }) => {
      expect(decodeFlagSnapshot(edited(edits as Edit[]))).toMatchObject({ ok: false, issue: { code, path } });
    }
  );

  it.each(invalid2.cases)('rejects in version 2: $name', ({ edits, code, path }) => {
    const value = edited(edits as Edit[], decisions2.snapshot);
    expect(decodeFlagSnapshot(value)).toMatchObject({ ok: false, issue: { code, path } });
  });

  it('rejects a list with holes, which JSON cannot have', () => {
    for (const deny of [Object.assign([], { 1: 'ann' }), new Array(3)]) {
      expect(decodeFlagSnapshot(edited([{ path: ['flags', 1, 'deny'], value: deny }]))).toMatchObject({
        ok: false,
        issue: { code: 'malformed', path: 'flags[1].deny[0]' },
      });
    }
  });

  // Too long for the shared fixtures.
  it.each<[string, unknown, boolean]>([
    ['500 fields and entries', { ...Array(499).fill(0), list: Array(500).fill(0) }, true],
    ['501 fields', { ...Array(501).fill(0) }, false],
    ['501 entries', { list: Array(501).fill(0) }, false],
    ['16,384 bytes', { text: 'ä'.repeat(8_186) + 'a' }, true],
    ['16,385 bytes', { text: 'ä'.repeat(8_187) }, false],
  ])('limits a JSON value: %s', (_name, value, ok) => {
    const result = decodeFlagSnapshot(
      edited([{ path: ['flags', 3, 'variations', 0, 'value'], value }], decisions2.snapshot)
    );
    expect(result).toMatchObject(
      ok ? { ok } : { ok, issue: { code: 'limit_exceeded', path: 'flags[3].variations[0].value' } }
    );
  });

  it('refuses a field that would become a prototype', () => {
    const json = JSON.stringify(decisions2.snapshot);
    const unsafe = json.replace('"engine":"exact"', '"__proto__":{"isAdmin":true}');
    expect(unsafe).not.toBe(json);
    expect(parseFlagSnapshot(unsafe)).toMatchObject({ ok: false, issue: { path: 'flags[3].variations[1].value' } });
  });

  it('does not repeat a field name of a JSON value in an issue', () => {
    const value = { 'internal-name': [Number.NaN] };
    const result = decodeFlagSnapshot(
      edited([{ path: ['flags', 3, 'variations', 0, 'value'], value }], decisions2.snapshot)
    );
    expect(result).toMatchObject({ ok: false, issue: { code: 'malformed' } });
    expect(JSON.stringify(result)).not.toContain('internal-name');
  });

  it('freezes a JSON value to its end', async () => {
    const snapshot = decode(decisions2.snapshot);
    const context = { units: { user: 'ann' } };
    const { value } = await evaluateFlag({ snapshot, key: 'search', fallback: {}, context, now: 0 });
    const { synonyms } = value as Json;
    expect([value, synonyms, synonyms[0]].map(Object.isFrozen)).toEqual([true, true, true]);
  });

  // Not in the shared fixtures: strict JSON parsers refuse the file itself.
  it('rejects a string with a lone surrogate, which has no UTF-8 form', () => {
    expect(decodeFlagSnapshot(edited([{ path: ['flags', 1, 'deny', 0], value: '\ud800' }]))).toMatchObject({
      ok: false,
      issue: { code: 'malformed', path: 'flags[1].deny[0]' },
    });
  });

  it('keeps every field of a valid snapshot', () => {
    expect(decode(decisions.snapshot)).toEqual(decisions.snapshot);
  });

  it('returns a frozen copy that later changes to the input do not reach', () => {
    const input = edited();
    const snapshot = decode(input);
    input.flags[1].deny.push('org-late');
    expect(snapshot).toEqual(decisions.snapshot);

    const assertFrozen = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return;
      expect(Object.isFrozen(value)).toBe(true);
      Object.values(value).forEach(assertFrozen);
    };
    assertFrozen(snapshot);
  });

  it.each([undefined, null, 1, 'x', [], () => undefined])('rejects %s', (value) => {
    expect(decodeFlagSnapshot(value)).toMatchObject({ ok: false, issue: { code: 'malformed', path: '' } });
  });

  it.each([new Date(0), new Map([['limit', 10]])])(
    'rejects %s inside a JSON value, which JSON would change',
    (value) => {
      const snapshot = structuredClone(decisions2.snapshot) as Json;
      snapshot.flags.find(({ type }: Json) => type === 'json').variations[0].value = { value };
      expect(decodeFlagSnapshot(snapshot)).toMatchObject({ ok: false, issue: { code: 'malformed' } });
    }
  );

  it('measures the compact JSON, so an object cannot get around the size limit', () => {
    // Each flag has 1000 IDs of 200 bytes, and room for 50 more in each, so there is enough above the limit.
    const count = Math.floor(FLAG_LIMITS.snapshotBytes / 215_000);
    const withDeny = (bytes: number) => {
      const flags: Json[] = Array.from({ length: count }, (_, n) => ({
        ...edited().flags[1],
        key: `k${n}`,
        id: `i${n}`,
        deny: Array.from({ length: 1000 }, () => 'é'.repeat(100)),
      }));
      const snapshot = { ...edited(), flags };
      let missing = bytes - Buffer.byteLength(JSON.stringify(snapshot));
      for (const flag of flags) {
        flag.deny = flag.deny.map((id: string) => {
          const more = Math.min(missing, 50);
          missing -= more;
          return id + 'x'.repeat(more);
        });
      }
      return snapshot;
    };
    const exact = withDeny(FLAG_LIMITS.snapshotBytes);
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(FLAG_LIMITS.snapshotBytes);
    expect(decodeFlagSnapshot(exact)).toMatchObject({ ok: true });
    const above = withDeny(FLAG_LIMITS.snapshotBytes + 1);
    for (const result of [decodeFlagSnapshot(above), parseFlagSnapshot(JSON.stringify(above))]) {
      expect(result).toMatchObject({ ok: false, issue: { code: 'limit_exceeded', path: '' } });
    }
  });

  // `JSON.stringify` writes each of them longer.
  it.each([
    ['1e-6', 1e-6, 96],
    ['9999999999999999', 1e16, 48],
  ])(
    'accepts the same snapshots as text and as an object, also when the text writes %s',
    (written, number, count) => {
      const numbers = Array.from({ length: 1000 }, () => number);
      const flags = Array.from({ length: count }, (_, flag) => ({
        ...edited().flags[1],
        key: `k${flag}`,
        id: `i${flag}`,
        rules: Array.from({ length: 20 }, (__, rule) => ({
          id: `r${rule}`,
          conditions: [{ op: 'in', attribute: 'n', values: numbers }],
          variation: 'on',
        })),
      }));
      const json = JSON.stringify({ ...edited(), flags }).replaceAll(JSON.stringify(number), written);
      expect(json.length).toBeLessThan(FLAG_LIMITS.snapshotBytes);
      for (const result of [parseFlagSnapshot(json), decodeFlagSnapshot(JSON.parse(json))]) {
        expect(result).toMatchObject({ ok: false, issue: { code: 'limit_exceeded', path: '' } });
      }
    },
    SLOW_MS
  );

  it('treats an inherited field as missing', () => {
    const inherit = (value: Json, key: string) => {
      const { [key]: inherited, ...rest } = value;
      return Object.assign(Object.create({ [key]: inherited }) as object, rest);
    };
    expect(decodeFlagSnapshot(inherit({ ...edited(), version: 2 }, 'version'))).toMatchObject({
      issue: { code: 'malformed', path: 'version' },
    });
    const state = edited();
    state.flags[1] = inherit(state.flags[1], 'state');
    expect(decodeFlagSnapshot(state)).toMatchObject({ issue: { path: 'flags[1].state' } });
  });

  it('reports a snapshot that is too long to serialize', () => {
    vi.spyOn(JSON, 'stringify').mockImplementationOnce(() => {
      throw new RangeError('Invalid string length');
    });
    expect(decodeFlagSnapshot(edited())).toMatchObject({ ok: false, issue: { code: 'limit_exceeded', path: '' } });
  });

  it('does not let a caller change the limits', () => {
    expect(Object.isFrozen(FLAG_LIMITS)).toBe(true);
  });

  const repeat = <T>(count: number, item: (index: number) => T): T[] =>
    Array.from({ length: count }, (_, n) => item(n));
  const condition = { op: 'equals', attribute: 'plan', value: 'pro' };
  it.each<[string, Edit['path'], number, (index: number) => unknown]>([
    ['flags', ['flags'], FLAG_LIMITS.flags, (n) => ({ key: `k${n}`, id: `i${n}`, state: 'archived' })],
    [
      'rules',
      ['flags', 1, 'rules'],
      FLAG_LIMITS.rules,
      (n) => ({ id: `r${n}`, conditions: [condition], variation: 'on' }),
    ],
    ['conditions', ['flags', 1, 'rules', 0, 'conditions'], FLAG_LIMITS.conditions, () => condition],
    ['units', ['flags', 1, 'deny'], FLAG_LIMITS.listItems, (n) => `org-${n}`],
  ])('accepts %s up to the limit and rejects one more', (_, path, limit, item) => {
    expect(decodeFlagSnapshot(edited([{ path, value: repeat(limit, item) }]))).toMatchObject({ ok: true });
    expect(decodeFlagSnapshot(edited([{ path, value: repeat(limit + 1, item) }]))).toMatchObject({
      ok: false,
      issue: { code: 'limit_exceeded' },
    });
  });
});

describe('the checks with pauses', () => {
  const many = (count: number) => {
    const snapshot = edited();
    snapshot.flags = Array.from({ length: count }, (_, n) => ({ ...snapshot.flags[1], key: `k${n}`, id: `i${n}` }));
    return snapshot;
  };

  it(
    'give the same answers as the ones without',
    async () => {
      const snapshots: unknown[] = [decisions.snapshot, decisions2.snapshot, many(500), null, { version: 9 }];
      for (const fixture of [invalid, invalid2] as Array<{ cases: Array<{ edits: Edit[] }> }>) {
        const original = fixture === invalid ? decisions.snapshot : decisions2.snapshot;
        snapshots.push(...fixture.cases.map(({ edits }) => edited(edits, original)));
      }
      for (const snapshot of snapshots) {
        const json = JSON.stringify(snapshot);
        expect(await decodeFlagSnapshotAsync(snapshot)).toEqual(decodeFlagSnapshot(snapshot));
        expect(await parseFlagSnapshotAsync(json)).toEqual(parseFlagSnapshot(json));
      }
      expect(await parseFlagSnapshotAsync('{"secret":')).toMatchObject({ issue: { code: 'invalid_json' } });
      expect(await parseFlagSnapshotAsync(' '.repeat(FLAG_LIMITS.snapshotBytes + 1))).toMatchObject({
        issue: { code: 'limit_exceeded' },
      });
    },
    SLOW_MS
  );

  /** A clock that only moves when somebody works on a flag or waits for a turn. */
  const clock = ({ perLook, perTurn }: { perLook: number; perTurn: number }) => {
    let time = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (time += perLook));
    return vi.spyOn(globalThis, 'setTimeout').mockImplementation((done) => {
      time += perTurn;
      queueMicrotask(done as () => void);
      return 0 as never;
    });
  };

  it('pause by the time that passed, however few flags there are', async () => {
    const quick = clock({ perLook: 0.01, perTurn: 1 });
    expect(await decodeFlagSnapshotAsync(many(500))).toMatchObject({ ok: true });
    expect(quick).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    const slow = clock({ perLook: 10, perTurn: 1 });
    expect(await decodeFlagSnapshotAsync(many(20))).toMatchObject({ ok: true });
    expect(slow.mock.calls.length).toBeGreaterThanOrEqual(20);
  });

  it('stop waiting for others when each turn takes long', async () => {
    const pauses = clock({ perLook: 10, perTurn: 300 });
    expect(await decodeFlagSnapshotAsync(many(1_000))).toMatchObject({ ok: true });
    expect(pauses).toHaveBeenCalledTimes(2);
  });

  it('end when nobody needs the answer any more', async () => {
    const controller = new AbortController();
    const reason = new Error('Too late');
    setTimeout(() => controller.abort(reason));
    const json = JSON.stringify(many(5_000));
    await expect(parseFlagSnapshotAsync(json, { signal: controller.signal })).rejects.toBe(reason);
    // Also when the check would be over before its first pause.
    await expect(decodeFlagSnapshotAsync(many(1), { signal: controller.signal })).rejects.toBe(reason);
  });

  it(
    'let a timer fire in between, and find the last of many flags',
    async () => {
      const snapshot = many(5_000);
      snapshot.flags[4_999].deny = ['org-last'];
      const json = JSON.stringify(snapshot);
      let turns = 0;
      const timer = setInterval(() => turns++);
      const result = await parseFlagSnapshotAsync(json);
      clearInterval(timer);
      expect(turns).toBeGreaterThan(1);
      if (!result.ok) throw new Error(result.issue.message);
      const decision = await evaluateFlag({
        snapshot: result.snapshot,
        key: 'k4999',
        fallback: false,
        context: { units: { organization: 'org-last' } },
        now: 0,
      });
      // Only that one denies it.
      expect(decision.reason).toBe('denied');
    },
    SLOW_MS
  );

  it('freeze the flags of the snapshot', async () => {
    const result = await decodeFlagSnapshotAsync(many(200));
    expect(result.ok && Object.isFrozen(result.snapshot.flags)).toBe(true);
  });
});

describe('parseFlagSnapshot', () => {
  it(
    'measures the parsed value as JSON.stringify writes it',
    () => {
      const snapshot = edited([], decisions2.snapshot);
      const size = () => Buffer.byteLength(JSON.stringify(snapshot));
      const units = (count: number) => Array.from({ length: count }, (_, n) => `${n}`.padStart(200, 'x'));
      const extra = Array.from({ length: 83 }, (_, n) => ({
        ...snapshot.flags[0],
        key: `k${n}`,
        id: `i${n}`,
        deny: units(1_000),
      }));
      snapshot.flags.push(...extra);
      const last = extra[82];
      last.deny = [];
      // Each ID adds its quotes and a comma, but for the first one.
      let left = FLAG_LIMITS.snapshotBytes - size() + 1;
      for (const unit of units(1_000)) {
        if (left < 259) break;
        last.deny.push(unit);
        left -= 203;
      }
      last.deny.push('é'.padEnd(left - 4, 'y'));
      expect(size()).toBe(FLAG_LIMITS.snapshotBytes);
      expect(decodeFlagSnapshot(snapshot)).not.toHaveProperty('issue');
      last.deny[last.deny.length - 1] += 'y';
      expect(decodeFlagSnapshot(snapshot)).toMatchObject({ ok: false, issue: { code: 'limit_exceeded', path: '' } });
    },
    SLOW_MS
  );

  it('reads JSON text', () => {
    expect(parseFlagSnapshot(JSON.stringify(decisions.snapshot))).toEqual({ ok: true, snapshot: decisions.snapshot });
  });

  it('reports invalid JSON without repeating it', () => {
    const result = parseFlagSnapshot('{"secret":');
    expect(result).toMatchObject({ ok: false, issue: { code: 'invalid_json' } });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('measures the size in bytes', () => {
    const json = JSON.stringify(decisions.snapshot);
    const padding = FLAG_LIMITS.snapshotBytes - Buffer.byteLength(json);
    expect(parseFlagSnapshot(json + ' '.repeat(padding))).toMatchObject({ ok: true });
    expect(parseFlagSnapshot(json + ' '.repeat(padding + 1))).toMatchObject({ issue: { code: 'limit_exceeded' } });
    expect(parseFlagSnapshot('é'.repeat(FLAG_LIMITS.snapshotBytes / 2 + 1))).toMatchObject({
      issue: { code: 'limit_exceeded' },
    });
  });
});
