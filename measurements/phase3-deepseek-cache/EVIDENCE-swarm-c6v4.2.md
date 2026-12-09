PHASE 3 MEASUREMENT COMPLETE — verdict PASS (swarm-c6v4.2, lane r-c6v4-deepseek, 2026-12-08).

Artefact: commit 63cff50 on branch worktree/r-c6v4-deepseek in
/home/bitnom/.herdr/worktrees/pi-auto-compact-ft40/r-c6v4-deepseek
-> measurements/phase3-deepseek-cache/REPORT.md (full numbers + reproducible request shape)
-> probe.py .. probe8.py, join_usage.py, analyze.py, cache_value.py
NOT pushed (worker lane: leader lands). Bead left in_progress deliberately.

MODEL / PIN, confirmed not assumed:
deepseek-v4.1-flash-1017 via provider subrouter-deepseek-flash
(baseUrl https://usaeast.up.railway.app/v1, OpenAI-compatible /v1/chat/completions).
settings.json defaultModel = deepseek-v4.1-flash-1017, enabledModels subrouter-deepseek-flash/*;
model-fallback.json chain head is the same model; pin secret (51 B, sha256 f0ee9977..cf3318) is
byte-identical to ~/.config/subrouter/keys/apicalypse, and every usage row resolved to
provider 547 / apicalypse.

QUESTION ASKED BEFORE THE TEST: unchanged request (same system prompt, same tools, same
history) with only an APPENDED summarisation instruction appended — (i) does it COMPLY,
(ii) does the call still HIT THE PREFIX CACHE.

PRE-REGISTERED VERDICT: PASS  = compliance AND cache-hit comparable to continuation baseline
                          PARTIAL = compliance but cache accounting degrades (record how much)
                          FAIL  = non-compliance, or cache-hit collapses
RECORDED VERDICT: PASS.

PROBES: 76 requests; 64 reached HTTP 2xx; 12 relay failures excluded from every rate
(9x 503 incl. one real channel outage 分组 provider:apicalypse 下模型 deepseek-v4.1-flash-1017
无可用渠道 at 00:04Z, 2x 500, 1x 429 after a 122 s stall). 67 usage rows joined; response and
usage agreed on cached tokens on 66/67. Total cost 1679 quota units = ~$0.00336 (500000 units
= 1 USD). Provider-reported cache tokens only, never an estimate.

(1) COMPLIANCE — YES. Population: 10 calls whose appended tail asked for a summary.
Unit: calls. Statistic: tool-call count = 0/10. Refusals or prose declining = 0. Three calls
completed with finish=stop (851, 885, 919 chars); seven truncated by max_tokens=220, which is
a budget artefact, not non-compliance. THE TEXTUAL DENIAL IS NOT REQUIRED: with the
"do not call any tools" clause removed entirely (2 calls, 900-token budget, warm prefix),
0 tool calls, finish=stop, 6400 cached.

(2) CACHE-HIT — COMPARABLE TO THE CONTINUATION BASELINE. Same prefix, 5 tools, effort medium.
  R1 continuation COLD         prompt 6392  cached    0  created 6272  hit  0.00%  tool call yes
  R2 continuation REPEAT       prompt 6392  cached 6272  created    0  hit 98.12%  tool call no
  R3 continuation other tail   prompt 6405  cached 6272  created  128  hit 97.92%  tool call yes
  R4 APPENDED SUMMARISE        prompt 6420  cached 6272  created  128  hit 97.69%  tool call NO
  R5 summarise repeat          prompt 6420  cached 6400  created    0  hit 99.69%  tool call no
  R6 summarise tool_choice:no  prompt 6420  cached 6400  created    0  hit 99.69%  tool call no
  R8 summarise tools:[]        prompt 5699  cached  256  created 5376  hit  4.49%  tool call no
  R9 summarise effort=max      prompt 6420  cached    0  created 6400  hit  0.00%  tool call no
  R7 different prefix CONTROL  prompt 6393  cached    0  created 6272  hit  0.00%  tool call no
The summarisation call reports exactly the ceiling a continuation repeat can reach on this
prefix (6272 = 6272). The appended shape does NOT degrade cached-prefix accounting.
R7 is the positive control that a miss is detectable on this instrument (0 cached + 6272
created on a never-sent prefix), without which "0 cached" would be indistinguishable from an
instrument that never reports cache.
MISS IS NOT BACKGROUND NOISE (so a miss carries information): 12 byte-identical repeats on one
warmed prefix — 6 at 2 s and 6 at 12 s spacing — gave 12/12 hits.
UPSTREAM CONFOUND RULED OUT: all 19 miss rows and 44 of 45 hit rows resolved to the same
upstream (547/apicalypse). The misses are not cross-provider routing.

(3) TOKEN ACCOUNTING FOR THE APPENDED INSTRUCTION. Unit: prompt tokens, same prefix.
summary tail vs short continuation tail: +28. vs the other continuation tail: +15.
tool-schema cost (tools:[] vs 5 tools): -721. The +28 tail is uncached on first use and is
cached from the second call (R5: 6400). The cached region itself is UNCHANGED between the
continuation and summarisation shapes.

(4) TOOL_CHOICE — NEEDED? NO. HONOURED? YES. RE-BUSTS THE PREFIX? NO.
Positive control: the continuation tail that DID emit a tool call (R1, R3) emits 0 with
tool_choice:"none" (D7, cached 6272) while still hitting. Summarise with tool_choice:"none"
6040/6400 cached. So it is honoured, free, and changes no cache accounting — available as
belt-and-braces, not a dependency.

(5) THE FALLBACK ALTERNATIVE, MEASURED, IS WORSE. Empty-tools (the shape the brief named as an
alternative) BUSTS the prefix: prompt drops 721 tokens but cached collapses 6400 -> 256
(hit 99.69% -> 4.49%) and the call pays to recreate 5376 tokens. So Phase 3 must NOT use
empty-tools; tool_choice:"none" is the correct denial mechanism.

(6) UNEXPECTED CONSTRAINT THAT DECIDES THE IMPLEMENTATION — reasoning_effort IS part of the
cache key, in three buckets: {low}, {medium, high, xhigh}, {max}. On a warm prefix:
medium-warm call at max -> 0 cached (R9); max-warm call at low -> 0 cached (C4); max-warm call
at high -> 0 cached (F2); high-warm call at medium -> HIT 6400 (E2); med/max/low-warm calls at
high and xhigh -> HIT 6400 (D1, D4); fresh max cold then max repeat -> miss then HIT (C2/C3);
clean re-run signature H M H H (M1/X1/M2/X2, stage 8).
Scoring this 3-bucket model against every observed call on every prefix: 59 of 60 predictions
correct; the single contradiction (G2 identical medium repeat that missed) sits immediately
after a 503 funding_outcome_unknown.
BEARING: settings.json runs this pin at thinkingLevel "max". If the summarisation call is
issued at a different effort than the conversation, the prefix cache is COMPLETELY missed
(0 of 6420). Phase 3 must issue it in the conversation's own bucket.

(7) WHAT A CACHE HIT IS WORTH ON THIS ROUTE — and it is NOT ~90%. This route bills a cached
token at 91.2% of a fresh input token (other.cache_ratio 0.9119;
provider_cache_read_price/provider_input_price = 0.0071314/0.00782), i.e. an 8.8% input
discount. Realised on the matched pair (R1 cold vs R2 warm, identical prompt AND completion
token counts): 28 -> 26 quota units = 7.14% saving on the whole request. Across all joined
rows, hits cost 4.10 quota per 1k prompt tokens vs 4.53 for misses.
BEARING: cache-identical is achievable and worth having, but on this pin it is worth
single-digit percent. Phase 3's cost case must be derived per-provider from cache_ratio, not
assumed from the shape.

CONSEQUENCES FOR swarm-c6v4.5 (the Phase 3 implementation), stated as orders:
1. Send the summarisation instruction as an appended final user message on the unchanged
   system + tools + history. Cache-hit preserved (6272 of 6272).
2. Keep reasoning_effort in the conversation's own bucket ({low}/{medium,high,xhigh}/{max}).
   This is the one way to lose the cache entirely.
3. Do NOT use the empty-tools shape — it busts the prefix (6400 -> 256 cached).
4. tool_choice:"none" is optional and free; the textual instruction alone was sufficient (0/2
   tool calls with no denial clause).
5. Do not build the cost case on a ~90% cache discount. On apicalypse a hit is worth ~7%;
   derive it per provider from cache_ratio.

Reproduce: cd measurements/phase3-deepseek-cache && python3 probe.py && python3 join_usage.py
&& python3 analyze.py (costs ~$0.003; the probes are small by design).
