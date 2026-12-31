# Flags wire format v1

This is the contract between a publisher of flags and every evaluator. `src/flags` implements it in TypeScript. An implementation in another language has to pass the fixtures in this directory. A released version never changes: a new field, operator or limit needs a new version. The size of a snapshot is the one limit that grew without one, as explained under its limits.

## Snapshot

A snapshot is JSON with all flags of one scope at one revision. These are its fields, in TypeScript notation:

```ts
interface Snapshot {
  version: 1;
  scope: string;
  epoch: number;
  revision: number;
  segments: Segment[];
  flags: Array<Flag | ArchivedFlag>;
}
interface Segment {
  id: string;
  version: number;
  unit: 'organization' | 'user';
  conditions: SegmentCondition[];
}
interface Flag {
  key: string;
  id: string;
  state: 'on' | 'off';
  type: 'boolean' | 'string';
  unit: 'organization' | 'user';
  variations: Array<{ id: string; value: boolean | string }>; // all of the flag's type
  offVariation: string; // this and every other "variation" is the ID of a variation
  defaultVariation: string;
  deny: string[]; // unit IDs
  allow: Array<{ id: string; units: string[]; variation: string }>;
  testGrants: Array<{ id: string; unitId: string; variation: string; expiresAt: number }>;
  rules: Array<{ id: string; conditions: Condition[]; variation: string }>;
  rollout: null | {
    id: string;
    allocationId: string;
    conditions: Condition[];
    basisPoints: number;
    split: Array<{ variation: string; weight: number }>;
  };
}
interface ArchivedFlag {
  key: string;
  id: string;
  state: 'archived';
}
type SegmentCondition =
  | { op: 'unit_in'; values: string[] }
  | { op: 'equals'; attribute: string; value: string | number | boolean }
  | { op: 'in'; attribute: string; values: Array<string | number | boolean> }
  | { op: 'lt' | 'lte' | 'gt' | 'gte'; attribute: string; value: number };
type Condition = SegmentCondition | { op: 'segment'; id: string; version: number };
```

Decoding is strict. Every field is required, `rollout` can be `null`, and one unknown field, operator, state, reference or version rejects the whole snapshot. Nothing is coerced or defaulted. Also:

- `epoch`, `revision` and segment versions are integers from 1 to 2^53 - 1.
- `expiresAt` is Unix time in milliseconds, as an integer from 0 to 2^53 - 1.
- Every other number is finite.
- `scope`, IDs, keys, unit IDs and attribute names are non-empty and have at most 256 UTF-8 bytes. String values have at most 1024. Strings with a lone surrogate are invalid.
- Flag keys and flag IDs are unique. So is a segment's pair of ID and version. Variation IDs, and the IDs in each of `allow`, `testGrants` and `rules`, are unique within the flag.
- Segments and rules have at least one condition. The conditions of a rollout can be empty.
- A segment cannot refer to a segment. A flag can only use segments of its own unit.
- A flag has at least one variation, and every variation it refers to exists.
- `basisPoints` is an integer from 0 to 10000.
- `split` has at least one entry. Each `weight` is an integer from 0 to 10000, and the weights add up to 10000.

A snapshot is newer than another one of the same scope when its `epoch` is higher, or when the epochs are equal and its `revision` is higher. A new epoch can start at a lower revision.

An archived flag keeps no rules. A publisher can also leave it out, which only changes the reason from `archived_flag` to `unknown_flag`. Whoever stores the flags makes sure that a key is not used again.

A publisher must not write an object key twice, and must write integers without a fraction or exponent. Parsers disagree about both, so a reader may accept or reject such a snapshot.

| Limit                                                            | Maximum          |
| ---------------------------------------------------------------- | ---------------- |
| Serialized snapshot                                              | 16,777,216 bytes |
| `flags`                                                          | 10,000           |
| `segments`                                                       | 500              |
| `allow`, `testGrants` and `rules` of a flag                      | 100 each         |
| `variations` of a flag, and entries of `split`                   | 20 each          |
| Conditions of a rule, segment or rollout                         | 20               |
| `deny`, `units` of an `allow` entry, and `values` of a condition | 1,000 each       |

The size limit applies twice: to the received text, and to the snapshot as ECMAScript's `JSON.stringify` writes it, both in UTF-8 bytes. That form has no whitespace between tokens, writes numbers like `0.000001` and `1e-7`, and only escapes `"`, `\` and control characters below U+0020. The order of the fields does not change its size. A reader that only gets the parsed value checks the second one. A publisher keeps both. A reader can reject text above the limit before it parses it, so the size goes before the version.

Releases of `@gigadrive/sdk` before 0.27 reject more than 1,048,576 bytes or 500 `flags`. No published snapshot was that large before 0.27, so the version stayed the same.

A rejected snapshot has one of these codes:

| Code                  | Meaning                                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `invalid_json`        | The text is not JSON                                                                                                    |
| `unsupported_version` | `version` is an integer other than 1. This is checked before all other fields, so a later version can have other fields |
| `limit_exceeded`      | The snapshot, a list or a string is above its maximum                                                                   |
| `malformed`           | Anything else, such as a missing or unknown field, a wrong type or a reference                                          |

`path` says where the problem is, such as `flags[0].rules[2].variation`. It is empty for the snapshot itself. An unknown field is reported at the object that has it, a missing one at its own path. A repeated value is reported at its later `key` or `id`, and a repeated pair of segment ID and version at `id`. A segment that does not exist or has another unit is reported at the condition that refers to it. When a snapshot has several problems, any of them can be reported.

The digest and the revisions of single flags are not part of a snapshot. They belong to the response or record that carries it.

## Evaluation

The first step that applies decides:

| Step | Condition                                                             | Variation          | Reason         |
| ---- | --------------------------------------------------------------------- | ------------------ | -------------- |
| 1    | No such key, archived flag, or a type other than the fallback's       | caller's fallback  | see below      |
| 2    | `state` is `off`                                                      | `offVariation`     | `off`          |
| 3    | The context has no valid ID of the flag's unit                        | `defaultVariation` | `missing_unit` |
| 4    | The unit is in `deny`                                                 | `offVariation`     | `denied`       |
| 5    | The unit is in an `allow` entry; the first one wins                   | the entry's        | `allowed`      |
| 6    | A test grant names the unit and `now < expiresAt`; the first one wins | the grant's        | `test_grant`   |
| 7    | All conditions of a rule match; the first one wins                    | the rule's         | `rule`         |
| 8    | All conditions of `rollout` match and the unit is enrolled            | from `split`       | `rollout`      |
| 9    | Otherwise                                                             | `defaultVariation` | `default`      |

Step 1 reports `unknown_flag`, `archived_flag` or `type_mismatch`. A runtime without SHA-256 returns the fallback with `hash_unavailable` when step 8 needs a bucket.

`now` is the current Unix time in milliseconds. All test grants count as expired when it is negative or not a finite number.

A decision has these fields:

| Field           | Value                                                                                              |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `value`         | Value of the variation, or the caller's fallback                                                   |
| `reason`        | One of the reasons above                                                                           |
| `variation`     | ID of the variation, or `null` with the caller's fallback                                          |
| `rule`          | `id` of the entry that decided for `allowed`, `test_grant`, `rule` and `rollout`, otherwise `null` |
| `bucket`        | `enrollment` bucket when step 8 is reached and all conditions of `rollout` match, otherwise `null` |
| `variantBucket` | `variant` bucket when the unit is enrolled, otherwise `null`                                       |
| `revision`      | `revision` of the snapshot                                                                         |

Both buckets are computed whenever the table asks for them, also when the result is already certain: `bucket` with a `basisPoints` of 0 or 10000, and `variantBucket` with a single entry in `split`. A unit that is not enrolled gets the reason `default` with its `bucket`. With `hash_unavailable` both are `null`, even when only the second hash failed.

A rule, segment or rollout matches when all of its conditions do.

The context has two optional objects: `units`, with one ID per unit kind, and `attributes`. A context or one of these fields that is not an object, such as a list or a string, counts as empty. In languages with inheritance, only an object's own fields count.

Conditions compare one attribute, the unit ID (`unit_in`) or a segment. Strings are equal when their code points are, without trimming, case folding or Unicode normalization. Numbers are IEEE 754 doubles. `lt`, `lte`, `gt` and `gte` only match finite numbers. A missing attribute, `null`, a list, an object or a value of another type never matches.

## Buckets

A bucket is a number from 0 to 9999, computed from six fields in this order:

1. `scope` of the snapshot
2. `id` of the flag
3. `allocationId` of the rollout
4. unit kind, `organization` or `user`
5. unit ID
6. purpose, `enrollment` or `variant`

Each field is written as the length of its UTF-8 form in bytes, as an unsigned 32-bit big-endian integer, followed by those bytes. There is no separator, header or padding. With `n` as the first 4 bytes of the message's SHA-256 digest, read as an unsigned big-endian integer:

```
bucket = floor(n * 10000 / 2^32)
```

A unit is enrolled when its `enrollment` bucket is below `basisPoints`. An enrolled unit gets the first entry of `split` whose cumulative weight is above its `variant` bucket. Revision and time are not part of the message, so raising `basisPoints` keeps everybody who was enrolled, as long as the conditions, `allocationId` and `split` stay the same and no earlier step applies.

## Fixtures

- `buckets.json` has the encoded message, digest and bucket for each set of fields. `scripts/generate-flag-bucket-fixtures.py` generates it independently of the TypeScript code.
- `decisions.json` has one snapshot and the expected decision for each case.
- `invalid-snapshots.json` has changes that make the snapshot of `decisions.json` invalid, with the expected `code` and `path`. An implementation has to reject all of them. One change can cause several problems, such as a repeated variation ID that also leaves a reference without its variation. Only then can `code` and `path` be those of another one.

A case can have `edits`. Apply them in order to a copy of the snapshot: set the value at `path`, or delete it when `remove` is `true`.
