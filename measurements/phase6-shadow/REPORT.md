# Phase 6: shadow mode measurement, canary proposal, version and rollback

Bead `swarm-c6v4.8` (items 23–25). **Measurement only — nothing here is
installed, no settings or pin were edited, and fleet-wide default-on remains
unauthorised.** The leader lands, tags, installs and decides canary/default
with these numbers.

## What was built

Opt-in shadow mode (`shadow` block in `pi-auto-compact.json`, disabled by
default). When `shadow.enabled: true`, every would-apply boundary — fresh
`turn_end` compaction, spliced prepare-ahead, `session_before_compact`,
mask-only batches, the ingest cap, and the `input` preflight — logs a
proposal to a bounded JSONL file and applies nothing: no compaction entry,
no context edit, no spill file, no edit-ledger row. Unset or disabled, the
build is the Phase 5 build (`d4e20b6`) behaviour. Scores in each proposal
(exact-value recall + corrupted count, constraint survival) reuse the Phase
0 deterministic scorers over the gate's anchor population; an empty
population is recorded as `null` (NOT MEASURED), never a fabricated zero.

## Offline harness run (the numbers)

- Harness: `shadow/run.ts` (production `prepareCompaction()` + `compact()`,
  applies nothing; every transcript's sha256 was identical before and after).
- Summariser for this run: `opencode-go/gpt-5.6-luna`, thinking `low`
  (generated 2026-12-11T09:43:51Z). Phase 0 used
  `subrouter-deepseek-flash/deepseek-v4.1-flash-1017`, thinking `off`.
- Transcripts are **frozen copies** of the five Phase 0 transcripts, because
  the live originals have kept growing since Phase 0. Frozen digests:

  | transcript | sha256 (frozen copy) | entries |
  |---|---|---|
  | lfm3 | `4f20aec60430c0e8ed9f6a8fe9c7353556640c18588a7dbc5f18966fbd2b9945` | 11867 |
  | qwen4 | `26a9d2447aa2bf4d4503cd6948b219b9a6964cf94531655154c56eb79f64b688` | 6607 |
  | muse | `71aab24e70ceae7daa2ac3bdf0bb532f877e763c683195af3533df3b784f4a84` | 9630 |
  | sysops | `4741a7abc231986bc2583cee23dd55a92eece628828678f803629e66d98b45d5` | 2263 |
  | sibyl | `7c739a6804e2eb40a7d36c7738c624ec61af117e9971fada395fd545e7bd30c1` | 2267 |

  **Comparability caveat (read before the table):** the summariser, the
  transcript snapshots and therefore the populations all differ from Phase 0
  (373 anchors here vs 420 there). Differences below are **not attributable**
  to this build; they are what the current harness produces on current
  snapshots with the only working Luna route. No improvement or regression
  claim is made.

| metric (population / unit / statistic) | Phase 0 baseline (DeepSeek V4.1 Flash) | This run (GPT-5.6 Luna, frozen copies) |
|---|---|---|
| (a) Exact-value recall (anchors / verbatim presence rate) | **40.0%** (168/420), corrupted **43** | **24.4%** (91/373), corrupted **19** |
| (b) Recurring recall (anchors occurring ≥3×) | 49.2% (295 pop) | 33.9% (257 pop) |
| (b) One-shot recall (anchors occurring <3×) | 18.4% (125 pop) | 3.4% (116 pop) |
| (c) Constraint survival (constraints / survival rate) | **36.4%** (16/44), weakened 0 | **29.6%** (8/27), weakened 0 |
| (d) Paired continuation (probes / digit-exact rate) | full 100% (12/12), compacted 33.3% (4/12), 3 of 5 transcripts | **CANNOT MEASURE** — 0 probes answered on any transcript (see below) |
| (e) Context tokens before → after (5 calls / tokens) | 1,457,150 → 128,514 (reclaimed 1,328,636) | 1,615,635 → 115,497 (reclaimed 1,500,138) |
| (e) Summarisation usage (5 calls / tokens) | input 637,384 · output 64,738 · cacheRead 0 · cacheWrite 0 | input 898 · output 17,004 · cacheRead 142,983 · cacheWrite 598,796 |
| (e) Realised cache hit (summarisation call) | 0.0% | per call: 0%, 0%, 0%, 0%, 99.39% (sibyl) |
| (e) Summarisation cost (USD) | $0.010440 (break-even 41.8 turns) | **CANNOT MEASURE** — no price sheet supplied for this route (`prices_source: null`); token counts above are the measure |
| (f) Supersession active-present (chains / rate) | 44.5% (344 pop) | 29.7% (100/337) |
| (f) Supersession resurrection (chains / rate) | 42.4%; multi-hop (204) 57.4% | 30.3% (102/337); multi-hop (200) 41.0% |

Per-transcript (this run): lfm3 exact 22/50 (44.0%, corrupted 0, constraints
0/0 null); qwen4 13/62 (21.0%, corrupted 5, constraints 2/6); muse 15/59
(25.4%, corrupted 3, constraints 3/3); sysops 12/88 (13.6%, corrupted 4,
constraints 3/17); sibyl 29/114 (25.4%, corrupted 7, constraints 0/1).

### CANNOT MEASURE, with reasons

1. **Paired continuation (metric d):** lfm3 and muse — the full-history arm
   got no usable reply (`opencode-go` 400 `MissingSessionID`); qwen4, sysops
   and sibyl — region exceeds the 400,000-char cost bound (549,586 /
   705,124 / 502,915 chars). Population measured: 0 probes.
2. **Priced cost (metric e, USD):** no price sheet for
   `opencode-go/gpt-5.6-luna` was supplied to the harness, so all money
   fields are null. This is "not priced", never free.
3. **Summariser-arm comparison** (`shadow/measure-summariser.ts`, lane vs aux
   vs deterministic-first): every arm on the `opencode-go` route failed with
   the same 400 `MissingSessionID`. The `openai-codex` route is not
   configured in the harness (`Provider is not configured: openai-codex`).
4. **DeepSeek route:** all `subrouter-deepseek-flash*` hops currently return
   402 insufficient quota, so a same-summariser re-run against Phase 0 was
   not possible. `opencode/gpt-5.6-luna` returns 403 (model access disabled
   in workspace); `openrouter/openai/gpt-5.6-luna` returns 402 (no credits).

## Hermetic evidence (apply-nothing, same fixture both modes)

`test/curator-phase6.ts`, 12 arms, zero network (fake summariser stream):

- Shadow `turn_end`: summary produced (1 call), result `undefined`, real
  transcript file on disk byte-identical (sha256 + entry count), one
  `compaction` proposal logged with `applied: false`, no edit ledger, no
  spill. Control (no shadow block): compaction draft applied.
- Shadow `session_before_compact`: returns `{cancel: true}` after logging
  (returning `undefined` would let Pi compact for real). Control returns the
  checkpoint.
- Shadow mask-only: batch logged (`mask-only`, target e3), no spill file, no
  mask ledger. Control applies the `context_edit` draft and writes spill.
- Shadow ingest cap: result returned untouched, cap logged, no spill.
  Control caps and spills.
- Shadow preflight (`input`): prompt sent uncompacted, `ctx.compact()` never
  called, proposal logged. Control compacts once.
- Pure arms: config normalisation/clamps, log-path resolution, Phase 0
  scorers (empty population → `null`), truncation digest, log rotation at
  cap (one `.1` generation), missing-file/torn-line handling.

**Gate:** `npm run typecheck` rc=0. `npm test` **261 pass / 0 fail**
(baseline at `d4e20b6`: 249/0; delta +12, the Phase 6 arms).
**Red-proof:** against a pristine `d4e20b6` worktree with only
`test/curator-phase6.ts` copied in — load-level: rc=1,
`ERR_MODULE_NOT_FOUND curator/shadow.ts`; behavioural (module also copied,
extension unmodified): 12 tests, 5 pass / 4 fail / 3 cancelled — all 7
extension-wiring arms not-ok, exactly the shadow behaviours. `git diff
--check` clean (verified at commit time).

## Proposed canary set (proposal only — leader decides)

Shadow-on still applies nothing; this set only chooses whose lanes produce
live evidence. Suggested set, each with a pil record present:

- `sysops-leader` — idle leader lane; constraint-rich in the offline run
  (17-constraint population) and the smallest transcript, so proposals are
  cheap to review.
- `sibyl-leader` — idle leader lane; anchor-richest offline transcript
  (114 anchors) and the only call with a 99.39% cache hit.
- `qwen4-vast-leader` — currently working; heavy, long-running lane where
  compaction proposals should actually occur.
- `lfm3-leader` — currently done; relaunch, then enable. Largest transcript
  (11,867 entries).
- `muse-for-linux-leader` — currently done; relaunch, then enable.

Excluded on purpose: `yellowstone-leader` (the landing authority must stay
able to verify other lanes, not be its own canary) and this worker lane.
Suggested review point for the leader/Muse decision: after each canary lane
has logged at least 5 compaction proposals (or 7 days), read the proposals'
scores and compare against the table above. Fleet-wide default-on remains
unauthorised until that report exists.

## Version bump and pin (proposal — leader applies on landing)

Precedent: tags `.1`, `.2` and `.3` all carry `"version": "1.4.0"` in
`package.json`; the bump is the tag, not a package-version change, and no
test pins the package version (the only manifest arm reads `pi.extensions`).
Proposed exact bump: **tag `v1.4.0-apothic.4` on the landing commit**, with
`package.json` version unchanged at `1.4.0`. It is deliberately **not**
applied in this commit: tagging/pushing/installing is the leader's landing
step, and no live settings were touched here. Current live pin (unchanged):
`git:github.com/Apothic-AI/pi-auto-compact@v1.4.0-apothic.3` in
`~/.pi/agent/settings.json`.

## Rollback (exact, and exercised)

1. **Pin revert:** restore the settings pin string to
   `git:github.com/Apothic-AI/pi-auto-compact@v1.4.0-apothic.3` — the exact
   value live today — then reinstall/reload. One string, no other settings
   key moves.
2. **Config removal (no reinstall needed):** delete the `shadow` block from
   `pi-auto-compact.json`, or set `"enabled": false`. Exercised hermetically
   by the rollback arm in `test/curator-phase6.ts`: a fresh extension
   instance with the block absent applies a compaction draft and creates no
   shadow log; explicit `false` does the same. Unset semantics = Phase 5
   semantics, by test, not by prose.
3. **Code revert:** revert the landing commit; with the block unset the
   behaviour returns to `d4e20b6` exactly (each wiring arm's control half is
   that comparison).
