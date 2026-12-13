---
name: verify-turn-cost
description: "Check that each assistant message carries the model calls since the previous message, and that the footer prices cache tokens the input count does not contain. Use when editing settleCalls, splitModelCall, applyCatalogCost, catalogDollarsEmitted, usageModel, or chargedCentsApplied."
---

# Turn cost

Pi sums `usage.cost.total` across assistant messages for the footer. Each message carries the calls since the previous one. Cache tokens that do not fit inside the input count stay on that message and are priced at the cache rates. A provider bill replaces catalog dollars already on screen. A reported charge of zero does too. A missing cost leaves the catalog estimate. Charged cents only move up.

A hand model of this arithmetic stays green when `splitModelCall` or `settleCalls` changes. This check calls `streamGrokBuild`, so those edits turn it red. The cache-above-input case lives here.

## Run

From the repo root:

```sh
.agents/skills/verify-turn-cost/check.sh
```

The command runs `turn-cost.test.ts` through this repo's Vitest. A pass means the first tool step is priced, a tool round splits its calls across the two messages, a later bill replaces the catalog estimate, a charge of zero replaces the catalog estimate, a lower bill does not lower charged cents, and a call whose cache is above the input count is priced at the cache rates.

## What a failure means

Sync commit: `451bdc6c48985ca3239916e0d0be26aaf2bc2f40`. The check was last edited in `4247eea`. No later commit changes this accounting.

The failure names the footer or the message field. Replay that turn through `streamGrokBuild`. Each call is one `model-call-completed` update.

- The first tool step is $0. `dispose` cleared `usageModel`, and the create path did not set it back before the tool step. `flushParks` must call `settleCalls` with `usageModel`.
- The session footer is above the provider bill. Catalog dollars from earlier messages were left on screen and the bill was added in full. Subtract those dollars when the bill is applied, and do not reset `catalogDollarsEmitted` at the start of a send.
- A charge of zero still shows the catalog price. `chargedCents` of zero never passed `charged > chargedCentsApplied`, because that mark starts at zero. Apply a present zero while nothing has been charged yet. A missing cost is not a zero charge.
- A lower bill makes the next rise too large. `chargedCentsApplied` moved down. It only increases.
- Cache above the input count is missing from the cost. `splitModelCall` dropped those tokens. Keep them, and do not subtract them from input.
