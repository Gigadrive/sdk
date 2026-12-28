# Flags wire format v1

This is the contract between a publisher of flags and every evaluator. `src/flags` implements it in TypeScript. An implementation in another language has to pass the fixtures in this directory. A released version never changes: a new field, operator or limit needs a new version.

## Snapshot

A snapshot is JSON with all flags of one scope at one revision. The TypeScript types in [`wire.ts`](https://github.com/Gigadrive/sdk/blob/main/packages/sdk/src/flags/wire.ts) list the fields.

Decoding is strict. Every field is required, `rollout` can be `null`, and one unknown field, operator, state, reference or version rejects the whole snapshot. Nothing is coerced or defaulted. Also:

- `epoch`, `revision` and segment versions are integers from 1 to 2^53 - 1. `expiresAt` is Unix time in milliseconds, from 0.
- IDs, keys, unit IDs and attribute names are non-empty and have at most 256 UTF-8 bytes. String values have at most 1024. Strings with a lone surrogate are invalid.
- Flag keys and flag IDs are unique. So is a segment's pair of ID and version. Variation IDs, and the IDs in each of `allow`, `testGrants` and `rules`, are unique within the flag.
- Segments and rules have at least one condition. The conditions of a rollout can be empty.
- A segment cannot refer to a segment. A flag can only use segments of its own unit.
- A flag has at least one variation, and every variation it refers to exists.
- `basisPoints` is an integer from 0 to 10000.
- `split` has at least one entry. Each `weight` is an integer from 0 to 10000, and the weights add up to 10000.

A publisher must not write an object key twice, and must write integers without a fraction or exponent. Parsers disagree about both, so a reader may accept or reject such a snapshot.

| Limit                                                            | Maximum         |
| ---------------------------------------------------------------- | --------------- |
| Serialized snapshot                                              | 1,048,576 bytes |
| `flags`, and `segments`                                          | 500 each        |
| `allow`, `testGrants` and `rules` of a flag                      | 100 each        |
| `variations` of a flag, and entries of `split`                   | 20 each         |
| Conditions of a rule, segment or rollout                         | 20              |
| `deny`, `units` of an `allow` entry, and `values` of a condition | 1,000 each      |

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

Step 1 reports `unknown_flag`, `archived_flag` or `type_mismatch`. A runtime without SHA-256 reports `hash_unavailable` and the fallback when it reaches step 8.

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

A unit is enrolled when its `enrollment` bucket is below `basisPoints`. An enrolled unit gets the first entry of `split` whose cumulative weight is above its `variant` bucket. Revision and time are not part of the message, so raising `basisPoints` keeps everybody who was enrolled, as long as the conditions, `allocationId` and `split` stay the same.

## Fixtures

- `buckets.json` has the encoded message, digest and bucket for each set of fields. `scripts/generate-flag-bucket-fixtures.py` generates it independently of the TypeScript code.
- `decisions.json` has one snapshot and the expected decision for each case.
- `invalid-snapshots.json` has changes that make the snapshot of `decisions.json` invalid, with the expected error code and path.

A case can have `edits`. Apply them in order to a copy of the snapshot: set the value at `path`, or delete it when `remove` is `true`.
