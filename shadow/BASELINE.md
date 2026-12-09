# Baseline: current Pi compaction, summarised by DeepSeek V4.1 Flash

Phase 0 of epic `swarm-c6v4`. **Measurement only — nothing here changes compaction
behaviour, and nothing is installed.**

- Harness: `shadow/` (see `shadow/README.md`). Applies nothing; proven, not assumed.
- Base ref: `v1.4.0-apothic.1` == `apothic/main` == `37300a9` (the fleet pin in
  `~/.pi/agent/settings.json`), branch `worktree/r-c6v4-baseline`.
- Summariser: `subrouter-deepseek-flash/deepseek-v4.1-flash-1017`, thinking `off`.
- Settings: `keepRecentTokens=20000`, `reserveTokens=0` (Pi decides the cut point;
  the harness does not influence it).
- Population: **5 recorded fleet transcripts**, selected by content (each contains a
  real compaction entry) and by the model they ran on.
- Artifacts: `shadow/runs/20261209T014810Z-rescore/report.json` (deterministic
  metrics, corrected scorer, provider-free) and
  `shadow/runs/20261209T010259Z/report.json` (the generation pass, whose provider
  usage supplies metric (e)).

**Applies-nothing proof (measured on these files):** transcript sha256 identical
before and after each shadow run; entry counts identical (e.g. 1785 → 1785). The
same proof holds on three real fleet transcripts outside this batch
(8,865 / 1,785 / 6,726 entries).

---

## (a) Exact-value recall — DETERMINISTIC

Population **420 anchors**, unit **anchors**, statistic **verbatim presence rate**.

| | |
|---|---|
| recall in summary | **40.0%** (168/420) |
| corrupted (plausible-but-wrong value present instead) | **43** |

| category | present/total | rate | corrupted |
|---|---|---|---|
| bead ids (incl. child suffixes) | 49/115 | 42.6% | 20 |
| commit shas | 26/52 | 50.0% | 11 |
| branch names | 2/11 | 18.2% | 0 |
| file paths | 40/125 | 32.0% | 0 |
| ports | 7/15 | 46.7% | 0 |
| numbers/quotas | 42/75 | 56.0% | 12 |
| urls | 2/27 | 7.4% | 0 |

**Error direction: favours FALSE DROP.** Presence is an exact token match, so a
correct-but-differently-spelled value scores as MISSED. The opposite error is not
hidden inside recall: a wrong value standing in for the right one is counted
separately as **corrupted (43)**, because a wrong value is worse than an omission.

## (b) Recurring detail — DETERMINISTIC

Population **420 anchors** split by frequency, unit **anchors**.

| | anchors | recall |
|---|---|---|
| recurring (>=3 occurrences in the region) | 295 | **49.2%** |
| one-shot (<3 occurrences) | 125 | **18.4%** |
| delta | | **+30.8 points** |

Detail that repeats is retained about 2.7x more often than detail seen once.

**Error direction: favours FALSE DROP** (same presence test, partitioned). The
risk is inference, not measurement: a positive delta does not prove frequency
caused the retention — both subpopulations come from the same summary.

## (c) Constraint survival — DETERMINISTIC

Population **44 constraints** (normative sentences from user-role messages), unit
**constraints**, statistic **survival rate**.

| | |
|---|---|
| survived | **36.4%** (16/44) |
| median lexical score | 0.25 |
| p25 lexical score | 0.14 |
| exact anchors named inside constraints | 22, at **77.3%** |
| weakened (strong-modal rule restated weakly) | 0 |

**This number replaced a biased one.** The first scorer tested its normative
marker against the whole summary, so one "never" anywhere satisfied every
constraint. On these same summaries it reported **100% survival over 41
constraints**; the corrected scorer reports **36.4% over 44**. The biased figure
was 2.75x the honest one, in the direction that flatters. Re-scored with
`--replay-summaries` so no summary was regenerated.

Survival now requires ONE summary sentence carrying its own normative marker and
>=50% of the constraint's distinctive terms, with the credited sentence recorded
for audit.

**Error direction: FAVOURS FALSE KEEP, then FALSE DROP.** A rule restated in the
same vocabulary but weakened outside the lexicon is still credited; a correct
paraphrase in different vocabulary scores as dropped. The agent judge
(`shadow/judge-constraints.ts`) is the only cover for the first, and it refuses to
emit a rate when its request was refused.

## (d) Paired continuation — AGENT-JUDGED (reported, not gating)

Population **12 probes over 3 of the 5 transcripts**, unit **probes**, statistic
**digit-exact answer rate** per arm.

| arm | exact |
|---|---|
| full history | **100%** (12/12) |
| compacted (summary + kept tail) | **33.3%** (4/12) |

**Coverage must be read with the number: 2 of the 5 transcripts were never
measured.** Continuation on this provider is not reliably available:

- **7 recorded attempt-failures** across the 3 failed transcripts (2 arms each,
  plus one retry), on the first pass.
- **First refusal at ~198,592 characters of input** (~50k tokens) on transcript 1.
- Exact provider/transport text: 5x `empty response`, 1x
  `upstream stream read failed before completion: backend unavailable`, 1x
  `Inference provider refused the request`.

Direction: both arms share the same FALSE DROP bias (a value the model declines to
state scores as missed), so the *difference* is more trustworthy than either rate —
but 12 answered probes is a small population and is reported as such.

## (e) Realised cache hit and effective cost — DETERMINISTIC

Population **5 summarisation calls** (one per transcript), unit **tokens / USD**.

| | |
|---|---|
| context tokens before | 1,457,150 |
| context tokens after | 128,514 |
| reclaimed | 1,328,636 |
| summarisation usage (provider) | input 637,384 · output 64,738 · cacheRead 0 · cacheWrite 0 |
| **realised cache hit on the summarisation call** | **0.0%** |
| summarisation cost | $0.010440 |
| prefix-bust cost (worst case, whole prefix uncached) | $0.001467 |
| break-even | **41.8 subsequent cached turns** |

Tokens saved is not cost saved: Pi requests `cacheRetention: none` for summaries,
so the summaries themselves are fully uncached, and the first send after
compaction pays full price on the rebuilt prefix.

**Error direction: ARITHMETIC, no sampling.** The error is in the inputs — one
price sheet at one instant, and the prefix-bust term assumes the *entire* rebuilt
prefix is uncached, so 41.8 turns is an upper bound on payback.

## (f) Supersession traps — DETERMINISTIC

Population **344 chains** (slots that took >=2 distinct values inside the region),
unit **chains**.

| | |
|---|---|
| active (newest) value present | **44.5%** |
| superseded value presented as current | **42.4%** |
| multi-hop (>=3 values): 204 chains | active 48.5% · resurrection **57.4%** |

**Error direction: FAVOURS FALSE MISS.** Chains are detected only from literal
json/kv/flag/known-key forms, so a fact change stated only in prose is invisible
and 344 is a FLOOR, not a census. A resurrection counted here is real.

---

## Gate

`npm run typecheck` clean. `npm test` **73 pass / 0 fail**, of which 30 are
deterministic shadow arms (anchors incl. child-suffix boundaries, constraint
extraction/scoring incl. scattered-vocabulary and modal-weakening RED arms,
supersession incl. multi-hop, aggregation null-vs-zero, 5 apply-nothing arms,
replay). Agent-judged and not gating: `test/shadow-live.ts` (`SHADOW_LIVE=1`) and
`shadow/judge-constraints.ts`.

## What this baseline provably CANNOT measure

1. **Live scheduling** — no threshold trigger, no `prepareNextTurn` timing, no
   extension hooks, no abort/retry behaviour. Recordings are replayed.
2. **The live request shape** — the continuation arms use a minimal system prompt
   and no tool schema, identical in both arms.
3. **Text Pi never showed the summariser** — Pi truncates each tool result to 2000
   characters, and anchors are extracted from that same serialised text. A value
   deeper in a large tool output can never be "recalled" by any summary.
4. **Prose supersession** — see (f); the chain population is a floor.
5. **Semantic constraint survival** — the deterministic metric is lexical; the
   judge is a separate, non-gating number.
6. **Bit-comparability across runs** — session files belong to live lanes. The same
   transcript produced a 527,786-char region in one run and 48,616 in a re-run
   because the lane compacted in between. Every report carries the digests.
