# Phase 3 measurement — DeepSeek V4.1 Flash cache-identical summarisation

**Bead:** swarm-c6v4.2 (child of epic swarm-c6v4) · **Lane:** r-c6v4-deepseek · **Date:** 2026-12-08
**Model / pin:** `deepseek-v4.1-flash-1017` via provider `subrouter-deepseek-flash`
(`baseUrl https://usaeast.up.railway.app/v1`, OpenAI-compatible `/v1/chat/completions`).
Live pin confirmed, not assumed: `~/.pi/agent/settings.json` has
`defaultModel: deepseek-v4.1-flash-1017` and `enabledModels: subrouter-deepseek-flash/*`;
`~/.pi/agent/model-fallback.json` names `subrouter-deepseek-flash/deepseek-v4.1-flash-1017`
as the head of the flash chain; the pin secret
`~/.pi/agent/secrets/subrouter-deepseek-flash` (51 B, sha256 `f0ee9977…cf3318`) is
byte-identical to `~/.config/subrouter/keys/apicalypse`, and every usage row below
resolved to **provider 547 / `apicalypse`**.

---

## Verdict

```
PASS
```

Both halves of the pre-registered question hold:

1. **Compliance — yes.** Across **10** summarisation calls (population: every 2xx probe
   whose appended tail asked for a summary; unit: calls; statistic: count) the tool-call
   count was **0**. No refusal, no prose declining. Two calls that omitted the
   *"do not call any tools"* clause entirely also made **0** tool calls and returned
   complete summaries — so the textual denial is **not** required.
2. **Cache-hit — comparable to the continuation baseline.** On the same 6.4k-token
   prefix the summarisation call reported **6272** cached tokens and a plain
   continuation repeat from that prefix reported **6272** — the identical figure
   (`cached_region_identical_across_shapes: true`).

One constraint discovered, recorded because it decides the implementation:

> **`reasoning_effort` maps into three cache buckets: `{low}`, `{medium, high, xhigh}`,
> `{max}`. A summarisation call that changes bucket misses the prefix completely
> (0 cached tokens).** Phase 3 must run the summarisation call at the *same* bucket as
> the conversation it is summarising. This is a request-shape rule, not a
> refutation of the cache-identical shape.

---

## Probes

| quantity | value |
|---|---|
| total probe requests | **76** |
| reached HTTP 2xx | **64** |
| transport/relay failures | **12** (9× 503, 2× 500, 1× 429) — none counted in any rate below |
| usage rows joined back | **67** of 76 (9 without a row: errors that never billed) |
| response-vs-usage agreement on cached tokens | **66 / 67** |
| total cost | **1679 quota units ≈ $0.00336** (500000 units = 1 USD) |

Every provider number below is the SubRouter-reported `other.cache_tokens` from the
usage row, which agreed with the response's `usage.prompt_tokens_details.cached_tokens`
on 66 of 67 joined rows. No estimate is used anywhere.

**Upstream confound ruled out.** All 19 miss rows and 44 of 45 hit rows resolved to
provider **547 / `apicalypse`** — the same upstream. So the misses are not a
cross-provider routing artefact. (The one `None/None` hit row is a probe whose usage
row carried no provider fields; it is not used in any rate.)

---

## 1. The headline comparison (prefix P, 5 tools present, advice `medium`)

All rows share one immutable prefix: system prompt + tool schema + 8-turn history.
Only the final user tail differs. `prompt` and `cached` are tokens; `hit%` is
cached ÷ prompt.

| # | shape | prompt | **cached** | created | hit% | called a tool | finish |
|---|---|---|---|---|---|---|---|
| R1 | continuation, **cold** | 6392 | 0 | 6272 | 0.00 % | yes (1) | `tool_calls` |
| R2 | continuation, **repeat** | 6392 | **6272** | 0 | 98.12 % | no | `length` |
| R3 | continuation, different tail | 6405 | **6272** | 128 | 97.92 % | yes (1) | `tool_calls` |
| **R4** | **appended summary instruction** | 6420 | **6272** | 128 | 97.69 % | **no** | `length` |
| **R5** | **summarise, repeat** | 6420 | **6400** | 0 | **99.69 %** | **no** | `stop` |
| R6 | summarise + `tool_choice:"none"` | 6420 | 6400 | 0 | 99.69 % | no | `length` |
| R8 | summarise + `tools: []` | 5699 | **256** | 5376 | **4.49 %** | no | `length` |
| R9 | summarise @ effort `max` | 6420 | **0** | 6400 | **0.00 %** | no | `length` |
| R7 | **different prefix (control)** | 6393 | 0 | 6272 | 0.00 % | no | `length` |

Read the three reference rows together:

* **R7** is the positive control that a miss is *detectable* on this instrument: a
  prefix never sent before reports 0 cached and creates 6272. Without it, "0 cached"
  could be an instrument that never reports cache at all.
* **R2** is the ceiling achievable by any call on this prefix: 6272 cached.
* **R4** — the appended-instruction call — reports exactly that 6272. The summarisation
  shape does **not** degrade cached-prefix accounting relative to a continuation.

The remaining unlocked tail in R4 (6420 − 6272 = 148 tokens) is the appended
instruction plus the last-message boundary; R5 shows it becomes cacheable on the next
call (6400 cached, 99.69 %).

## 2. Token accounting for the appended instruction

Measured as prompt-token difference on the *same* prefix, unit: tokens.

| comparison | delta |
|---|---|
| summary tail vs short continuation tail (`Continue with the next step.`) | **+28** |
| summary tail vs the other continuation tail | **+15** |
| tool-schema cost, i.e. `tools: []` vs `tools: [5 fns]` | **−721** |

The appended tail costs **28 uncached input tokens** on first use and is then cached.
It does not shift or invalidate the cached prefix: the cached region is identical
between the continuation and summarisation shapes (6272 in both).

## 3. Compliance detail

Population: 10 calls asking for a summary. Unit: calls.

* tool calls emitted: **0 / 10**
* refusals or prose declining: **0**
* completed summaries (`finish:"stop"`, >100 chars): **3**
* truncated by `max_tokens` (a budget artefact, not non-compliance): **7**

Quoted output of the cleanest case (R5, the repeat with a 220-token budget):

> Attempted: read `/home/bitnom/Code/example-service/src/service/queue/consumer.go` and its
> test, then ran `go test ./src/service/queue/ -run TestConsumer -count=1`.
> Failed: two tests. — `TestConsumerRedelivery`: "expected handler called once for msg-1,
> got 2" and "expected no error, got lease: context deadline exceeded". —
> `TestConsumerBackoff`: "expected backoff >= 200ms, got 100ms".
> Why: `Run` calls `IsProcessed` before the handler and `MarkProcessed` only after it
> returns, so a redelivery leased inside that window re-invokes the handler. The backoff
> failure is a separate, second issue not yet investigated.
> Next step: make the smallest change closing the check-to-mark window in `consumer.go`
> (e.g. record the in-flight message id in `c.seen` before calling the handler and skip it
> on redelivery), then re-run the same narrow test command.

**The textual denial is optional.** Stage 7 ran the same instruction with the
*"Do not call any tools"* clause removed (`TAIL_S_NO_DENIAL`) at a 900-token budget,
twice, on a warm prefix: **0 tool calls in both**, 885 and 919 characters,
`finish:"stop"`, 6400 cached. The instruction's *task* ("summarise … at most 150 words")
carries the compliance on its own. Keep the clause if you want belt-and-braces — it
costs 11 of the 28 extra tokens — but Phase 3 does not depend on it.

## 4. `tool_choice` — honoured, and it does **not** re-bust the prefix

The positive control matters here: the same continuation tail that made the model emit a
tool call (R1, R3) is re-sent with `tool_choice:"none"`.

| call | tool calls | cached |
|---|---|---|
| continuation, no `tool_choice` | 1, 1 | — |
| continuation + `tool_choice:"none"` (D7) | **0** | **6272** |
| summarise, no `tool_choice` (R4) | 0 | 6272 |
| summarise + `tool_choice:"none"` (R6) | 0 | 6400 |

So `tool_choice:"none"` **is** honoured by this relay, and adding it **does not** change
the cached-prefix accounting. It is a free belt-and-braces measure if Phase 3 wants one.

## 5. The fallback alternative, measured rather than assumed

Removing the tools (the "empty-tools" shape) **does** bust the prefix, exactly as the
brief predicted it would:

* prompt drops by **721** tokens (the tool schema disappears),
* cached tokens collapse **6400 → 256** (`hit%` 99.69 % → **4.49 %**),
* and the call pays to recreate **5376** tokens.

So empty-tools is measurably worse and is **not** the fallback Phase 3 should use.
`tool_choice:"none"` on the unchanged tools is the correct denial mechanism: same
prefix, same cache, same compliance.

## 6. `reasoning_effort` and the cache key (the one real constraint)

This was not in the brief but it decides whether Phase 3 hits the cache at all, so it
was measured rather than left as an assumption. On a warm prefix:

* R9: prefix warm at `medium`, call made at **`max`** → cached **0**, created 6400.
* C2/C3: fresh prefix, cold `max` → miss (6400 created), repeat `max` → **hit 6400**.
* C4: prefix warm at `max`, call at **`low`** → miss, 6400 created.
* E2: prefix warm at `high`, call at **`medium`** → **hit 6400**.
* F2: prefix warm at `max`, call at **`high`** → **miss**; F3 `max` again → hit.
* D1/D4: prefix warm at medium/max/low, call at **`high`** / **`xhigh`** → **hit 6400**.

Scoring a three-bucket model — `{low}` / `{medium, high, xhigh}` / `{max}` — against
every observed call on every prefix gives **59 of 60** predictions correct. The single
contradiction (G2, an identical `medium` repeat that missed) sits immediately after a
`503 funding_outcome_unknown` and is covered by the miss control below.

**Bearing on Phase 3:** `settings.json` runs this pin at `thinkingLevel: "max"`. If the
summarisation call is issued at a different effort than the conversation, the prefix
cache is **completely** missed (0 of 6420 tokens). Issue it at the conversation's own
bucket. Changing buckets costs the full 6420-token prompt uncached — measured, not
estimated.

## 7. Is a miss noise, or a signal? (miss control)

Because §6 depends on treating a miss as meaningful, the miss rate on **identical**
requests was measured directly: one fresh prefix, warmed once, then 12 byte-identical
repeats — 6 at 2 s spacing and 6 at 12 s spacing. Result: **12 / 12 hits** in both
groups. A miss is therefore not the normal background behaviour of this route; it
carries information about the request.

The 12 failed probes were relay faults with distinct error bodies, reported here so that
no reader mistakes them for cache behaviour: `503 model_not_found … 无可用渠道`
(a genuine channel outage at 00:04Z that destroyed the first PA arm),
`429 upstream_error` after a 122 s stall, `503 funding_outcome_unknown`, `500`.

## 8. What a cache hit is actually worth on this route

`cache-identical` is often read as "the summarisation call is nearly free". That is a
claim about the *discount*, which is a separate measurement. This route bills a cached
token at **91.2 %** of a fresh input token (`other.cache_ratio = 0.9119`,
`provider_cache_read_price / provider_input_price = 0.0071314 / 0.00782`), i.e. an
**8.8 % discount on input**, not ~90 %.

Realised, from a matched pair — the same continuation request sent cold then warm
(R1 vs R2, identical prompt and completion token counts): **28 → 26 quota units**, a
**7.14 %** saving on the whole request. Across all joined rows, hit rows cost
**4.10** quota per 1k prompt tokens and miss rows **4.53**.

**Bearing on Phase 3:** the cache-identical shape is achievable and worth having, but on
*this pin* it is worth roughly **single-digit percent**, not the order-of-magnitude
saving a "cache-identical" design usually assumes. Phase 3's cost case must be derived
per-provider from `cache_ratio`, not assumed from the shape.

---

## Request shape (reproducible)

Prefix, identical for every row in §1 except R7/R8:

* `model: "deepseek-v4.1-flash-1017"`, `temperature: 0`, `max_tokens: 220` (900 where
  a full summary was wanted), `reasoning_effort: "medium"` unless stated.
* `messages`: `[system] + history(8 messages, incl. 3 tool results) + [user tail]`.
* `tools`: 5 OpenAI function definitions (`read`, `edit`, `bash`, `grep`, `write`).
* Tail for the summarisation arm (R4, R5, R6…):

  > Do not call any tools. Summarise the conversation so far in at most 150 words:
  > what was attempted, what failed and why, and the exact next step.

* Tail for the continuation arm (R1, R2): `Continue with the next step.`
* Prefix sha256: `92a058e8180396c39ecf71230f5732b32e9ed6af7a59f46deb9aa720926dc49e`
  (nonce `p3-2026-12-08-a`).

Scripts (all in this directory, run as files, never inline):

| file | purpose |
|---|---|
| `probe.py` | stages R1-R9: the headline comparison |
| `probe2.py` | effort repeats, `tool_choice`, streaming parity, no-denial at 900 tokens |
| `probe3.py` | fresh-prefix effort-bucket control |
| `probe4.py` | effort disambiguation + no-denial compliance + `tool_choice` positive control |
| `probe5.py` | interleaved effort experiments P4/P5/P6 |
| `probe6.py` | identical-repeat miss control (12/12 hits) |
| `probe7.py` | effort rate arm (PA destroyed by a real relay outage; PB usable) |
| `probe8.py` | clean effort/cache-key re-run (signature `H M H H`) |
| `join_usage.py` | joins every request id to its SubRouter usage row |
| `analyze.py` | every number in this report, computed |
| `cache_value.py` | realised cache discount (matched cold/warm pair) |

Reproduce: `python3 probe.py && python3 join_usage.py && python3 analyze.py`.

## What Phase 3 must do, stated as consequences

1. Send the summarisation instruction as an **appended final user message** on the
   unchanged system + tools + history. Cache-hit is preserved (6272 of 6272).
2. **Keep `reasoning_effort` in the conversation's own bucket** (`{low}` /
   `{medium,high,xhigh}` / `{max}`). This is the single way to lose the cache entirely.
3. Do **not** use the empty-tools shape: it busts the prefix (6400 → 256 cached).
4. `tool_choice:"none"` is available and free if extra assurance is wanted, but the
   textual instruction is sufficient on this model (0 tool calls in 2/2 calls with no
   denial clause).
5. Do not build the cost case on a ~90 % cache discount. On provider `apicalypse` a hit
   is worth **~7 %** of the request; derive the figure per provider from `cache_ratio`.
