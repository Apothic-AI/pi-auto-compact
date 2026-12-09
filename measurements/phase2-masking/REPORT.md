# Phase 2 measurement: batched masking on the Phase 0 population

- transcripts: 5 (shadow/runs/20261209T010259Z/report.json)
- prices: subrouterctl model pricing -o json, row deepseek-v4.1-flash-1017, fetched 2026-12-08T23:49:24+00:00
- provider calls: **0** · writes: **0** · applied: **nothing**

## Arm 1 — mask alongside the summary (NO cache assumption)

| summary input | 637,384 → 594,172 tokens (saved 43,212, 6.78%) |
| summary cost | $0.010440 → $0.009936 |
| **saving** | **$0.000503** (4.82%) |

Basis: the baseline MEASURED `cacheRead: 0` on the summarisation call, so every removed
input token is a full-price saving. No cache ratio is assumed anywhere in this arm.

**This saving is a FLOOR.** Saved tokens use Pi's chars/4 estimator; the baseline measured
637,384 real input tokens against 506,402 chars/4 for the same serialised region (ratio 1.259),
but that excess mixes fixed prompt overhead (not removable) with tokeniser density (which would
scale the saving). This instrument cannot separate them, so the truth is between 1.00x and 1.26x
of the figure below, and the lower end is what is quoted.

## Arm 2 — mask only, no summary

| basis | discount | prefix bust | saving/turn | break-even |
|---|---|---|---|---|
| measured (billing) | 8.8% | $0.001132 | $0.000998 | 1.14 turns |
| sheet (cache_ratio) | 98.0% | $0.012611 | $0.000022 | 576.44 turns |

Reclaimed by masking: **93,919 tokens** across 117 edits.

## Per transcript

| transcript | tokens before | edits | reclaimed | summary chars saved | bust tokens |
|---|---|---|---|---|---|
| 2026-12-08T18-44-03-518Z_01a256f8-4f3d-7161-8b81-e4cdf22716cf.jsonl | 195,814 | 13 | 7,996 | 20,047 | 157,299 |
| 2026-11-08T11-33-20-123Z_01a1baef-307b-71d8-9d0f-1ee4b1c27de2.jsonl | 307,641 | 5 | 5,980 | 5,128 | 199,502 |
| 2026-11-30T20-30-54-384Z_01a22e27-41b0-74af-b721-8c499693d054.jsonl | 321,630 | 52 | 40,634 | 65,270 | 250,137 |
| 2026-11-12T18-13-18-127Z_01a1d0f6-ceaf-7440-8e70-20d1c49b336b.jsonl | 272,139 | 23 | 20,261 | 39,869 | 234,566 |
| 2026-11-02T03-25-26-775Z_01a19a4a-5b77-715a-b2f9-63e8b65b10d7.jsonl | 359,926 | 24 | 19,048 | 42,531 | 263,372 |

## What this does NOT measure

- Realised cache hit on the turns AFTER a mask-only batch: that needs a live lane.
- Summary quality under masked input: a smaller summary is cheaper, not necessarily better.
- Any model other than the one the baseline ran.
