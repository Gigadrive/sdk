---
'@gigadrive/network-config': patch
---

The Next.js cache handlers no longer serve an entry when its tag lookup fails. A tag-state or tag-expiration request that answers with an error status, a body that is not JSON, or no answer at all now reads as "invalidated", so the entry is a cache miss and the page or `use cache` function renders again. Before, such a failure read as "never revalidated", and an entry invalidated by `revalidateTag` stayed in use for as long as the lookup kept failing. A successful answer without times still reads as never revalidated.
