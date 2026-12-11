# pi-auto-compact

A minimal Pi extension that automatically compacts the conversation at a configurable percentage of the current model's context window — both **before sending a prompt** (`input` preflight) and **between tool batches during a run** (`turn_end` boundary) — and reports context pressure **before every tool call**.

Compaction reuses Pi's built-in compaction machinery (`ctx.compact()` on idle `input`, `compact()` + `CompactionEntryDraft` on `turn_end`), while Pi's own automatic compaction and overflow recovery remain active as the final safety net.

Requires `@earendil-works/pi-coding-agent >= 0.99.0` on Node 22.19+ (typechecked and SDK scheduling tested against pi 1.6.0).

## Install

```bash
pi install npm:pi-auto-compact
```

Or install directly from GitHub:

```bash
pi install git:github.com/Chasen-Liao/pi-auto-compact
```

## Configuration

The generic fallback threshold is **78% used**, preserving existing behavior. All model-specific policies are configured in `~/.pi/agent/pi-auto-compact.json`; there is no model-family branch or model-specific default in code. Resolution is exact `provider/model` key, then matching configured wildcard pattern, then global `threshold`. If multiple wildcards match, the most-specific (fewest `*`, longest literal text) wins; ties use config insertion order.

```json
{
  "threshold": 78,
  "modelThresholds": {
    "*/gpt-*": 40,
    "subrouter-gpt/gpt-6.2-sol": 47.62
  }
}
```

Here `*/gpt-*` makes the 40% value a config policy, while the exact key preserves the distinct 47.62% (500,001-token trigger on a 1,050,000-token window) policy. A 40% rule would trigger at 420,000. Edit the config map to add/change any model policy; `/compact-threshold model <key-or-pattern> <percent|reset>` edits any rule, and `/compact-threshold <percent>` changes the global fallback. Threshold values accept 30–98. The feature does not silently enable or change Pi settings. `/compact-threshold align on` remains an explicit opt-in to write Pi's mid-tool-loop `reserveTokens`; user-owned reserves are preserved. Show effective settings and match count with `/compact-threshold`.

Reset to the default generic 78% (and remove extension-managed Pi settings alignment):

```text
/compact-threshold reset
```

The threshold is calculated against the active model's context window, so the same percentage works across models with different window sizes. It is re-read before every prompt, turn, and tool call, so config changes apply without restarting the session.

## Mid-run (between tool calls) compaction

During a multi-turn agent run, context grows as tool calls execute. The extension handles this automatically **between completed tool batches**:

- **Automatic `turn_end` compaction (always on)**: when a turn completes with pending continuation (`toolResults`, queued steering/follow-up messages, or another extension's continuation request) and context usage has reached the configured threshold, the extension summarizes earlier turns via `compact()` and returns a `CompactionEntryDraft` through Pi's actionable `turn_end` boundary. Pi appends the compaction entry, rebuilds context with the summary plus recent turns (`keepRecentTokens`), and **continues the next model request seamlessly** without aborting the run or modifying `~/.pi/agent/settings.json`.
- **The `tool_call` status check (always on)**: before every tool call, if usage is at or above the threshold, the footer shows `context XX% · compacting after this tool batch`. This check never blocks a tool and never calls `ctx.compact()` (which aborts active runs).
- **Optional Pi threshold alignment (`align on|off`)**: if you also want Pi's built-in mid-tool-loop check and `settings.json` per-model reserve to match the effective threshold, `/compact-threshold align on` writes `compaction.modelOverrides["<provider>/<model>"].reserveTokens` using exact-model > configured wildcard > global fallback (run `/reload` afterwards to apply). `align off` removes only the exact `reserveTokens` keys written by this extension, leaving other user-owned settings untouched.

```text
/compact-threshold align on     # optional: also align Pi's settings.json reserve
/reload                         # let pi re-read its settings
/compact-threshold align off    # remove extension-managed reserveTokens
```

Alignment is **off by default** and is no longer required for mid-run compaction at your configured threshold.
## Summarizer model & reasoning effort (opt-in)

By default every summary is written by the **session model at the session's
current thinking level**. Pi caps the summary at that model's output limit
(`maxTokens`), so a lane on a small-output model fails every compaction with
"generation hit the token cap". Configure a different summarizer in
`pi-auto-compact.json` — it applies to both the mid-run `turn_end` path and
Pi's own `/compact` / threshold / overflow paths (via
`session_before_compact`):

```json
{
  "summarizer": {
    "model": "provider/model-id",
    "thinking": "low"
  }
}
```

- `model` is a `provider/model` key. A bare model id is also accepted: it is
  resolved against the session model's provider first, then by unique id
  across the registry. An **unknown model fails loudly**, naming the
  configured value — it never silently falls back to the session model, which
  would hide the typo behind the very token-cap failure this setting fixes.
- `thinking` is a Pi thinking level (`off`, `minimal`, `low`, `medium`,
  `high`, `xhigh`, `max`). Absent or invalid, the session's current level
  is used; an invalid value is dropped alone rather than replaced with an
  effort nobody chose.
- Per-session-model overrides resolve exactly like `modelThresholds`
  (exact `provider/model`, then exact id, then the most-specific `*`
  wildcard, then the top-level fields above):

```json
{
  "summarizer": {
    "model": "provider/default-summarizer",
    "thinking": "low",
    "modelOverrides": {
      "qwen/qwen4-worker": { "model": "provider/big-output-model", "thinking": "off" },
      "*/gpt-*": { "thinking": "minimal" }
    }
  }
}
```

Manage it without editing JSON:

```text
/compact-threshold summarizer                              # show effective summarizer
/compact-threshold summarizer provider/model low           # set model + thinking
/compact-threshold summarizer reset                        # clear (session model again)
/compact-threshold                                         # also reports the summarizer
```

With nothing configured, behaviour is byte-identical to before this setting
existed. It is opt-in only — no fleet-wide default is imposed by code.


The boundary is a **completed tool batch**, not each individual tool call:

- Sibling tool calls emitted in a single assistant response finish before compaction runs.
- Nested calls inside a single `codemode` script do not create separate compaction boundaries; split long scripts into top-level batches when you need checkpoints.
- If a single turn itself is smaller than `keepRecentTokens` with no earlier history to summarize, or if mid-run summarization fails, the extension warns and lets the run continue rather than aborting active work.

> **Note on `reserveTokens` and summary length**: Starting in Pi 1.4.0, `compaction.reserveTokens` only controls when Pi's built-in compaction triggers; summary requests use the model's output limit (`maxTokens`). (`0.8 × reserveTokens` only applied to Pi versions earlier than 1.4.0.)

## Deterministic exactness appendix

Every checkpoint this extension writes gets a machine-extracted appendix after the
model's summary. It costs no model call — it is extracted in code from the messages
the compaction is about to discard — and it rides the same prompt-prefix rewrite as
the summary, so it adds no extra cache break.

- **Exact values**, copied byte-for-byte and never paraphrased: bead ids, commit
  SHAs, branch names, file paths, ports, PR/issue numbers, keyed numbers and
  quotas/limits, error strings, URLs. Ranked by frequency then recency, capped per
  category, cut to a total budget. A value that does not fit is dropped and
  COUNTED (category and reason); nothing is truncated mid-token.
- **Verbatim instructions** — real operator/leader messages from the compacted
  region, newest first, byte-identical with every elided middle counted. Injected
  context and other synthetic rows are excluded.
- **Supersedes chains** — for a pin/port/quota/decision that changed, the ACTIVE
  value plus every earlier value tagged `SUPERSEDED` with its sequence and the
  timestamp that carried it. A superseded value is never listed as a current exact
  value.
- **Context recovery** — the transcript path, the first kept entry id, and
  `grep -F -- '<exact string>' <transcript>`; the originals stay append-only
  because a checkpoint is a projection, not a deletion.
- **Handoff guards** — reference-only, latest user message wins, reverse signals
  (`stop` / `never mind`) kill in-flight work, persistent memory and project
  instructions are authoritative over the summary, and all tools remain fully
  active.

It is applied both to this extension's mid-run `turn_end` compaction and to Pi's own
`/compact`, threshold and overflow paths (via `session_before_compact`, for the
single model call Pi would have made anyway).

Configure it under `exactness` in `pi-auto-compact.json`:

```json
{
  "exactness": {
    "enabled": true,
    "anchorBudget": 120,
    "ledgerBudgetChars": 6000,
    "supersedes": true
  }
}
```

Limits, because they bound what the appendix can promise: chains are detected only
from literal forms (`key: value`, JSON, `--flag value`), so a fact change stated
only in prose is not tracked; the layer reads the raw messages while the shadow
harness scores Pi's serialisation (which truncates tool results), so a harness
recall number is a floor. The appendix is deterministic — identical input yields
identical bytes and an identical anchor-section digest — and that digest is recorded
in the compaction entry's `details.exactness`.

## Behavior

- **Preflight trigger (`input`)**: when you submit a prompt while the agent is idle, the extension estimates `current context + your input` (using Pi's own token estimator). At or above the threshold, it runs `ctx.compact()` once before sending the prompt, so long inputs never interrupt a running tool chain.
- **Failure policy**:
  - Preflight (`input`): if compaction fails, the prompt is **not sent** (fail-closed; recall it from the editor history and resubmit) and an error is shown. Exception: `"Nothing to compact"` / `"Already compacted"` mean the context is already minimal, so the prompt is sent anyway.
  - Mid-run (`turn_end`): if summarization fails, a warning is shown and the run continues without compaction so active tool work is not lost.
- **Status**: the footer shows a warning when context is past the threshold at turn end without continuation (`compact before next prompt`), while preflight or mid-run compaction is running, and clears automatically once compaction completes (`session_compact`) or usage drops below threshold.
- **Not preflighted in `input`**: messages queued during an active run (`steer`/`followUp`), slash commands handled before `input`, and content injected later by `/skill:` or `/template` expansion — those are covered by mid-run `turn_end` compaction and Pi's built-in compaction.
- **Requires a known context window**: if the active model/session doesn't report one (or usage is unknown, e.g. right after a compaction), checks skip cleanly and Pi's built-in compaction covers it.
- Session switches/reloads mid-compaction are detected; stale callbacks never touch the new session's status.

## Batched masking (opt-in, off by default)

Before summarising, a boundary can replace aged tool results with **typed stubs** and spill
the exact original bytes to a content-addressed file the stub names and digests. Evidence:
OpenHands / Complexity Trap (arXiv:2508.21433) and Beyond Token Savings (arXiv:2609.32961)
find deterministic masking before summarising halves cost and matches or beats a summary.

**It runs in ONE BATCH at a compaction or idle boundary — never per turn.** A mask moves the
prompt prefix, so the next send pays full price for everything after the earliest edited
entry; per-turn clearing would pay that every turn and dwarf the saving.

Stub kinds: `bash` (command + exit + line count), `read` (path + offset), `generic`,
`duplicate` (byte-identical, newest kept), `superseded-read` (an older read a later, wider
read covered), and `image-retired` (newest kept).

```json
{
  "masking": {
    "enabled": false,
    "clearAtLeastTokens": 4096,
    "runwayTokens": 4096,
    "protectRecentTokens": 12000,
    "protectedTools": ["edit", "write"],
    "keepNewestImages": 1,
    "minMaskTokens": 512,
    "dedupIdentical": true,
    "supersedeReads": true,
    "maskSummariserInput": true,
    "ingestCapBytes": 0,
    "realisedCacheDiscount": 0.088,
    "maxBreakEvenTurns": 1,
    "minTurnsBetweenBatches": 2
  }
}
```

`/compact-mask` shows the effective config and the per-turn verdict; `on`, `off`,
`<key> <value>` and `reset` edit it.

Three settings decide whether a batch is worth taking, and all are config because they
are properties of a *route and a workload*, not of this code:

- `clearAtLeastTokens` — don't move the prefix to reclaim a trivial amount.
- `runwayTokens` — a mask that is the whole action must leave headroom below the trigger,
  or the next tool call crosses it again and the prefix moves twice for one reclaim.
- `maxBreakEvenTurns` + `realisedCacheDiscount` — the measured payback ceiling.

**`realisedCacheDiscount` must come from BILLING, never from a price sheet.** Phase 0
measured this pin charging 91.2% of the fresh price for a cached token (an 8.8% discount)
where the price sheet's `cache_ratio 0.02` implies 98%. The same batch pays back in 1.14
turns at 8.8% and 576 turns at 98%. The direction is counter-intuitive: a route with a big
cache discount pays back slowly, because each busted token loses most of its price once
while each reclaimed token saves little per turn.

**Measured cost delta** (`shadow/measure-masking.ts`, zero provider calls, Phase 0
population): masking alongside the summary saves **4.82%** of the summarisation call
($0.010440 → $0.009936), and that figure is a FLOOR — see `measurements/phase2-masking/`.

Protections: the recent tail, protected tool categories, an in-flight (unanswered) tool
round, and tool-call **arguments** are never rewritten. Tool-call/result **pairing** is
preserved by construction — a mask replaces an entry's content and never omits the entry —
and proven by `validatePairing()` on the exact message list the provider receives.
`minTurnsBetweenBatches` prevents the per-turn shape; `detectPerTurnFiring()` detects it if
prevention is ever lost.
## Cache-identical summaries (Phase 3)

Summarising used to build a fresh standalone request: a serialised transcript, a
separate summarisation system prompt, and `cacheRetention: "none"`. That is a
different prompt prefix, so the provider charged full price for the whole history
every time. Phase 3 sends the **unchanged live request** — the same system message,
the same tool declarations, the same history — with one appended user instruction:

```text
<the live request, byte for byte>
<one appended user message: "summarise the conversation above …">
```

Tools stay PRESENT in the prefix; execution is denied (`toolChoice: "none"` plus a
response containing a tool call is refused, never turned into a checkpoint). The
prefix is not serialised, tools are not emptied, and `cacheRetention` is never
forced to `none` — those are the two shapes that destroy the cache hit.

Evidence, measured rather than assumed:

- the Phase 3 measurement child (`measurements/phase3-deepseek-cache/`) sent this
  shape to DeepSeek V4.1 Flash: **97.69%** cache hit on the appended-summarise arm
  against **98.12%** for a repeat continuation on the same prefix;
- `test/curator-request.ts` pins the structural property: the summary request is the
  live message list, message for message, plus exactly one appended instruction;
- `summariser.reasoning` must stay at the lane's own level. The measurement found
  `reasoning_effort` maps into cache buckets (`low`, `medium|high|xhigh`, `max`): a
  different level misses the prefix completely.

Limits: Pi's own fallback paths (when a boundary preview does not expose the request)
use its serialised `compact()` instead, and say so. The exactness appendix still
applies to every checkpoint.

### Prepared-ahead summaries (opt-in)

Within `prepareAhead.marginPercent` below the trigger, the extension writes the next
summary in the BACKGROUND from a copy of the live request. The transcript and the
live cache are untouched. At the trigger the candidate is spliced **only** if every
validity check passes:

- session generation, model + thinking level, and summarisation prompt version;
- an auth/pin fingerprint (only its digest is kept; never the key);
- the exact request prefix is unchanged (append-only growth is allowed — the
  candidate must remain a strict prefix of the current request);
- every covered entry still exists, unchanged, before the cut;
- the cut still lands on a legal compaction point (never a tool result);
- the candidate is younger than `maxCandidateAgeMs`.

Any failure DISCARDS the candidate with a named reason, counts it against the
explicit `maxDiscarded` budget, and summarises synchronously. The realised cost is
durable in `pi-auto-compact-prepare-ledger.jsonl` and shown by `/compact-summary`:
prepared/spliced/discarded counts, discarded input/cached/output tokens, discarded
USD when the provider reports it, the wasted fraction, and the discard reasons. A
zero population is reported as "none yet", never as a zero saving.

```json
{
  "summariser": {
    "mode": "lane",
    "aux": null,
    "maxSummaryTokens": 4096,
    "toolChoiceNone": true,
    "windowHeadroomTokens": 2048
  },
  "prepareAhead": {
    "enabled": false,
    "marginPercent": 4,
    "maxDiscarded": 4,
    "minTurnsBetweenPrepares": 2,
    "maxCandidateAgeMs": 3600000,
    "timeoutMs": 180000
  }
}
```

`summariser.mode: "aux"` uses a separate provider/model/reasoning triple
(`summariser.aux: { provider, model, reasoning }`). It is config-generic: no model
name or family is special-cased. The choice between lane and aux is a recorded
measurement (`measurements/phase3-summariser/`), not a preference; the decision rule
is "cheapest configuration whose exact-recall, constraint-survival and
paired-continuation scores are not worse than the best by more than noise". Both
recorded runs selected deterministic-first: primary exact recall C 66.7% vs lane
24.2% vs aux 16.4% (constraint population 0/0 — not measured there), and the
constraint-rich supplement (60 constraints) exact C 81.5% vs lane 42.6% vs aux
22.1% with constraint survival C 80.0% vs lane 50.0% vs aux 15.0%.

**AUX FEASIBILITY.** If the aux window cannot hold the live prefix, the live trigger
is lowered to the largest percentage that fits (`windowHeadroomTokens` reserved), or
the aux is used only for calls that fit. A call that does not fit falls back to the
lane model and is counted in telemetry. No middle record is ever sampled or dropped;
coverage is 1 by construction.

**A note on masking.** The cache-identical call reads the live prefix unchanged, so
Phase 2's `maskSummariserInput` lever does not apply to it: rewriting the summariser
input would move the prefix and lose the cache hit. Masking of KEPT entries still
applies. The mask ledger records `summariserEdits: 0` rather than claiming edits the
summariser never saw.

## Phase 4: live re-injection, trigger arithmetic and failure discipline (opt-in)

Three config blocks in `pi-auto-compact.json` — `reinject`, `trigger` and
`failure` — each default to `enabled: false`. Unset, behaviour is byte-identical
to Phase 3 + rk68: the cache-identical summariser path when no summariser is
configured, the configured-summariser routing (unknown configured model fails
loudly, never silently falls back) when one is, and the plain per-model
percentage trigger. Per-model thresholds stay in `modelThresholds`; no model
name or family is special-cased or defaulted in code, and nothing is imposed
fleet-wide by a code default. `/compact-summary` prints the three switches
and the breaker state; `/compact-summary reset` restores all three blocks to
their disabled defaults.

### Live re-injection (item 16)

Anything with a live source of truth is RE-DERIVED at compaction time, never
summarised from history: standing instructions (config), bead/goal state
(`bd show` for the configured `beadId`), fresh `git status`, live background
agents, bounded recent files, and invoked skills. Negative state is part of
the snapshot — already-read, already-tried and already-ruled-out — so a
compacted lane does not re-read what it read or re-do work it ruled out. The
block is bounded and deterministic (per-item cap, total cap, fixed order,
duplicates removed); a recent file above `fileSizeCapBytes` is path-only and
its content never enters the block. A prepared-ahead candidate never carries
re-injection: the snapshot is gathered at splice/compaction time from the
stores as they are then. Standing constraints live outside compactible history
(in the config file), not inside the summary.

### Trigger arithmetic (item 17)

With `trigger.enabled`, the effective trigger is
`min(percentage threshold, absoluteCapTokens)` — on a ~1M-token window a
configured absolute cap picks the sane bound, and on a small window a large
cap never raises the trigger above the percentage. An overhead-aware floor
(`overheadTokens + minBodyTokens`) stops the fixed system+tools+instructions
cost from making post-compaction refill inevitable, and `minGrowthTokens`
accounts for body-after-prefix growth. Provider-reported usage anchors the
decision (`requireProviderUsage` refuses a heuristic-only estimate); timing
prefers post-turn / task-boundary / idle / cache-edge moments, reserving
immediate compaction for hard pressure.

### Failure discipline (item 18)

With `failure.enabled`, a summary that does not shrink the context or is
inflated is ABORTED rather than checkpointed, and the graded ladder decides
the next rung: aux -> main one-shot -> deterministic fallback -> fail-closed
or warn-and-continue-uncompacted (configurable). Retries are bounded
(`maxAttempts`) with once-only attempt keys; the thrash circuit-breaker stops
repeated no-progress compaction, cools down per failure class, and surfaces
the dominant context consumer by name. Anti-thrash is judged on
provider-reported tokens, compaction reads the current pin secret for its
auth fingerprint, and every transition is appended to
`pi-auto-compact-curator-ledger.jsonl` and reported by `/compact-summary`.

## Phase 6: shadow mode (opt-in, off by default)

With `shadow.enabled`, a compaction or mask batch that WOULD apply is
logged as a proposal to a bounded JSONL file and nothing is applied: no
compaction entry, no context edit, no spill file, no edit-ledger row. This
is the canary instrument for fleet evidence: a lane can run with shadow on
and produce the numbers a default-on decision needs without its transcript
ever changing. Unset or disabled, behaviour is exactly the Phase 5 build.

```json
{
  "shadow": { "enabled": true, "logDir": null, "maxLogBytes": 1000000 }
}
```

- `logDir` is null (the agent dir), relative (under the agent dir), or
  absolute. The file is `pi-auto-compact-shadow.jsonl`, rotating once to a
  `.1` generation at `maxLogBytes`, so disk use stays bounded at roughly
  2x the cap. Summaries over 100,000 chars are truncated in the record; the
  full sha256 is kept, so truncation is detectable.
- Each proposal carries the boundary (`turn_end`, `turn_end:spliced`,
  `session_before_compact`, mask-only, ingest cap, `input` preflight), the
  cut point, token usage, gate/failure verdicts, and scores computed with
  the Phase 0 deterministic scorers (exact-value recall and corrupted count
  on the full checkpoint; constraint survival on the model summary). An
  empty anchor/constraint population is recorded as `null` — NOT MEASURED,
  never a fabricated zero. `applied` and `maskSpillWritten` are always
  `false`.
- `session_before_compact` returns `{cancel: true}` in shadow mode:
  returning `undefined` would let Pi compact for real. The `input`
  preflight logs and sends the prompt uncompacted (it never calls
  `ctx.compact()`).
- `/compact-summary` reports the shadow switch, log path and live proposal
  count; `reset` restores the disabled default like every other block.

**Canary proposal (leader decides; nothing is enabled by shipping this):**
`sysops-leader`, `sibyl-leader`, `qwen4-vast-leader`, `lfm3-leader`,
`muse-for-linux-leader`. Excluded on purpose: `yellowstone-leader` (the
landing authority should not be its own canary) and worker lanes. Suggested
review point: at least 5 proposals per lane (or 7 days), then compare scores
against `measurements/phase6-shadow/REPORT.md`. Fleet-wide default-on
remains unauthorised until the leader reports that evidence to Tom/Muse.

**Rollback.** Remove the `shadow` block from `pi-auto-compact.json` (or set
`"enabled": false`) — no reinstall needed; unset semantics are Phase 5
semantics, proven by the rollback arm in `test/curator-phase6.ts`. For the
pin itself, revert the settings pin string to
`git:github.com/Apothic-AI/pi-auto-compact@v1.4.0-apothic.3`.

**Proposed release.** Tag `v1.4.0-apothic.4` on the landing commit
(`package.json` version stays `1.4.0`, matching tags `.1`–`.3`). Tagging,
pushing and installing are the leader's landing steps; this build does not
apply them.

## Development

```bash
npm install
npm run typecheck
npm test
pi -e .
```

`npm test` runs the mock smoke suite (`test/smoke.ts`) and real Pi SDK scheduling suite (`test/integration.ts`), using Node native TS type stripping. Both suites use temporary agent directories; the SDK suite also isolates its workspace and replaces model responses and summary generation, so it makes no network requests or changes to user settings.

The smoke suite covers threshold gating, failure classification, concurrency, session guarding, config persistence, image-prompt projection, mid-run `turn_end` boundary compaction and fallbacks, `tool_call` status reporting, `session_compact` status cleanup, threshold alignment (preserving user-owned `keepRecentTokens`), virtual-model / disabled-compaction reporting, and command argument completions. The SDK suite verifies below-threshold pass-through, automatic mid-run compaction without `align on`, sibling tool batch ordering, preflight `input` compaction, and `align on`/`align off` settings reload boundaries.

These tests verify Pi 1.6.0's runtime scheduling, not real-provider summarization quality. The last real-provider CLI end-to-end baseline remains pi 0.99.1.

## License

MIT
