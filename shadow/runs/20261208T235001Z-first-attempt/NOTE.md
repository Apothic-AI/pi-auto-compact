# First attempt: incomplete, kept as evidence

This report is the FIRST baseline attempt (2026-12-09T00:08:37Z). Two of its
sections must not be read as measurements of Pi compaction:

1. **Paired continuation is invalid here.** The runner called the bare
   `pi-ai completeSimple`, which requires `model.apiKey` and answered
   "No API key for provider: subrouter-deepseek-flash" for every arm. Both arms
   returned empty strings, so `0.0% vs 0.0%` measured the instrument, not the
   summary. Fixed by routing through `ModelRuntime.completeSimple`, which resolves
   the provider credential from models.json.
2. **Only 2 of 6 transcripts produced a summary**, so its recall/constraint/
   supersession numbers describe a 2-transcript population, not six.

What it IS evidence of: the provider failure rate on the fleet's flash pin under
this load, first attempt, no retry:

| transcript (lane dir) | outcome |
|---|---|
| Code/qwen4-35B-A3B-vast | `Summarization failed: upstream first stream event timeout` |
| .sysops | summary produced |
| Code/sibyl-work | `Turn prefix summarization failed: upstream first stream event timeout` |
| Unity-Projects/Pleroma | `Turn prefix summarization failed: provider:apicalypse ... 可用渠道不存在（retry）` |
| Code/muse-for-linux | `Summarization failed: Inference provider refused the request` |
| Code/lfm3 | summary produced |

4 of 6 shadow compactions failed with no retry. A split-turn preparation needs two
provider calls (history + turn prefix), so either one failing aborts the compaction
— that is Pi's own behaviour, not a harness choice.

The superseding run is in the sibling directory named without `-first-attempt`.
