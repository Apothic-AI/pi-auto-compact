# Shadow compaction: measurement harness

Runs **Pi's own compaction** against recorded lane transcripts and **applies
nothing**. It exists so every later curator phase has a number to be judged
against, and it reports six scores separately — a blended score would hide exactly
the failure modes this work is about.

## Can Pi's compaction be invoked without applying it? YES — measured, not assumed

There are two different "compaction" surfaces, and only one of them can be
shadowed:

| Surface | Applies? | Usable for measurement |
|---|---|---|
| `ctx.compact()` (extension API) | **yes** — aborts the running turn, writes a compaction entry, fire-and-forget | no |
| `session_before_compact` returning `{cancel: true}` | **no** — nothing is appended | yes, but it can only observe a *live* trigger and cannot summarise on its own path |
| `prepareCompaction()` + `compact()` (SDK) | **no** — `compact()` returns a `CompactionResult`; `SessionManager.appendCompaction()` is a separate call | **this is what the harness uses** |

Evidence, in the code the fleet runs:

- `dist/core/agent-session.js` imports `prepareCompaction` and `compact` from
  `./compaction/index.js`; `_runDefaultCompaction()` calls `compact(...)` and the
  appending happens afterwards, in `sessionManager.appendCompaction(...)`.
- `prepareCompaction()` is a pure function: it builds a projection, finds the cut
  point, and returns the messages that *would* be summarised.
- `test/shadow-apply-nothing.ts` proves it on a real session file: the summary is
  produced, and the transcript's sha256 and entry count are **unchanged**. It also
  asserts that AgentSession imports from the same module the harness deep-imports,
  so the claim cannot silently drift when Pi is upgraded.

So the baseline below is Pi's real cut-point logic and Pi's real checkpoint
prompt. It is **not** a synthetic stand-in for compaction.

## What it CANNOT measure (stated in every report)

1. **Live scheduling.** Threshold triggers, `prepareNextTurn` timing, abort/retry
   behaviour and extension hooks are not exercised: the harness replays a
   recording, it does not drive an agent.
2. **The live request shape.** Paired continuation uses a minimal system prompt
   and no tool schema, identical in both arms. It measures state-value recall, not
   full lane behaviour.
3. **Tool-result depth.** Pi serialises at most 2000 characters per tool result in
   the summarisation request. Anchors deeper inside a large tool output are not
   visible to *any* summariser, so the harness extracts anchors from Pi's own
   serialised text — the instrument charges the summary only for text the model
   actually received. That is a fidelity choice, and it also means a huge find in a
   tool output can never be "recalled" by any summary.
4. **Supersession in prose.** Chains are detected from literal json/kv/flag/known-key
   forms. A fact change stated only in prose is invisible, so the chain population
   is a FLOOR.
5. **Semantic** constraint survival. The deterministic metric is a lexical proxy;
   the judge version is labelled agent-judged and never gates.

## The six metrics

Each metric names its **population**, **unit** and **statistic**. A metric with an
empty population reports `null` → "NOT MEASURED", never `0`.

| Metric | Determinism | Population | Unit | Statistic |
|---|---|---|---|---|
| (a) exact-value recall | deterministic | distinct exact values in the compacted region | anchors | verbatim presence rate, digit-exact; plus a *corrupted* count where a same-category near-miss appears instead |
| (b) recurring detail | deterministic | anchors occurring ≥3× in the region | anchors | recall(recurring) − recall(one-shot) |
| (c) constraint survival | deterministic | normative sentences in user-role messages | constraints | survival rate (marker + ≥50% of distinctive terms), median lexical score, exact-anchor recall inside constraints |
| (d) paired continuation | agent-judged (scoring is exact) | probes drawn from anchors, same probes both arms | probes | full-history vs compacted exact-match, with a 2×2 (both / full-only / compacted-only / neither) |
| (e) cache hit + effective cost | deterministic | the summarisation call and the rebuilt prefix | tokens, USD | provider-reported tokens & cacheRead, tokens reclaimed, prefix-bust cost, break-even turns |
| (f) supersession traps | deterministic | slots that took ≥2 distinct values | chains | active-value presence rate, resurrection rate, multi-hop subset |

Anchor categories: bead ids (`swarm-*` incl. child suffixes), commit SHAs, branch
names, file paths, ports, numbers/quotas, URLs. Per-category caps and a total
budget apply, ranked by frequency then recency — declared in `shadow/anchors.ts`.

## Running it

```bash
npm run typecheck && npm test          # deterministic layers + the apply-nothing proof

node shadow/run.ts --dry-run            # preparations + anchors only, no provider calls
node shadow/run.ts \
  --filter deepseek-v4.1-flash --limit 6 --continuation 6 \
  --prices shadow/prices-deepseek-flash.json \
  --out shadow/runs/<ts>/report.json --emit-summaries /tmp/shadow-summaries
```

Transcripts are selected **by content**: the file must contain a compaction entry
(the fleet actually compacted it) and match any `--filter` substrings. Session
directory names derive from the lane cwd, not the lane name, so name-based
selection is not used.

Generated summaries can be written outside the repo with `--emit-summaries`; the
committed report keeps per-probe correctness but not answer text.

## A recording is a live file, so a re-run is not bit-comparable

Transcripts under `~/.pi/agent/sessions/` belong to lanes that are still running.
Measured: the same transcript produced a 527,786-char compacted region in one run
and 48,616 chars in a re-run, because that lane compacted again in between. Every
transcript report therefore carries `sha256_before` / `sha256_after` and the entry
count, and a report is only comparable to another report whose digests match. Two
runs over the same file name are not the same measurement.

## Honesty rules baked into the code

- The transcript digest and entry count are checked before *and* after every
  shadow run; a change exits non-zero and refuses to report.
- `--dry-run` never constructs a provider request (`prepareOnly`).
- Money is reported only when a price sheet is supplied; `shadow/prices-deepseek-flash.json`
  records its own derivation, its source command and a cross-check.
- Prices are USD per 1M tokens; the sheet's coefficients are CNY-denominated and are
  divided by 6.8, which is cross-checked against `official_input_price × model_ratio`.
