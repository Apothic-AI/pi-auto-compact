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
