---
name: verify-turn-cost
description: "Check that each assistant message carries the model calls since the previous message, and that the footer prices cache tokens the input count does not contain. Use when editing settleCalls, splitModelCall, applyCatalogCost, catalogDollarsEmitted, catalogDollarsUnbilled, usageModel, or rawCentsApplied."
---

# Turn cost

Pi sums `usage.cost.total` across assistant messages for the footer. Each message carries the calls since the previous one. Cache tokens that do not fit inside the input count stay on that message and are priced at the cache rates. A provider bill replaces catalog dollars already on screen. The bill is the increase in the server's raw cost cents, the Included plus On-demand total the usage page reports, so plan-included usage keeps its dollars. A reported raw cost of zero replaces the catalog estimate too. An agent replacement carries the catalog dollars it strands, and a later raw cost of zero cancels them; a positive reading does not. A missing cost leaves the catalog estimate. Raw cents only move up.

A hand model of this arithmetic stays green when `splitModelCall` or `settleCalls` changes. This check calls `streamGrokBuild`, so those edits turn it red. The cache-above-input case lives here.

## Run

From the repo root:

```sh
.agents/skills/verify-turn-cost/check.sh
```

The command runs `turn-cost.test.ts` through this repo's Vitest. A pass means the first tool step is priced, a tool round splits its calls across the two messages, a later bill replaces the catalog estimate, a raw cost of zero replaces the catalog estimate, a raw cost of zero after an agent replacement cancels the catalog the replacement stranded, a lower bill does not lower raw cents, and a call whose cache is above the input count is priced at the cache rates.

## What a failure means

Sync commit: `451bdc6c48985ca3239916e0d0be26aaf2bc2f40`. The check was last edited in `4247eea`. Later changes moved the bill to the server's raw cost cents, the plan burn, and made an agent replacement carry the catalog it strands until a raw cost of zero cancels it. This check covers both, so a failure here names which side broke.

The failure names the footer or the message field. Replay that turn through `streamGrokBuild`. Each call is one `model-call-completed` update.

- The first tool step is $0. `dispose` cleared `usageModel`, and the create path did not set it back before the tool step. `flushParks` must call `settleCalls` with `usageModel`.
- The session footer is above the provider bill. Catalog dollars from earlier messages were left on screen and the bill was added in full. Subtract those dollars when the bill is applied, and do not reset `catalogDollarsEmitted` at the start of a send.
- A raw cost of zero still shows the catalog price. `rawCostCents` of zero never passed `rawCents > rawCentsApplied`, because that mark starts at zero. Apply a present zero while nothing has been billed yet. A missing cost is not a zero cost.
- A raw cost of zero after an agent replacement still shows the stranded catalog. Read `dispose` and the bill block in `startDrive`. The replacement must carry `catalogDollarsEmitted` into `catalogDollarsUnbilled` before zeroing it, and only a raw cost of zero subtracts that remainder. A positive bill on the new agent must not.
- A lower bill makes the next rise too large. `rawCentsApplied` moved down. It only increases.
- Cache above the input count is missing from the cost. `splitModelCall` dropped those tokens. Keep them, and do not subtract them from input.
