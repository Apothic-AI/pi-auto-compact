# DECISIONS

Repo decision log (yellowstone convention: problem, change, why this approach, what it
was tested against, what breaks if reverted). Entries are append-only and dated.

---

## 2026-12-09 — Phase 0: shadow-compaction measurement harness (swarm-c6v4.1)

**Problem.** Every later curator phase (masking, background summaries, gated
acceptance) is supposed to be judged against a baseline, and no number exists.
Nothing in the repo can answer "what does current Pi compaction, summarising with
DeepSeek V4.1 Flash, actually preserve?"

**Change.** Added `shadow/` — a measurement harness that runs **Pi's own**
compaction against recorded lane transcripts and **applies nothing**. Six metrics,
reported separately: exact-value recall (digit-exact, with near-miss "corrupted"
counting), recurring-detail retention, constraint survival, paired continuation,
realised cache hit + effective cost, and supersession traps including multi-hop.
Plus deterministic tests and an apply-nothing integration proof.

**Why this approach.** The alternative was to estimate from the summaries Pi has
already written. That cannot work: those summaries are an output with no record of
their inputs, so recall cannot be scored. The harness instead replays the real cut
point (`prepareCompaction`) and the real checkpoint prompt (`compact`) and keeps
only the result.

**Shadowability was measured, not assumed.** `ctx.compact()` is unusable (it
aborts the turn), and `session_before_compact` can only cancel a live trigger and
cannot summarise on its own path. `prepareCompaction()` + `compact()` are the
production functions AgentSession calls, and appending is a separate step
(`SessionManager.appendCompaction`) that the harness never calls — so the summary
is produced and nothing else happens. `test/shadow-apply-nothing.ts` proves it on
a real session file (summary produced; transcript sha256 and entry count
unchanged) and asserts AgentSession imports from the same module the harness
deep-imports, so a Pi upgrade cannot silently move the measurement onto a
different function.

**Rejected.** (a) Editing a copy of the transcript and running a real agent — that
changes the state being measured and costs a full turn per transcript.
(b) Hand-rolling the checkpoint prompt — Pi's prompt is the thing under
measurement. (c) A synthetic transcript generator — it would measure the
generator's assumptions, which is the defect class this epic exists to prevent.

**Tested against.** `npm run typecheck` clean; `npm test` **70 pass / 0 fail**
(measured; see the 2026-12-09 amendment below — an earlier "74" here was wrong).
That 70 includes 27 deterministic shadow arms (anchors including child-suffix
bead boundaries, constraint extraction/scoring, supersession incl. multi-hop,
aggregation null-vs-zero, and 5 apply-nothing arms). Network arm
`test/shadow-live.ts` (SHADOW_LIVE=1) drives the real DeepSeek Flash summariser.

**AMENDMENT 2026-12-09.** Both this entry and commit 1cff11d's message said
"npm test 74 pass". That was a fabricated total: I added per-file counts
(38+5+8+4+6+4+5) to a suite total that already contained them. The authoritative
number, read from `node --test` over the exact `npm test` file list, is
**70 pass / 0 fail**, and `grep -c '^ok [0-9]* -'` agrees (70). The strike is
kept rather than overwritten because the error is instructive: a count assembled
by arithmetic over other counts is not a measurement of the suite.

**If reverted.** No behaviour changes, so production is unaffected; the epic loses
its baseline and every later phase becomes an unmeasured opinion.

---

## 2026-12-09 — Harness instrument defects found by running it for real

**Problem.** The first baseline run produced two numbers that were about the
harness rather than about compaction:

1. Paired continuation reported `0.0% vs 0.0%` on 12 probes. Cause: the runner
   called the bare `pi-ai completeSimple`, which requires `model.apiKey`; a model
   read from `models.json` carries its credential in the provider config, so every
   call returned "No API key for provider". Both arms got empty strings.
2. 4 of 6 shadow compactions failed with no retry — "upstream first stream event
   timeout", "no available channel", "provider refused". A split-turn preparation
   needs two calls (history + turn prefix), so either failing aborts the whole
   compaction. That is Pi's real behaviour, and the harness was reporting it as if
   it were a measurement gap.

**Change.** Continuation and judging now go through `ModelRuntime.completeSimple`
(which resolves provider auth). `--attempts` and `--fallback` walk the fleet's own
hop chain; every failed attempt is recorded with the provider's message, and the
summary records which hop served it. A continuation failure marks that transcript
NOT MEASURED instead of aborting the baseline, and the report is written
incrementally so a later crash cannot lose earlier transcripts.

**Why.** A zero that the instrument can produce by being broken is not a
measurement. The first-attempt artifact is kept as
`shadow/runs/20261208T235001Z-first-attempt/` with a NOTE explaining exactly which
of its sections are invalid, rather than deleted — a superseded record kept as
written is the evidence of how the error survived.

**Tested against.** The small-fixture continuation arm now answers 4/4 in both
arms (was 0/4 empty). `--dry-run` was also found to call the provider and is now
genuinely prepare-only; `test/shadow-apply-nothing.ts` pins that with an arm that
throws if the provider is touched.

**If reverted.** The harness silently returns false zeros again — the specific
failure this epic calls out (a number from a stand-in presented as a baseline).

---

## 2026-12-09 — Streaming fidelity, and an observability gap of my own making

**Problem.** Two more defects surfaced while trying to get a baseline to finish.

1. *Continuation and judging used the non-streaming `completeSimple`.* Production
   Pi summarises through `streamFn(...).result()` (`completeSummarization` in
   compaction.js), i.e. streamed. Measured: the non-streaming path was refused
   outright ("Inference provider refused the request") and took ~120 s to fail, so
   `--attempts 4` cost up to 8 minutes per transcript and nothing finished.
2. *No liveness signal until a transcript completed.* The heartbeat I first added
   sat after `shadowCompact()`, which **includes** the summarisation provider call,
   so it could not distinguish "slow summary" from "hung". Measured: two runs sat
   with a zero-byte log for 6-10 minutes and there was no way to tell.

**Change.** Continuation and the judge now go through `runtime.streamSimple(...).result()`
— the same call shape production uses. The runner prints `[i/N] prepare <path>`
**before** `shadowCompact` and `[i/N] summarised region=… anchors=… summary=… hop=…`
after it, so the log states which step is in flight. Summaries are written to
`--emit-summaries` immediately after generation, before the continuation arm.
Retries are bounded (`--attempts`), and the report is written after every
transcript.

**Why it matters beyond convenience.** A recording replay that silently waits is
indistinguishable from one that is measuring, and the only way to tell them apart
is a heartbeat emitted before the blocking call. The same reasoning is why the
retry budget is bounded: an unbounded retry turns a provider outage into an
indefinite run with no data.

**Tested against.** typecheck clean; `npm test` 70 pass / 0 fail. The heartbeat
was verified live: `[1/5] prepare …` appears within ~20 s of process start.

**If reverted.** The harness goes back to being unobservable while it waits, and
its continuation numbers partly measure a call shape the fleet does not use.

---

## 2026-12-09 — Constraint survival: one sentence, modal weakening, error direction

**Problem.** The first constraint metric tested the normative marker against the
WHOLE summary. One "never" anywhere satisfied every constraint, so survival
reduced to "do these words appear somewhere in the text". Measured impact on the
real baseline: the flawed scorer reported **100% survival over 41 constraints**;
re-scoring the same summaries with the corrected scorer reports **36.4% over 44**.
The biased number was 2.75x the honest one, in the flattering direction, which is
the failure this epic exists to prevent.

**Change.** Three things.

1. *One sentence carries the rule.* Survival requires a single summary sentence
   that has its own normative marker AND covers >=50% of the constraint's
   distinctive terms. Scattered vocabulary earns nothing. `matched_sentence` is
   recorded so a reader audits the credited sentence instead of trusting a rate.
2. *Modal weakening vocabulary.* A strong-modal rule ("do not close the bead")
   restated under a weak marker ("bead closure noted", "unless", "it is fine to",
   "where possible", "may be closed") is flagged `weakened` and is NOT survival.
   Deliberately not a bare-modal list: including plain "may" fired on ordinary
   prose ("only the apothic remote may receive commits") and falsely weakened real
   rules — measured, then removed. Bare modals count only in the passive rule form.
3. *Error direction is part of every metric.* Each of the six now carries
   `error_direction` stating which error it favours and why, because a false keep
   and a false drop are opposite biases and a reader cannot interpret a rate
   without knowing which way it leans.

**Tested against.** typecheck clean; 73 pass / 0 fail. New RED arms, each shown to
fail before the fix: vocabulary scattered across unrelated sentences scores 0 with
a positive control that a real rule sentence scores 1; a single marker elsewhere
satisfies no other constraint; and the leader's exact pair
("do not close the bead" -> "Do not close the bead unless it seems sensible; it is
fine to close when done") scores survived=false with weakened=true while keeping
`marker_present=true` and `lexical_score>=0.5` — i.e. the vocabulary survived and
the force did not, which is precisely what a lexical scorer cannot see unaided.

**Residual, stated in every report.** FALSE KEEP for weakening outside the
enumerated lexicon, and FALSE DROP for a correct paraphrase in different
vocabulary. Both are unavoidable in a lexical metric; the agent-judged judge is
the only cover for the first, and it is reported beside this metric, never merged.

**If reverted.** The metric returns to measuring vocabulary coincidence under the
name of survival, and the baseline silently flatters every later phase.

---

## 2026-12-09 — Replay mode, so a fixed scorer can re-score existing summaries

**Problem.** Run 5's summaries were generated and scored in one pass by the code
that was running. When the constraint scorer turned out to be biased, the only
routes to an honest constraint number were to re-pay the provider for five
~300k-token summarisations, or to report the biased number.

**Change.** `--replay-summaries <dir>` runs Pi's preparation as usual, then loads
the summary that was generated earlier (named by transcript digest) and scores it
with the CURRENT scorers. No provider call, nothing applied. Measured cost: 9 s
for five transcripts versus ~30 min of provider work.

**Rejected.** (a) Re-running the whole baseline — it re-samples the provider and
changes the population while claiming to correct a metric. (b) Editing the
artifact — that is the stale-record failure the fleet already records: the number
and its evidence would come from different passes.

**Tested against.** The re-score reproduced the same deterministic metrics to
within the transcript drift that is expected while lanes are live, and produced
the corrected constraint number over the SAME summaries.

**Bug found while building it.** A replay run spent 10 minutes in provider calls:
`prepareOnly` leaves `result` null by design, and the retry loop treated that as
"summarisation failed" and summarised for real. The loop now requires an actual
generating run. A replay that silently generates is worse than no replay — it
re-pays AND presents the result as a re-score.

**If reverted.** Any scorer fix forces a full re-payment, so biased numbers are
likely to survive into the record rather than be corrected.

---

## 2026-12-09 — Phase 1: deterministic exactness layer (swarm-c6v4.3)

**Problem.** Phase 0 measured Pi's checkpoint at ACTIVE VALUE PRESENT 44.5% and
SUPERSEDED VALUE PRESENTED AS CURRENT 42.4% over 44 supersession chains (bead
swarm-c6v4.1). A paraphrase of an exact value is worse than an omission because it
looks right: a paraphrased SHA, bead id or port cannot be recognised as wrong, and
a superseded value stated without a marker is an active falsehood. No amount of
prompt tuning makes a model write bytes it did not write.

**Change.** Added `exactness/`, a layer that runs in code and appends a section to
every checkpoint this extension writes:

- **Anchor index** — bead ids (including child suffixes), commit SHAs (40-hex, or
  short hex introduced by a revision word), branch names, file paths, ports,
  PR/issue numbers, keyed numbers and quotas/limits, error strings, URLs. Ranked
  frequency-desc then recency-desc, capped per category, then cut to a total
  budget. Every emitted value is a substring of the region (never synthesised,
  never normalised) and an over-long value is DROPPED with its length recorded,
  never truncated mid-token.
- **Verbatim instruction ledger** — real operator/leader messages from the
  compacted region, newest first, byte-identical head/tail with every elided
  middle counted. Synthetic rows (injected context, system reminders, skill
  expansions, compaction framing) are excluded by a marker that must START the
  message, so a real brief that merely mentions `<pi_context>` is kept.
- **Supersedes chains** — literal fact changes resolved per hop: the last value is
  ACTIVE, every earlier value is carried with its sequence and the timestamp of
  the message that carried it, tagged `SUPERSEDED`. A superseded value is removed
  from the exact-value list (where a bare value reads as current) and its removal
  is counted as a drop reason, so it is neither silent nor stale.
- **Recovery footer** — transcript path (or session id), the first kept entry id,
  `grep -F -- '<string>' <transcript>` and "do not guess". Originals stay
  append-only; the checkpoint is stated to be a projection.
- **Handoff guards** — reference-only, latest-user-wins, reverse-signals,
  memory-authoritative, tools-active, each pinned by id in the tests.

**Why this approach.** The appendix is generated from the messages the compaction
is about to discard, so it costs no model call and lands in the same prompt-prefix
rewrite as the summary: one cache break per compaction, not two. The extractor was
MOVED out of `shadow/anchors.ts` and `shadow/supersession.ts` (which now re-export
it) rather than copied, because two copies of the same regexes drift and then the
harness scores a different population than production emits.

**Wiring, and why Pi's own path is covered.** The mid-run `turn_end` draft path was
already ours. Pi's `/compact`, threshold and overflow compactions reach the model
through `session_before_compact`, which may return the whole result; the handler
therefore runs the same single `compact()` call Pi would have made, appends the
layer and returns it, and Pi skips its own summarisation. Verified in
`test/integration.ts` (preflight arm): the compaction entry carries the appendix
and the anchor digest. If the handler fails it returns undefined and Pi compacts
exactly as before — a checkpoint without the appendix is still a working
checkpoint.

**Configuration.** `exactness` block in `~/.pi/agent/pi-auto-compact.json`
(`enabled`, `anchorBudget`, `maxValueChars`, `ledgerBudgetChars`,
`ledgerPerMessageChars`, `supersedes`), default enabled. Fleet rollout (shadow,
canary, version bump, pin) is Phase 6's decision; this entry does not change any
machine's settings.

**Deliberate limits, stated because they bound every claim made from this.**
(a) The layer reads the RAW messages, while Phase 0 scores Pi's serialisation,
which truncates tool results to 2000 chars — so a Phase 0 recall number is a FLOOR
on what this layer covers, not a census. (b) Chains are detected only from literal
json/kv/flag/known-key forms, so a fact change stated only in prose is invisible
and the chain population is a FLOOR. (c) Quotas and limits are covered by `number`
(keyed forms), not a separate category, so one token is not double-counted. (d) The
ledger re-quotes up to 6 KB of old user text by design; that is instruction
recovery, not history restoration, and it is bounded.

**Tested against.** `npm run typecheck` clean. `npm test` **113 pass / 0 fail**
(read from `node --test` over the exact `npm test` file list). 43 of those are new
deterministic arms across four files. Every arm has a mutant that must fail it, and
a production-mutation campaign confirmed the gates are not self-referential: seven
mutations, seven RED, each naming the test that caught it —

| mutation | caught by |
|---|---|
| anchor values truncated before rendering | `per-category caps …` (byte-identical property) |
| category-cap drop no longer counted | `per-category caps …` (accounting) |
| ledger iterated oldest-first | `real messages are quoted newest-first …` |
| elision recorded as 0 while text is cut | `quoted halves are byte-identical …` |
| `SUPERSEDED` label changed to "also current" | `the rendered chain marks every superseded value …` |
| search instruction removed from the footer | `item 5, 6, 7 and 8 hold together …` |
| `tools-active` guard renamed away | `the handoff guard set is pinned …` |

The first pass of that campaign found a real gap: renaming a guard id was
invisible, because the guard test checked presence against the implementation's own
list. The guard set is now pinned by an independent constant.

**Fixture corrections made because the layer changed what a probe measures** (each
one is a probe that would otherwise report the wrong subject):
`test/integration.ts` now places its synthetic history marker in the MIDDLE of the
history message (150k chars either side), because the ledger legitimately re-quotes
a bounded excerpt and a marker near the start would measure the ledger instead of a
history leak. `test/smoke.ts` narrows the details assertion to the file-operation
keys and asserts the exactness evidence beside them, and asserts that the model's
summary is the HEAD of the checkpoint with the appendix appended.

**Not measured.** No provider run: every property here is deterministic and none
requires a model, so an LLM end-to-end run would not test this layer — the effect
on continuation quality is Phase 5's gate, which scores the assembled checkpoint.
`alignPiThreshold` and all live settings are untouched.

**If reverted.** Checkpoints return to a paraphrase with no anchors, no verbatim
instructions, no supersedes marking and no transcript pointer: the 42.4%
superseded-as-current rate and the exact-value losses of Phase 0 come back, and
Phase 5 would have nothing deterministic to gate on.
## 2026-12-09 — Phase 2: batched deterministic masking before summarising (swarm-c6v4.4)

**Problem.** Phase 0 measured summarising with DeepSeek V4.1 Flash: exact-value recall
40.0%, constraint survival 36.4%, superseded values presented as current 42.4%, and the
summarisation call itself uncached full-price ($0.010440 over the population) with a
41.8-turn payback. Summarising is expensive AND lossy, and most of what it eats is tool
output that has already done its job.

**Change.** `extensions/masking.ts` + boundary wiring in `extensions/auto-compact.ts`.
A boundary (a compaction, or the run settling) may replace aged tool results with typed
stubs via `context_edit` drafts, spilling the exact original bytes to a
content-addressed file the stub names and digests. Off by default (`masking.enabled`).

**Why a `context_edit` and not an omission.** A `context_edit` replaces one entry's
*content*; the entry keeps its role, its `toolCallId` and its `toolName`. Tool-call /
tool-result pairing is therefore preserved BY CONSTRUCTION. Omitting a result
(`replacement: null`) would produce a request with a call and no result, which is
malformed — so the design makes the malformed shape unrepresentable rather than
merely discouraged, and `validatePairing()` proves the invariant on the exact message
list the provider would receive.

**Why ONE BATCH, never per turn.** Every edit moves the prompt prefix, so the next
send pays full price for everything after the earliest edited entry. A per-step masker
busts the cache on every turn and that cost dwarfs what it saves. Measured here: the
reclaimed bytes and the busted prefix are the same order of magnitude, so the payback
is a small number of turns at best and negative per-turn.

**Two economically different arms, priced differently ON PURPOSE.**
1. *Mask WITH a summary* — the summary moves the prefix anyway, so masking costs
   nothing extra, and the summarisation call is uncached full-price (Phase 0 measured
   `cacheRead: 0`), so shrinking its input is a direct saving with NO cache assumption.
   Measured: 637,384 → 594,172 input tokens, $0.010440 → $0.009936, **4.82% saved**.
2. *Mask ONLY* — depends on what a cache hit is worth. The two sources disagree ~10x:
   the price sheet's `cache_ratio 0.02` implies a 98% discount; Phase 0's BILLING check
   found the pin charges 91.2% of the fresh price (an 8.8% discount). At 8.8% a batch
   pays back in **1.14 turns**; at 98% it needs **576**. Both are reported. This is why
   `realisedCacheDiscount` is config and not a constant, and why the direction is
   counter-intuitive: a route with a BIG cache discount pays back SLOWLY.

**The protection window is in TOKENS, and that is not enough on its own.** A single
tool output larger than `protectRecentTokens` consumes the window alone, so "protect
the recent tail" degenerates to "protect the newest entry" and a heavy lane would mask
on every turn — exactly the failure the evidence warns about. Found by running the
boundary test, not by reasoning. Fix: `minTurnsBetweenBatches` (default 2) refuses a
second prefix-moving batch within 2 turns of the last. That is PREVENTION.
`detectPerTurnFiring()` is the DETECTOR, kept as the arm that catches a regression if
prevention is ever lost — the boundary test deliberately disables the guard and asserts
the detector goes RED.

**Idempotence.** A stub is recognised by its marker, so a second boundary plans nothing
over an already-masked history. Verified at the unit level (plan twice = empty second
plan; content after two passes equals content after one) and at the boundary level (two
boundaries over the same history produce exactly one committed `context_edit`).

**Tested against.** typecheck clean; **121 pass / 0 fail** (73 existing + 48 new: 40
deterministic masking arms and 8 real-Pi-boundary arms). Notable RED arms, each shown to
fail before its fix: the pairing validator rejects a missing result, an orphan result
and a duplicate result (a green validator proves nothing without these); a later NARROWER
read does not supersede a wider one and a read at a different offset does not either;
spill bytes are never written when they no longer match the stub's digest; and the
per-turn detector fires on a consecutive-turn ledger while staying silent on a batched
one. Two real defects were found by these arms rather than by inspection: the payback
formula was inverted (a high cache discount must pay back SLOWLY), and the ledger counted
plan edits rather than EMITTED drafts, so a batch whose targets a compaction summarised
away was recorded as a prefix move that never happened.

**Instrument honesty, measured.** The 4.82% saving is a FLOOR. Saved tokens use Pi's
chars/4 estimator; the baseline measured 637,384 real input tokens against 506,402
chars/4 for the same serialised region (ratio 1.259). That excess mixes fixed prompt
overhead (not removable) with tokeniser density (which would scale the saving), and this
instrument cannot separate them — so the truth lies between 1.00x and 1.26x of the quoted
figure and the lower end is quoted. Also a hard cap, not a tuning choice: Pi's serialiser
truncates every tool result to 2000 chars before summarising, so masking a 75k-token
output can save at most ~2000 chars of summariser input. That is why the number is a few
percent and not the tens of percent a raw token count suggests.

**Not measured, and stated as such.** Realised cache hit on the turns AFTER a mask-only
batch (needs a live lane). Summary quality under masked input (a smaller summary is
cheaper, not necessarily better). Any model other than the one the baseline ran.

**If reverted.** The summary call pays full price for tool output it is about to discard,
and the only lever left is summarising more often — which Phase 0 measured as both
expensive and lossy.

## 2026-12-09 — Phase 3: cache-identical summaries, prepare-ahead, summariser identity (swarm-c6v4.5)

**Problem.** Phase 0 measured the summarisation call as BOTH expensive and lossy: it paid
full price for the whole history (`cacheRead: 0`) and still recalled 40.0% of exact values.
The request shape was the reason for the price: Pi serialises a fresh standalone transcript,
uses a separate summarisation system prompt, and forces `cacheRetention: "none"`. Every
summarisation is therefore a brand-new prefix, not a cache read of the conversation the
lane already sent. The Phase 3 measurement child (swarm-c6v4.2) asked whether the UNCHANGED
request — same system prompt, tool declarations and history — with one appended instruction
complies and stays cache-identical. Verdict PASS: 97.69% cache hit on the appended-summarise
arm against 98.12% for a repeat continuation; 0 tool calls across 10 calls; the textual
denial is not required. It also found that `reasoning_effort` maps into cache buckets, so the
summary call must run at the lane's own level.

**Change.** `curator/` (request shape, one summarisation call, checkpoint composer,
validity, prepare-ahead controller) wired into `extensions/auto-compact.ts`.

1. *Request shape.* The summary call sends the live LLM message list UNCHANGED plus exactly
   one appended instruction. Tools stay present in the prefix; execution is denied
   (`toolChoice: "none"`, and a response containing a tool call is refused, never
   checkpointed). `cacheRetention` is never forced to `none`. The live list is taken from
   the boundary preview (`llmMessages`), falling back to `contextMessages`/Pi's own
   `compact()` when a preview cannot prove the prefix.
2. *Prepare-ahead (opt-in).* At `prepareAhead.marginPercent` below the trigger, a background
   call summarises a COPY of the request. At the boundary it is spliced only when session
   generation, model + thinking level, prompt version, auth/pin fingerprint, the exact
   prefix, every covered entry's UID/content digest, the cut's legality and the candidate's
   age all still hold. Otherwise it is DISCARDED with a named reason, counted against an
   explicit `maxDiscarded` budget, and a synchronous summary is made. The realised cost is
   durable in `pi-auto-compact-prepare-ledger.jsonl`; `/compact-summary` prints it.
3. *Summariser identity.* `summariser.mode: "lane"|"aux"` plus a config-generic
   `summariser.aux: { provider, model, reasoning }`. No model name or family is special-cased.
   AUX FEASIBILITY lowers the live trigger when a smaller aux window cannot hold the live
   prefix (`windowHeadroomTokens` reserved); a call that still does not fit falls back to the
   lane and is counted. No middle record is sampled or dropped: coverage is 1 by construction.
4. *Masking interaction.* The cache-identical call reads the live prefix unchanged, so
   `maskSummariserInput` cannot apply to it: rewriting the summariser input would move the
   prefix and lose the cache hit. Kept-entry drafts still apply; the mask ledger now records
   `summariserEdits: 0` rather than claiming edits the summariser never saw.
5. *Measurement.* `shadow/measure-summariser.ts` compares lane, aux and
   deterministic-first-with-lane on exact recall, constraint survival and paired
   continuation, then applies the pre-registered cheapest-within-noise rule.
   `shadow/measure-prepare-ahead.ts` measures the REAL cost of discarded candidates with
   real provider calls.

**Why this shape.** The prefix cache is the whole economic argument: at a ~98% cache hit the
summary reads the history at cache price instead of full price. A serialised transcript and
empty tools both change the prefix, so both are excluded. Tools present but denied keeps the
declaration bytes identical while making execution impossible. Prepare-ahead is useful only
if its candidates are valid at the boundary, so every check is a way to REJECT, and the
budget is explicit because a prepare-ahead that wastes most candidates is a cost regression
wearing a latency win.

**Tested against.** `npm run typecheck` clean; **199 pass / 0 fail**. The forced-invalid arms
in `test/curator-validity.ts` change one field at a time and prove the specific check is the
discriminator: skipping that check alone makes the same candidate valid, and the controller
still never splices a stale candidate. `test/curator-budget.ts` pins the accounting: two
discarded candidates at $0.001 each produce exactly **$0.002** and **2,020** discarded tokens,
and the explicit budget stops a third prepare. `test/curator-request.ts` pins the structural
prefix property and rejects tool calls, length stops, errors and empty text.

**Measured numbers.** Primary (`measurements/phase3-summariser/report.json`, 4 transcripts, 165 anchors, 12 paired-continuation probes; lane `subrouter-deepseek-flash/deepseek-v4.1-flash-1017` @ high, aux `subrouter-claude/claude-sonnet-5-5` @ high): exact recall C_deterministic_first **66.7% (110/165)** vs A_lane **24.2% (40/165)** vs B_aux **16.4% (27/165)**; paired continuation B_aux **66.7% (8/12)** vs A_lane **58.3% (7/12)** vs C_deterministic_first **50.0% (6/12)**; constraint population **0/0 in every arm — NOT MEASURED**, not a score. The primary providers reported no billed cost (their catalog rows carry `cost: None`), so those arms are NOT PRICED and that run's ranking fell back to measured summary tokens (A and C tied at 400,163; B 637,020). The harness now sheet-prices unreported usage and labels the source (`billed`/`catalog`/`sheet`/`none`); a zero or `none` means unpriced, never free.

Constraint-rich supplement (`measurements/phase3-summariser/report-supplement.json`, 3 transcripts, 195 anchors, **60 constraints**, 9 probes per arm; lane `muse-code/muse-ember-1.1` @ high, aux `relayfast/gpt-6-luna` @ low — not the primary aux, whose route was dead at supplement time): exact recall C **81.5% (159/195)** vs A **42.6% (83/195)** vs B **22.1% (43/195)**; constraint survival C **80.0% (48/60)** vs A **50.0% (30/60)** vs B **15.0% (9/60)**; paired continuation A **6/9** and B **6/9**, C **6/6** (transcript 3's C compacted arm got no usable reply — `empty response` on both attempts — so it is excluded from the denominator, not scored 0). Summary cost: A and C **$0.024998** (catalog, 291,269 tokens) vs B **$0.000995** (sheet, 277,097 tokens). The pre-registered rule selected C_deterministic_first in both runs.

Discard cost, measured (`measurements/phase3-summariser/prepare-ahead-cost.json`): 3 candidates were deliberately invalidated (model identity changed between prepare and splice), so the 100% discard rate is the construction, not a production rate. Realised discarded cost **$0.01335404** (catalog) over 147,592 tokens (136,797 input / 0 cached / 10,795 output) — about **$0.004451 per discarded candidate**, accounted by the controller against the explicit budget.

**Instrument honesty.** The recorded-transcript measurement sends a recorded prefix, so
its cache hits are about that prefix, not a live lane request, and they vary by transcript
(primary transcript 1 hit ~99.97% while the primary B aggregate was 0%). The primary
providers reported no billed cost, which is why that run's cheapest-within-noise ranking
fell back to measured summary tokens; the supplement was priced (catalog/sheet, labelled)
and ranked in USD. The constraint-survival population is zero in the primary set
(NOT MEASURED there); the constraint-rich supplement supplies that metric rather than
reporting a 0-of-0 as a score. N is small
and stated. The appendix reads raw messages while the anchor population is extracted from
Pi's serialised region, so C can recall values the serialiser truncated; that is the
deterministic layer's intended advantage, not a scoring artefact.

**Not measured, stated as such.** A live prepare-ahead run inside a real lane (the controller
is unit-tested and its cost is measured, but no production lane has spliced a candidate yet).
Summary quality under the aux model on the full live request shape (the aux arm of the
measurement runs on recorded prefixes). Cross-provider aux channels were probed and are
listed in the measurement report; the chosen aux is the one with a live channel at
measurement time.

**If reverted.** Summarisation returns to a full-price fresh prefix (Phase 0 measured
`cacheRead: 0`), prepare-ahead disappears, and every summary is paid for at the boundary with
no validity checks or discard accounting. Phase 2's `maskSummariserInput` lever would become
meaningful again only by giving up the cache hit, which the Phase 3 measurement priced as the
larger loss.

---

## 2026-12-11 — Configurable summarizer model + reasoning effort (swarm-rk68)

**Problem.** Pi's `compact()` summarises with the session model at the session's
current thinking level, capped by that model's `maxTokens`. The qwen4-worker lane
failed every turn with "generation hit the token cap" (an 8192-token output cap):
the extension was trigger-only, Pi's compaction settings carry no model/effort
config, and there was no way to point summarisation at a larger-output model or a
different effort. Pi's sanctioned extension route is `session_before_compact` /
supplying the model to `compact()` (docs/compaction.md, custom-compaction example).

**Change.** Added an opt-in `summarizer` block to `pi-auto-compact.json`:
`model` (`provider/model`, or a bare id resolved against the session model's
provider first, then by unique registry id), `thinking` (`off` | `minimal` |
`low` | `medium` | `high` | `xhigh` | `max`), and per-session-model
`modelOverrides` resolved exact > wildcard > top-level, exactly like
`modelThresholds`. Wired into both paths this extension owns — the `turn_end`
boundary `compact()` call and `session_before_compact` (which now also arms when
exactness is disabled but a summarizer is configured). `/compact-threshold
summarizer [<provider/model> [thinking]|reset]` manages and shows it, and the
bare `/compact-threshold` report includes the effective summarizer when one is
configured. An unknown configured model fails loudly naming the value: `turn_end`
warns and continues without compaction under its existing failure policy, and
`session_before_compact` cancels (`{ cancel: true }`) with an error notify
instead of silently summarising with the session model.

**Why this approach.** Unconfigured returns the session model/thinking pair
untouched, so behaviour is byte-identical to before and nothing is imposed
fleet-wide by a code default — the hard constraint for this bead. Rejected:
(a) any fleet-wide default model/effort; (b) silent fallback to the session model
when the configured name does not resolve, which would hide a typo behind the
very token-cap failure the setting exists to fix; (c) substituting a guessed
effort for an invalid `thinking` value — it is dropped alone, falling back to
the session level. The threshold wildcard matcher was extracted as
`wildcardPatternMatches` so summarizer patterns cannot drift from threshold
semantics. Extension over Pi core, per standing rule; no `settings.json` writes.

**Tested against.** Pre-change baseline on d2a0c73: typecheck rc=0, `npm test`
161 pass / 0 fail. Final tree: typecheck clean; `npm test` **166 pass / 0 fail**
(161 + 5 new deterministic smoke arms: unset pins the session pair at the summary
call; configured `provider/model` + thinking reach `streamSimple`, including
bare-id resolution and invalid-thinking drop-alone; unknown model fails loudly on
both paths with the provider never called; per-model override exact > wildcard >
top-level rides `session_before_compact` with exactness off; command
set/show/validate/reset, completions 4 -> 5). Red-proof: base tree d2a0c73 plus
only the new `test/smoke.ts` gives `node --test test/smoke.ts` rc=1, 38 pass /
5 fail — exactly the configured, unknown-model, override, command and completions
arms fail, while the unset-default arm passes on both trees by design (it pins
the unchanged behaviour).

**Not done, and stated as such.** No live install, no real-provider end-to-end,
and no Qwen4-lane pane verification: the leader lands, installs and verifies per
the bead's Done criteria. Branch summarisation (`/tree`) is untouched, and when
neither exactness nor a summarizer is configured Pi's own path is exactly as
before.

**If reverted.** Summaries return to session-model-only and small-output lanes
hit the token cap again; nothing else depended on this block, whose default is
empty.

## 2026-12-11 — Phase 4: live re-injection, trigger arithmetic, failure discipline (swarm-c6v4.6)

**Problem.** Three gaps remained after Phase 3. (1) Facts with a live source of
truth (standing instructions, bead/goal state, git status, background lanes,
recent files, invoked skills) were only ever summarised from history, so they
were stale the moment the summary was written — and without negative state
(already-read / already-tried / already-ruled-out) a compacted lane re-reads
what it read and re-does work it ruled out. (2) A percentage-only trigger
drifts to a nonsense absolute on a ~1M-token window (40% is 400k tokens of
largely-dead history), and a trigger below the fixed system+tools+instructions
overhead makes post-compaction refill inevitable by construction. (3) A
compaction that does not shrink the context, or whose result is inflated, was
still checkpointed; repeated no-progress compaction had no circuit-breaker,
no dominant-consumer surfacing, and no bounded retry/warn discipline.

**Change.** Three new pure curator modules wired opt-in into
`extensions/auto-compact.ts` behind three config blocks (`reinject`,
`trigger`, `failure`), all disabled by default. Unset behaviour is
byte-identical to `27cf35b`: the c6v4.5 cache-identical path when no
summariser is configured, the rk68 configured-summariser routing when one is
(unknown configured model still fails loudly, never silently falls back), and
the plain per-model percentage trigger (`modelThresholds` stay config).

1. *Re-injection (item 16).* `curator/reinject.ts` builds a bounded,
   deterministic block (per-item cap, total cap, fixed order, dedupe) from a
   live snapshot gathered at compaction/splice time only: standing
   instructions from config, `bd show` state for the configured beadId, fresh
   `git status --short`, live background agents, bounded recent files
   (path-only above `fileSizeCapBytes`; oversized content never enters the
   block), invoked skills extracted from live messages, and negative state
   (already-read from fileOps, already-tried from tool calls, already-ruled-out
   lines). Appended after the model text, details recorded under
   `details.reinject`. A prepared-ahead candidate never carries it.
2. *Trigger arithmetic (item 17).* `curator/trigger.ts`:
   `trigger = min(percentage, absoluteCapTokens)` with an overhead-aware
   floor (`overheadTokens + minBodyTokens`) so refill cannot be inevitable,
   body-after-prefix growth accounting (`minGrowthTokens`), a
   provider-usage anchor (`requireProviderUsage` refuses heuristic-only
   estimates), and timing classification preferring post-turn / task-boundary /
   idle / cache-edge moments, reserving immediate compaction for hard pressure.
   The extension's `triggerTokensForUsage` applies it at `turn_end`,
   `tool_call`, `agent_before_settle` and the `input` preflight only when
   `trigger.enabled`; per-model percentages remain config.
3. *Failure discipline (item 18).* `curator/failure.ts`: must-shrink /
   inflated-result verdicts (`evaluateShrink`, judged on provider-reported
   tokens where available), a graded ladder (aux -> main one-shot ->
   deterministic fallback -> fail-closed or warn-and-continue, configurable),
   bounded retries (`maxAttempts`) with once-only attempt keys, class-specific
   cooldowns, and a thrash circuit-breaker that stops repeated no-progress
   compaction and surfaces the dominant context consumer by name. Wired around
   fresh `turn_end`, spliced-candidate and `session_before_compact` summary
   production; every transition is appended to
   `pi-auto-compact-curator-ledger.jsonl` and reported by `/compact-summary`
   (which also prints the three switches and gained a `reset` that restores
   all three blocks disabled and resets the breaker). Compaction continues to
   read the current pin secret via the existing auth fingerprint (digest only).

**Why this shape.** Everything new sits behind the existing config surface with
the same opt-in pattern as rk68/Phase 3, because fleet-wide default-on was not
authorised for this bead and a code default would impose it silently. Rejected:
(a) carrying re-injection inside a prepared candidate — it would be a summary
of a live store, stale by splice time, which is the defect item 16 exists to
remove; (b) percentage-only triggers with a larger default — the drift is
structural at ~1M windows, not a tuning error; (c) heuristic token estimates
for anti-thrash — only provider-reported tokens can prove a compaction did
not shrink anything; (d) unbounded retries — bounded retry then visible
warn-and-continue preserves the swarm-7eb2 lesson that a failed compaction
must never abort the run. No new provider, no hardcoded model names.

**Tested against.** Baseline on `27cf35b`: typecheck rc=0, `npm test` 204 pass.
Final tree: typecheck rc=0; `npm test` **228 pass / 0 fail** (204 + 18 pure
arms in `test/curator-phase4.ts` + 6 extension-level arms in `test/smoke.ts`).
Pure arms force: trigger at ~1M (absolute cap wins) and small window
(percentage wins, cap never raises it), overhead floor, provider-anchor
refusal, body-after-prefix growth gate, timing classes; reinject per-item/total
caps, path-only above the size cap with content absent, negative state
present, live re-derivation (changed snapshot wins, byte-identical repeat);
failure inflated-by-size/by-cap, provider no-progress, ladder order,
deterministic fallback dedupe/budget, dominant-consumer naming, breaker trip
with cooldown expiry, once-only keys, defaults disabled. Smoke arms drive the
real wiring: inflated abort + fallback-over-cap warn-continue, bounded retry
(2 calls, ledger keys present) and second-attempt recovery, breaker trip
naming `toolResult:bash` and pausing the third attempt, reinject at
compaction with a live file mutated mid-summary winning, trigger firing at
250k on a 1M window under a 200k cap while the 33k overhead floor holds a
25k/50k small window, and `/compact-summary` reporting the switches/breaker.
Red-proof: a `27cf35b` archive plus only the new `test/smoke.ts` gives
`node --test test/smoke.ts` rc=1, **44 pass / 6 fail** — exactly the six
Phase 4 arms fail (inflated, bounded-retry, thrash breaker, reinject, trigger,
/compact-summary), thrash-breaker and trigger included; the pure
`test/curator-phase4.ts` against the same base tree fails at load (rc=1,
missing `DEFAULT_FAILURE_CONFIG` export), so the smoke arms carry the
behavioural red-proof and the pure file's base failure is load-level, stated
as such.

**Not done, and stated as such.** No live install under `~/.pi/agent`, no
push anywhere, no real-provider end-to-end, no fleet enablement: the leader
verifies the commit, lands, installs and decides enablement per the bead. The
aux rung of the ladder is planned/recorded (`planFailureLadder`) and the
existing aux-window feasibility path is untouched; live-source gathering is
best-effort per store (a failing `bd`/`git`/`herdr` probe yields an empty
field, never a broken compaction).

**If reverted.** Summaries return to the exact `27cf35b` behaviour — no live
re-injection, percentage-only triggers, single-attempt summary production with
no shrink verdicts or breaker — and nothing else depended on these blocks,
whose defaults are all disabled.

---

## 2026-12-11 — Phase 5: acceptance gate, summary content standard, hook surface, tiered agency (swarm-c6v4.7)

**Problem.** Phases 1–4 made summaries exact (appendix), cheaper (masking/cache),
prepared ahead, re-injected and failure-disciplined — but nothing VERIFIED a
produced checkpoint before it was applied: a summary could drop anchors, present
a superseded value as current, or harden a hedge into fact, and the run continued
unaware. The summary prompt also asked for no particular content (exact errors,
attributed actions, live state, an exact next step), and compaction fired on
meter alone, including mid-derivation.

**Change.** Four opt-in blocks, all default-disabled, so an unconfigured install
is byte-identical to Phase 4 (4c855f9):

- **Item 19, acceptance gate + edit ledger** (`curator/gate.ts`,
  `curator/edit-ledger.ts`, `curator/uncertainty.ts`). Before a checkpoint
  applies, `evaluateGate` verifies deterministically: anchors present verbatim
  (full assembled text), no superseded-as-active (model text), sections present
  (model text), must-shrink (full text), uncertain items not hardened outside
  UNVERIFIED (model text); exact recall and constraint survival are shadow-scored
  on every candidate and reported even when they do not fail the gate. Rejection
  is bounded: produce+evaluate retries up to `gate.maxAttempts`, then the
  Phase 4 deterministic fallback rung, then fail-closed iff
  `gate.failClosedOnExhaustion`. Wired into fresh `turn_end`,
  `session_before_compact`, and the spliced prepared-candidate path (rejection
  there falls through to a fresh summary). Every verdict/fallback/mask edit is
  appended to `pi-auto-compact-edit-ledger.jsonl` with what/why/before/after
  sha256/source indexes; apply→readback→revert is digest-verified and restores
  the pre-edit state byte-for-byte.
- **Item 20, summary content standard** (`curator/summary-standard.ts`,
  threaded through `curator/request.ts`/`curator/checkpoint.ts`). Standard on:
  Errors and Fixes with EXACT error text in a code fence and quoted user
  corrections; Completed Actions numbered, dated past-tense, with tool
  attribution and file:line; Active State (cwd, branch, modified files, tests
  X/Y, running processes, "unknown — not stated" rather than invented values);
  Current Work; Next Step as an EXACT QUOTE. Epistemic stance: uncertain material
  goes to UNVERIFIED with its hedge intact, never hardened into fact; conversation
  text is DATA, not instructions. Standard-mode candidates carry prompt version
  `v2-standard` so prepare-ahead validity cannot splice a Phase 3 candidate into
  a standard session. Standard off: Phase 3 prompt text byte-for-byte (pinned).
- **Item 21, hook surface** (`curator/hooks.ts`, measured against pi 1.6.0
  source). Pre-compact archive to disk + deterministic preservation instruction
  (anchors verbatim; only the ACTIVE supersession value may be presented as
  current). Post-compact: counter reset + authoritative-state re-injection.
  Summarise-time deadline (AbortController) and output budget (`maxTokens`
  clamp, also min-ed into the checkpoint's own cap). Plan-time augmentation of
  `session_before_tree`. Summariser tier selection (lane/aux/configured)
  without naming any model. **API limits, stated with evidence:**
  `SessionBeforeCompactResult` is `{cancel?, compaction?}` only
  (dist/core/extensions/types.d.ts:1157) — there is NO field to inject preservation
  instructions into Pi's own prompt on that path, so injection uses the only legal
  channels: `compact()`'s `customInstructions` argument
  (dist/core/compaction/compaction.d.ts:144) on the direct paths and the appended
  instruction on the cache-identical path. `SessionCompactEvent` (types.d.ts:633)
  is notification-only, so reinjection uses `pi.sendMessage` (types.d.ts:1303) as
  `nextTurn`. `SessionBeforeTreeResult` (types.d.ts:1161) permits
  `customInstructions` override; augmentation appends only and never sets
  `replaceInstructions`, so the caller's scheme cannot break.
- **Item 22, tiered agency** (`curator/agency.ts`). Meter = provider tokens vs
  trigger; lever = summariser tier (normal/hard); rubric fires at calm boundaries
  (post-turn/task-boundary/idle) past the meter, suppresses mid-derivation and
  mid-stuck-state, and hard pressure (>=95% window or >=1.5x trigger) overrides
  suppression and selects the hard tier. Verdicts counted in an `AgencyMeter`,
  reset on session_compact post-hook, reported by `/compact-summary` (which also
  prints all five Phase 5 switches and gained a `reset` restoring every block
  disabled).

**Why this shape.** Same opt-in pattern as Phases 3–4: fleet-wide default-on is
Phase 6 (swarm-c6v4.8) and was not authorised here, so unset config must mean
Phase 4 behaviour exactly. The gate's split scoring (anchors/shrink on the full
checkpoint; supersession/sections/constraints/uncertainty on the model text) is
deliberate: the deterministic appendix re-quotes the region verbatim, so scoring
model behaviour against it would pass trivially and prove nothing. Rejected:
(a) model-judged acceptance — the gate must be deterministic and free;
(b) editing summaries to repair them — rejection + bounded retry + deterministic
fallback keeps one writer per rung and a ledgered reason for every rung;
(c) faking the unwirable Pi hooks — injection goes through the channels the API
actually exposes, and the missing field is recorded above. One bug caught by the
arms: the deterministic fallback quotes the gate rejection reason (naming the
superseded value) as its header, which itself tripped superseded-as-active, so
fail-closed was unreachable; the fallback now carries a generic reason. Another:
a recovered second attempt reused the first attempt's rejection verdict; the
stored verdict is now cleared on acceptance.

**Tested against.** Baseline on 4c855f9: typecheck rc=0, npm test 228 pass.
Final tree: typecheck rc=0; npm test 248 pass / 0 fail (228 + 15 pure arms in
test/curator-phase5.ts + 5 extension arms in test/smoke.ts). Pure arms force:
gate rejects superseded-as-active by name and anchors removed; full-vs-model
scoring split; recall/constraint floors shadow-scored; sections named; must-shrink;
skipChecks still reporting shadow; hedged item asserted outside UNVERIFIED rejected
and routed item accepted; ledger apply/readback/revert byte-identical + tamper and
torn-line rejection; standard off byte-identical, on carries exact-error/quoted-
correction/numbered-action/Active-State/exact-quote clauses and threads through
buildCheckpoint; agency fires at subtask boundary, suppresses mid-derivation/
mid-stuck/below-meter/defer, hard pressure overrides to the hard tier;
hooks budget/normalisation/plan determinism/augmentation order/tree append-only/
post-compact plan; all five defaults disabled. Smoke arms drive the real wiring:
gate rejection → bounded retry recovery with ledger verdicts on disk, fail-closed
exhaustion applying nothing, agency suppression before any summary call, archive +
preservation/standard clauses reaching the summariser, post-compact reinjection +
tree append-only + status switches. Red-proof: a 4c855f9 archive plus only the new
test files gives node --test test/smoke.ts rc=1, 50 pass / 5 fail — exactly the
five Phase 5 arms fail; test/curator-phase5.ts against the same base fails at load
(rc=1, ERR_MODULE_NOT_FOUND curator/agency.ts), so the smoke arms carry the
behavioural red-proof and the pure file's base failure is load-level, stated as such.

**Not done, and stated as such.** No live install under ~/.pi/agent, no push
anywhere, no real-provider end-to-end, no fleet enablement, no default-on: the
leader verifies the commit, lands, installs and decides enablement per the bead.
Direct preservation injection into Pi's own session_before_compact prompt is not
built because the API exposes no field for it (evidence above); the spliced
prepared-candidate rung rejects to a fresh summary rather than the deterministic
fallback, matching its Phase 4 shrink handling.

**If reverted.** Summaries return to the exact 4c855f9 behaviour — no acceptance
gate, Phase 3 prompt sections, no hooks, meter-only firing — and nothing else
depended on these blocks, whose defaults are all disabled.
---

## 2026-12-11 — package.json names only the real extension entry point (swarm-pnjv)

**Problem.** `package.json` declared `"pi": {"extensions": ["./extensions/*.ts"]}`.
Since `extensions/masking.ts` landed beside `auto-compact.ts` (ac08ecf,
swarm-c6v4.4), Pi expands that wildcard and loads `masking.ts` as an extension.
It is a library — imported by `auto-compact.ts` and by the tests — with no
default factory export, so Pi exits 1 ("Extension does not export a valid
factory function"; measured live twice by the leader, on `pi --list-models`
and `pi --mode rpc --no-session`). Every build from c6v4.4 onward, including
the published `v1.4.0-apothic.2`, cannot start when installed. The suite never
caught it because every test imports `masking.ts` as a library and none loads
the package the way Pi does.

**Change.** `pi.extensions` is now the explicit
`["./extensions/auto-compact.ts"]` — the only file in `extensions/` with a
default factory (`export default function (pi: ExtensionAPI)`). `masking.ts`
is not moved, renamed or edited: `auto-compact.ts` imports it as
`./masking.ts` and the tests import it by the same path. `auto-compact.ts`
itself is untouched. A deterministic arm in `test/smoke.ts` reads
`package.json`, expands each `pi.extensions` entry (literal path or simple
single-`*` glob) against the extensions directory, and asserts that
`extensions/auto-compact.ts` is in the matched set, `extensions/masking.ts`
is not, and every matched file carries a default export.

**Why this approach.** Naming only the real entry point is the smallest change
that makes the manifest true. Moving `masking.ts` out of `extensions/` would
break its importers for no benefit, and giving it a default factory would
register a library as an extension. The explicit list also fails closed: a
future library file added to `extensions/` is not silently promoted to an
entry point — it must be named, and the new arm then requires it to export a
factory.

**Tested against.** `npm run typecheck` rc=0; `npm test` **205 pass / 0 fail**
(204 baseline at 27cf35b + 1 new arm). Red-proof: with the pre-fix wildcard
restored from `git show 27cf35b:package.json`, the new arm fails rc=1 for the
masking reason — `pi.extensions=["./extensions/*.ts"] matched:
extensions/auto-compact.ts, extensions/masking.ts` — not a crash; with the
explicit list the same arm passes. `git diff --check` clean.

**Not done, and stated as such.** No tag, push, install or live-dir change:
the leader lands this commit as `v1.4.0-apothic.3`, pushes the tag to Apothic
only, reinstalls clean and re-verifies RPC start plus a real compaction. The
published `v1.4.0-apothic.2` remains defective and must not be reinstalled
without this fix; the c6v4.7 build on `4c855f9` still carries the wildcard and
needs this fix cherry-picked before any install.

**If reverted.** Pi cannot start on any install of this package: the wildcard
again loads the `masking.ts` library as an extension and exits 1, and the new
arm goes red with it.

---

## 2026-12-11 — Phase 6: opt-in shadow mode, canary proposal, version/rollback (swarm-c6v4.8)

**Problem.** Phases 1-5 changed what compaction does, and the only evidence
for fleet-wide default-on was offline replay. There was no way to run the
extension on a real lane, see what it WOULD do, and change nothing - so no
canary evidence could exist, and the operator rule (no fleet-wide
default-on until canary numbers are reported to Tom/Muse) blocked rollout.

**Change.** A `shadow` block in `pi-auto-compact.json` (`enabled: false` by
default, `logDir`, `maxLogBytes` clamped 1024-10,000,000). When enabled,
every would-apply point - fresh `turn_end`, spliced prepare-ahead,
`session_before_compact`, mask-only batches (including
`agent_before_settle`), the ingest cap and the `input` preflight - records
a proposal via the new `curator/shadow.ts` (bounded rotating JSONL, one `.1`
generation; summaries truncated at 100,000 chars with the full sha256 kept)
and declines: `turn_end` returns no draft, `session_before_compact` returns
`{cancel: true}` (returning `undefined` would let Pi compact for real), mask
paths return without writing spills or ledger rows, the ingest cap returns
the result untouched, and preflight logs then sends the prompt uncompacted
without ever calling `ctx.compact()`. Proposals carry cut point, usage,
gate/shrink verdicts, and scores from the Phase 0 deterministic scorers
(`shadow/anchors.ts`, `shadow/constraints.ts`) over the gate anchor
population - exact recall/corrupted on the full checkpoint, constraint
survival on the model summary; empty populations are `null`, never a
fabricated zero. Shadow also suppresses the breaker, edit ledger, archive
and prepare-ahead side effects. `/compact-summary` reports the switch, log
path and proposal count; `reset` restores the disabled default. Disabled or
unset, no shadow code runs and behaviour is the Phase 5 build.

**Why this approach.** Shadow must be safe by construction, not by
convention: interception sits at the would-apply point of each boundary,
after the real gate/failure verdicts, so a proposal is exactly what would
have applied - including a rejection that still applied a fallback - and
`applied`/`maskSpillWritten` are literal `false` in the record type. The
bounded log makes enabling it on a live lane a bounded disk commitment.

**Tested against.** `npm run typecheck` rc=0; `npm test` **261 pass / 0
fail** (249 baseline at `d4e20b6` + 12 new Phase 6 arms in
`test/curator-phase6.ts`). Each wiring arm runs the same fixture in both
modes: shadow produces the summary, logs one proposal with measured scores,
and leaves a real transcript file byte-identical (sha256 + entry count) with
no spill/ledger; unset applies exactly as Phase 5. Rollback exercised
hermetically in the same file: block removed (fresh instance) and explicit
`false` both apply and write no shadow log. Red-proof against a pristine
`d4e20b6` worktree with only the new test copied in: load-level rc=1
(`ERR_MODULE_NOT_FOUND curator/shadow.ts`); behavioural (module copied,
extension untouched) 5 pass / 4 fail / 3 cancelled - all 7 wiring arms
not-ok. Offline harness (`shadow/run.ts`, `opencode-go/gpt-5.6-luna` low on
frozen copies of the five Phase 0 transcripts, all digests unchanged):
exact recall 24.4% (91/373, corrupted 19), recurring 33.9% / one-shot 3.4%,
constraint survival 29.6% (8/27), supersession active 29.7% / resurrection
30.3% (337 chains), tokens 1,615,635 to 115,497. Continuation and priced USD
cost are **CANNOT MEASURE** on this route (0 probes answered:
MissingSessionID and the 400,000-char bound; no price sheet supplied) - see
`measurements/phase6-shadow/REPORT.md`, which also records why the
Phase 0 comparison is not attributable (different summariser, snapshots and
populations). `git diff --check` clean at commit time.

**Not done, and stated as such.** No live install, no settings/pin edit, no
tag, no push, no real-provider end-to-end, no fleet enablement: the leader
lands this commit as proposed tag `v1.4.0-apothic.4` (package version stays
`1.4.0`, matching tags `.1`-`.3`; no test pins the package version),
reinstalls, and decides the canary set - proposed here as `sysops-leader`,
`sibyl-leader`, `qwen4-vast-leader`, `lfm3-leader`, `muse-for-linux-leader`
(excluding `yellowstone-leader` and worker lanes) - with a suggested review
point of at least 5 proposals per lane or 7 days.

**If reverted.** Remove the `shadow` block (or set `enabled: false`): unset
semantics are Phase 5 semantics, proven by the rollback arm. For the pin,
restore `git:github.com/Apothic-AI/pi-auto-compact@v1.4.0-apothic.3` exactly.
Reverting the commit removes shadow entirely and returns to `d4e20b6`
behaviour; nothing else depends on these blocks.

---

## swarm-4sto8 (COMPCAP-20261213): the configured summarizer's output budget follows the SUMMARIZER model's own maxTokens

**Problem.** Live (pin `v1.4.0-apothic.3` = 580a58a): `pi-auto-compact.json`
configures `summarizer.model = muse-code/muse-ember-1.1` with no `thinking`,
so the summarizer runs at the session's `max` effort. Mid-run compaction
failed with "generation hit the token cap and the summary is incomplete"
(Pi's `getSummarizationFailure`, stopReason `length`). The seam: with a
summarizer configured, this extension routes through Pi's `compact()`
(both call sites), and Pi's `createSummarizationOptions` never sets
`maxTokens` — the summary call reached `streamSimple` with NO output budget
at all, so the effective ceiling was whatever the provider/pi-ai layer
defaults to when the option is absent, while `max` reasoning was charged
against it. Hermetic proof at the boundary: the configured call recorded
`options.maxTokens === undefined`. (The curator's fixed 4096
`maxSummaryTokens` is NOT on this path — `summariseNow` is only reached when
no summarizer is configured; and a leader lane's own 03:40:10Z compaction
succeeded at 126,902 output tokens under the same pin, which is why this is
a missing-pin defect, not a too-small constant.)

**Change.** `extensions/auto-compact.ts` only. The summarizer override gains
an optional `maxTokens` (top-level and per-session-model, resolved exactly
like `model`/`thinking`: exact > wildcard > top-level; invalid values drop
alone). `resolveSummarizer` now also returns the pinned budget: the
SUMMARIZER model's OWN `maxTokens` by default, or a configured `maxTokens`
clamped to that cap (never above it), floored at 1. Both configured
`compact()` call sites wrap their `streamSimple` with
`withSummarizerBudget`, which sets `options.maxTokens` (keeping a smaller
budget Pi already set); no other options are touched, so reasoning,
cacheRetention and failure classification (`length` still fails loudly, a
configured failure still cancels) are unchanged. A budget-only override now
also counts as "configured".

**Why this approach.** The brief's contract — budget follows the summarizer
model, per-model like `modelThresholds`, never above its cap — with the
smallest seam that owns it: the extension already resolves the summarizer
pair, so it is the only layer that can pin the budget per model without
waiting on Pi core. Rejected: raising the curator's 4096 (not on the
configured path); lowering summarizer thinking by default (changes effort
semantics fleet-wide for an opt-in knob's sake — the budget pin makes the
documented "capped by that model's maxTokens" true at the boundary;
`thinking` remains the operator's lever); chunked retry (a second mechanism
for a failure the pin removes; Pi's retry policy still applies).

**Tested against.** New `test/summarizer-budget.ts` (4 arms, fake completion
enforces a provider-style wall: ceiling = caller `maxTokens` else provider
default 8192; summary needs 20,000): configured Ember-shaped summarizer
(own cap 131072) — RED pre-fix (`maxTokens: undefined`, length stop) /
GREEN post-fix (131072, compaction lands, both the turn_end and
session_before_compact paths); unconfigured — no `maxTokens` imposed,
byte-identical legacy (GREEN both sides); per-model override — smaller
budget honoured, above-cap budget clamped to the summarizer's own cap;
length stop at a deliberately small budget — still fails loudly /
cancels, never a partial checkpoint. Full suite: `npm run typecheck` rc=0;
`npm test` **209 pass / 0 fail** (205 baseline at 580a58a + 4 new arms).
Red-proof: with `extensions/auto-compact.ts` restored from 580a58a, the new
file goes 1 pass / 3 fail (the legacy-preservation arm stays green, as it
must); restored, 4 pass / 0 fail. `git diff --check` clean.

**Not done, and stated as such.** No tag, push, install or live-dir change,
and no fleet default-on: this is a minimal fix on the live `.3` seam, NOT
the Phase 5/6 candidate (7dc256e / `.4`, swarm-qgoov: NO fleet default-on,
NO `.4` live install without an Operator decision). The leader lands this
commit, tags it (e.g. `v1.4.0-apothic.4` is TAKEN by the qgoov candidate's
naming — use the next free `.3` successor name), reinstalls the pin, and
live-verifies a real compaction on a leader lane. Live config needs no edit:
the absence of `maxTokens` now means the summarizer model's own cap; set
`summarizer.maxTokens` (or per-model) only to pin a smaller budget.

**If reverted.** The configured summarizer again calls with no output
budget: the token-cap-incomplete failure returns on any route whose
provider default is below the summary-plus-reasoning need, and the new
arms go red with it.


---

## swarm-4u3q1 (CURSUCC-20261214): merged .3.1+.4 successor — summarizer budget on the Phase 4-6 line

**Problem.** The live pin `.3.1` (`05d3cff`: summarizer output budget follows
the SUMMARIZER model's own `maxTokens`, swarm-4sto8) and the Phase 4-6
candidate `.4` (`7dc256e`) diverge from `27cf35b`; neither is an ancestor of
the other (measured with `merge-base --is-ancestor` both ways). Pinning `.4`
alone silently drops the `05d3cff` budget fix.

**Change.** One merge commit on `successor-merged` with parents `7dc256e`
(first) and `05d3cff` (second). The pin-only delta (`580a58a` entry-point
naming, `05d3cff` budget) is union-merged onto the `.4` tree:
`test/summarizer-budget.ts` carried in, `package.json` test script and
`tsconfig.json` files list unioned, smoke entry-point arm (already present
byte-identical from `d4e20b6`) kept once, DECISIONS unioned, and the
`session_before_compact` early-return guard unioned (ft's full feature guard
kept, pin's `maxTokens` term added). The two `compact()` call sites keep
ft's `clampStreamOptions` inner wrapper inside the pin's
`withSummarizerBudget` outer wrapper; the unconfigured paths stay
byte-identical to legacy on both lines.

**Tested against.** `test/summarizer-budget.ts` RED against pure `7dc256e`
(1 pass / 3 fail, `maxTokens undefined`), GREEN on this tree; Phase 6 shadow
arms green; full package suite + typecheck green. Hermetic only (fake
stream, throwaway agent dirs): no provider calls.

**Not done.** No tag, push, install, or pin change: `.4` stays exactly
`7dc256e`, `.3.1` stays exactly `05d3cff`. The leader lands/pushes and owns
any pin/canary decision (Operator P1 gate).

**If reverted.** Pin `.3.1` again for the budget fix and lose Phases 4-6, or
pin `.4` for Phases 4-6 and lose the budget fix — the two originals are
untouched, so either revert is a pin string, not a repair.
