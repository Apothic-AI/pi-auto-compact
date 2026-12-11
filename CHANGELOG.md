# Changelog

## Unreleased

### Added

- **Live re-injection, trigger arithmetic and failure discipline (Phase 4, opt-in).** Three new config blocks (`reinject`, `trigger`, `failure`), all disabled by default and byte-identical to Phase 3 + rk68 when unset. Live facts (standing instructions, bead/goal state, git status, background agents, bounded recent files, invoked skills, and negative state: already-read / already-tried / already-ruled-out) are re-derived at compaction time under per-item and total caps — recent files above the size cap are path-only — never summarised from history. The trigger becomes `min(percentage, absolute token cap)` with an overhead-aware floor and body-after-prefix growth accounting, judged on provider-reported usage and preferring post-turn/task-boundary/idle/cache-edge timing. Failures follow a graded ladder (aux -> main -> deterministic fallback -> fail-closed or warn-and-continue) with bounded retries, must-shrink/inflated-result aborts, a thrash circuit-breaker that names the dominant consumer, class-specific cooldowns, once-only attempt keys and a durable curator ledger (`pi-auto-compact-curator-ledger.jsonl`). See `## Phase 4` in README.md.
- **Cache-identical summaries (Phase 3).** The summarisation call now sends the UNCHANGED live request — same system message, tool declarations and history — with one appended instruction, instead of a serialised transcript with `cacheRetention: "none"` and a separate summarisation system prompt. Tools stay present but execution is denied (`toolChoice: "none"`; a response containing a tool call is refused, not checkpointed). Reasoning stays at the lane's exact level because `reasoning_effort` changes cache buckets. The Phase 3 measurement reported 97.69% cache hit for this shape against 98.12% for a repeat continuation; `test/curator-request.ts` pins the structural prefix property.
- **Prepare-ahead (opt-in).** Within `prepareAhead.marginPercent` below the trigger, the next summary is produced in the background from a COPY of the request; at the boundary it is spliced only if session generation, model/thinking level, prompt version, auth/pin fingerprint, exact prefix, UID coverage, cut legality and candidate age all still hold. Otherwise it is discarded with a named reason and a synchronous summary is made. The discard budget is explicit (`maxDiscarded`) and the realised cost is durable in `pi-auto-compact-prepare-ledger.jsonl` and reported by `/compact-summary` (tokens, USD when the provider reports it, wasted fraction, reasons).
- **Summariser identity by measurement.** `summariser.mode: "lane"|"aux"` with a config-generic `summariser.aux: { provider, model, reasoning }`. The choice is recorded in `measurements/phase3-summariser/`, applying the pre-registered cheapest-within-noise rule over exact-recall, constraint-survival and paired-continuation scores. Both recorded runs selected deterministic-first (primary exact recall 66.7% vs lane 24.2% vs aux 16.4%, constraint population 0/0; constraint-rich supplement exact 81.5% vs 42.6% vs 22.1% and constraint survival 80.0% vs 50.0% vs 15.0%). The cost harness now sheet-prices usage a provider does not bill and labels the source; NOT PRICED means no price was available, never free.
- **AUX FEASIBILITY.** A smaller aux window lowers the live trigger to the largest percentage that fits (with `windowHeadroomTokens` reserved), and a call that still does not fit falls back to the lane model with a telemetry count. No middle record is sampled or dropped; coverage is 1 by construction.
- `shadow/measure-summariser.ts` measures the three configurations on recorded transcripts with zero application and a before/after transcript digest.
- **Batched tool-result masking (Phase 2).** Before summarising, a boundary may replace aged tool results with typed stubs (bash: command + exit + line count; read: path + offset; generic; duplicate; superseded-read; retired image), spilling the exact original bytes to a content-addressed file the stub names. It runs in ONE batch at a compaction or idle boundary, never per turn: a mask moves the prompt prefix, so per-turn clearing would pay a full-price resend every turn and dwarf the saving. Off by default; see `## Batched masking`.
- Masking protections: recent-tail window, protected tool categories, an unanswered (in-flight) tool round left verbatim, and tool-call ARGUMENTS never rewritten. Tool-call/result PAIRING is preserved by construction (`context_edit` replaces content and never omits an entry) and proven by `validatePairing`.
- Minimum-yield gate (`clearAtLeastTokens`, `runwayTokens`, `maxBreakEvenTurns`, and a configurable `realisedCacheDiscount`), plus a spacing guard (`minTurnsBetweenBatches`) that PREVENTS the per-turn shape. `detectPerTurnFiring` reads the mask ledger and reports it if prevention is ever lost.
- `/compact-mask` prints the effective config and the per-turn verdict; `on|off`, `<key> <value>` and `reset` edit it.
- Ingestion-time cap (`ingestCapBytes`, off by default): truncates an oversized tool result ON THE WAY IN, before it is ever part of a sent prefix, spilling the full output. Separate mechanism from masking, with a separate failure mode.
- `shadow/measure-masking.ts` measures the cost delta on the Phase 0 population with **zero** provider calls.
- Fully configuration-driven threshold precedence: exact provider/model key (or model id), then configured wildcard pattern (most-specific match wins), then generic global fallback (78%). Model rules can be edited in JSON or with `/compact-threshold model <key-or-pattern> <percent|reset>`; applies consistently to preflight, between-tool-batch compaction, and status reporting. Example `"*/gpt-*": 40` is a config value only; no model-family default or branch exists in source.
- Deterministic exactness layer appended to every checkpoint: an anchor index of byte-identical exact values (bead ids, SHAs, branches, paths, ports, PR/issue numbers, keyed numbers and quotas, error strings, URLs) with per-category caps and counted drops; a verbatim instruction ledger of real operator/leader messages (newest first, elisions counted, synthetic rows excluded); supersedes chains resolved per hop with the ACTIVE value first and every older value tagged SUPERSEDED; a context-recovery footer with the transcript pointer and a search instruction; and handoff guards (reference-only, latest-user-wins, reverse-signals, memory-authoritative, tools-active). Zero model calls, one cache break per compaction. Applies to the extension's `turn_end` boundary compaction and to Pi's own `/compact`/threshold/overflow path via `session_before_compact`. Configurable under `exactness` in `pi-auto-compact.json`.
- **Configurable summarizer model + reasoning effort (opt-in).** `summarizer.model` / `summarizer.thinking` in `pi-auto-compact.json` (plus per-session-model `modelOverrides` resolved like `modelThresholds`) choose the model and effort that write compaction summaries on both the `turn_end` path and Pi's own `/compact`/threshold/overflow paths, instead of always the session model at the session thinking level — Pi caps the summary at the summarising model's `maxTokens`, so a lane on a small-output model otherwise hits "generation hit the token cap" on every compaction. Manageable via `/compact-threshold summarizer`. Unconfigured, behaviour is byte-identical to before. An unknown configured model fails loudly naming the value. See `## Summarizer model & reasoning effort (opt-in)`.

- Align uses the effective percentage to derive Pi's per-model `reserveTokens` only when explicitly enabled; it continues to leave explicit user-owned reserves untouched. No installer, live setting, or deployment behavior is changed by this source-only feature.

### Policy note

- Example policy arithmetic only: a configured 40% rule on a 1,050,000-token model window triggers at 420,000; the deployed explicit 500,000-token target is 47.62%. These remain separate policies; live settings are unchanged.

## [1.4.0] - 2026-11-23

### Added

- Automatic mid-run compaction via Pi's actionable `turn_end` boundary (`CompactionEntryDraft`): when context usage reaches the configured threshold during a multi-turn tool run, the extension summarizes earlier history between completed tool batches and seamlessly continues the run without aborting or requiring `settings.json` alignment.
- Argument autocomplete (`getArgumentCompletions`) for `/compact-threshold` (`align on`, `align off`, `reset`).

### Changed

- Updated `tool_call` status reporting and `align on|off` notices to reflect native mid-run compaction at the configured threshold after each completed tool batch.
- Updated `describePiTrigger` to respect `compaction.enabled: false` and fall back to `ctx.getContextUsage().contextWindow` for virtual models.
- Aligned typecheck and SDK integration test baseline with `@earendil-works/pi-coding-agent` 1.6.0.

### Fixed

- Preserved cumulative `readFiles` / `modifiedFiles` tracking across consecutive mid-run boundary compactions (`fromHook: true`).
- Guarded `prepareBoundaryCompaction` against picking ephemeral preview IDs from earlier `turn_end` drafts as `firstKeptEntryId`, and captured `ctx.signal` before `await compact()` so stale session replacement cannot throw during `turn_end`.
- `clearPiAlignment()` (`align off` / `reset`) now deletes only `reserveTokens` from `compaction.modelOverrides[key]` so user-configured `keepRecentTokens` settings are preserved.
- `session_compact` and `tool_call` (when usage becomes unknown) now clear stale warning status lines from the footer.
- `/compact-threshold reset` now reminds the user to run `/reload` when aligned `settings.json` entries were removed.
- Fixed outdated documentation claiming `reserveTokens` raises the summary token cap (`0.8 × reserveTokens` only applied prior to Pi 1.4.0; Pi 1.4.0+ uses the model's output limit).

## [1.3.1] - 2026-10-04

- Previous release aligned with Pi 0.99.x–1.0.x with opt-in `align on|off`, `tool_call` status reporting, and `input` preflight compaction.
