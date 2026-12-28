#!/usr/bin/env python3
"""Writes packages/sdk/fixtures/flags/v1/buckets.json, the golden bucket vectors of flags wire v1.

This is deliberately a second implementation of the bucketing in packages/sdk/src/flags/bucket.ts,
so that the vectors do not come from the code they test. Pass --check to compare without writing.
"""

import hashlib
import json
import pathlib
import struct
import sys

TARGET = pathlib.Path(__file__).resolve().parent.parent / "packages/sdk/fixtures/flags/v1/buckets.json"
FIELDS = ("scope", "flagId", "allocationId", "unitKind", "unitId", "purpose")


def vector(name, *values):
    message = b"".join(struct.pack(">I", len(v.encode())) + v.encode() for v in values)
    digest = hashlib.sha256(message).digest()
    bucket = struct.unpack(">I", digest[:4])[0] * 10000 // 2**32
    fields = dict(zip(FIELDS, values, strict=True))
    return {"name": name, **fields, "messageHex": message.hex(), "sha256": digest.hex(), "bucket": bucket}


def unit_in_bucket(bucket):
    """The first unit org-<n> that the decision fixtures' rollout puts in this bucket."""
    n = 0
    while True:
        found = vector(
            f"enrollment bucket {bucket}", "scope-test", "flag-rollout", "alloc-1", "organization", f"org-{n}", "enrollment"
        )
        if found["bucket"] == bucket:
            return found
        n += 1


VECTORS = [
    vector("ascii", "scope-test", "flag-rollout", "alloc-1", "organization", "org-1", "enrollment"),
    vector("same unit, variant purpose", "scope-test", "flag-rollout", "alloc-1", "organization", "org-1", "variant"),
    vector("same unit, other allocation", "scope-test", "flag-rollout", "alloc-2", "organization", "org-1", "enrollment"),
    vector("same unit, other scope", "scope-other", "flag-rollout", "alloc-1", "organization", "org-1", "enrollment"),
    vector("same id, user kind", "scope-test", "flag-rollout", "alloc-1", "user", "org-1", "enrollment"),
    vector("ambiguous concatenation, left", "ab", "c", "d", "user", "ef", "enrollment"),
    vector("ambiguous concatenation, right", "a", "bc", "d", "user", "ef", "enrollment"),
    vector("ambiguous unit and allocation, left", "s", "f", "a1", "user", "2", "enrollment"),
    vector("ambiguous unit and allocation, right", "s", "f", "a", "user", "12", "enrollment"),
    vector("composed accent", "scope-test", "flag-rollout", "alloc-1", "user", "caf\u00e9", "enrollment"),
    vector("decomposed accent", "scope-test", "flag-rollout", "alloc-1", "user", "cafe\u0301", "enrollment"),
    vector("cjk", "scope-test", "flag-rollout", "alloc-1", "user", "\u7528\u6237", "enrollment"),
    vector("astral plane", "scope-test", "flag-rollout", "alloc-1", "user", "\U0001f468\u200d\U0001f469\u200d\U0001f467", "enrollment"),
    vector("nul and newline", "scope-test", "flag-rollout", "alloc-1", "user", "a\u0000b\n", "enrollment"),
    vector("256 byte unit", "scope-test", "flag-rollout", "alloc-1", "user", "x" * 256, "enrollment"),
    *(unit_in_bucket(b) for b in (0, 1, 999, 1000, 1999, 2000, 9998, 9999)),
]

output = json.dumps({"version": 1, "vectors": VECTORS}, indent=2, ensure_ascii=True) + "\n"
if "--check" in sys.argv[1:]:
    if TARGET.read_text() != output:
        sys.exit(f"{TARGET} is out of date. Run python3 scripts/generate-flag-bucket-fixtures.py")
else:
    TARGET.write_text(output)
