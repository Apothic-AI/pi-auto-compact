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
