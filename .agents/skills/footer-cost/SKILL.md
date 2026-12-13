---
name: footer-cost
description: "Check the footer for calls whose input is 0 or 5, output is 0 or 2, and cache is 0 or 5, and only when that cache fits in the input. Use when editing settleCalls, splitModelCall, or applyCatalogCost."
---

# Footer cost

Pi sums `usage.cost.total` across assistant messages. This check prices every call in a fixed bound through `streamGrokBuild`. Input is 0 or 5. Output is 0 or 2. Cache read is 0 or 5. Cache write is 0 or 5. A call is included only when its cache fits in the input, so those tokens are subtracted from input and are not priced twice.

The shapes are one reply, a tool split, and a second turn. Cache tokens that do not fit in the input are `verify-turn-cost`, not this bound.

## Run

From the repo root:

```sh
.agents/skills/footer-cost/check.sh
```

The command runs `footer.test.ts` through this repo's Vitest. A pass means each shape's footer equals the catalog product of these rates, per million tokens: input 3, output 15, cache read 0.3, cache write 3.75.

## What a failure means

Sync commit: `451bdc6c48985ca3239916e0d0be26aaf2bc2f40`. The check was last edited in `4247eea`. Later changes moved the reconciled bill to the server's raw cost cents and made an agent replacement carry the catalog it strands; these shapes stay on one agent with no bill, so this bound is unchanged.

The failure names the shape and the call. The expected dollars are the rate product above, not a call to `splitModelCall`.

- One reply disagrees. Read `splitModelCall` and `applyCatalogCost`. Input should drop by the cache only because the cache fits.
- The tool step is $0 or holds both calls. Read `settleCalls` in `flushParks`. The tool message gets the first call. The reply gets the second.
- The second turn disagrees. The first turn's calls were left in `modelCalls` and priced again, or the second send was not priced.
