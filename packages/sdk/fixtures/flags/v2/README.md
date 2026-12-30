# Flags wire format v2

Version 2 adds flags with numbers and JSON objects to [version 1](../v1/README.md). Everything that is not on this page is the same, including buckets. A released version never changes.

A publisher writes version 1 for a scope that needs nothing from version 2, so that every reader understands it. A reader of version 2 also reads version 1.

## Snapshot

`version` is 2. A flag that is not archived can have two more types:

```ts
type: 'boolean' | 'string' | 'number' | 'json';
variations: Array<{ id: string; value: boolean | string | number | JsonObject }>; // all of the flag's type

type Json = string | number | boolean | null | Json[] | JsonObject;
type JsonObject = { [field: string]: Json };
```

- A number is finite: an IEEE 754 double, as everywhere in a snapshot.
- The value of a JSON flag is an object, never a list, a string, a number or `null`. It can be empty.
- A field name is not empty, and it is not `__proto__`, `constructor` or `prototype`, at any depth.
- Strings and field names with a lone surrogate are invalid.

| Limit of a JSON value                                           | Maximum      |
| --------------------------------------------------------------- | ------------ |
| The whole value, as `JSON.stringify` writes it, in UTF-8        | 16,384 bytes |
| Objects and lists inside each other, including the value itself | 8            |
| Fields of one object, and entries of one list                   | 500          |
| A field name                                                    | 256 bytes    |

A string inside a JSON value has no limit of its own. The 1,024 bytes of version 1 are for the value of a string flag, and for the values of attributes and conditions.

A problem anywhere in a JSON value is reported at the `value` of the variation, because the names of its fields belong to the publisher. Exceeding a limit has the code `limit_exceeded`, everything else `malformed`. `unsupported_version` now means an integer other than 1 and 2.

## Evaluation

The type of the fallback says which type the flag has to have. An object stands for `json`. No flag has the type of a list or `null`. If the types differ, the reason is `type_mismatch`, as in version 1.

One step comes last, after the variation was chosen. For a JSON flag, the value has to fit the caller's fallback. Otherwise the decision is the fallback with the reason `type_mismatch`, and `variation`, `rule`, `bucket` and `variantBucket` are `null`. So code never gets a value that lacks what it reads:

| In the fallback             | Fits                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------- |
| An object                   | An object that has every field of it, each with a value that fits. It can have more |
| A list with entries         | A list in which each entry fits at least one entry of the fallback. It can be empty |
| An empty list               | Any list                                                                            |
| `null`                      | Anything, also `null`                                                               |
| A boolean, string or number | A value of the same type                                                            |

## Readers of version 1

`GET /flags/snapshot?version=1` still answers with version 1. It leaves out number and JSON flags, so such a reader falls back for each of them with `unknown_flag` and decides all others as before. `epoch` and `revision` are the same in both versions, and `digest` is not.

`version` in the request is the newest version that the reader understands. The answer can have an older one, and says so in its own `version`. A reader that gets `400 unsupported_version` asks again for the version before.

A reader takes what the API answered last. After version 1 of the revision that it holds in version 2, its number and JSON flags fall back until the API answers with version 2 again. So all processes agree while an API without version 2 is live, whenever they started.

## Fixtures

- `decisions.json` and `invalid-snapshots.json` work like those of version 1, for a snapshot of version 2.
- `buckets.json` of version 1 also applies here.
- In `invalid-snapshots.json` of version 1, the cases that set `version` to 2 are only for readers of version 1 alone.
