#!/usr/bin/env python3
"""Phase 3 measurement, stage 7 (swarm-c6v4.2) -- settle reasoning_effort, and the no-denial budget arm.

PART A. IS reasoning_effort A CACHE-KEY INPUT? The evidence so far is contradictory:

  FOR (effort in the key)
    C2  P2 warm at medium        -> max  MISS (0 cached, created 6400)
    C4  P2 warm at max           -> low  MISS
    F2  P5 warm at max           -> high MISS
    R9  P  warm at medium        -> max  MISS
  AGAINST (prompt-only key)
    E2  P4 warm at high          -> medium HIT
    R12 P  warm at medium+max    -> high   HIT (high never sent on P)
    D1  P2 warm at med/max/low   -> high   HIT
    D4  P2 warm at med/max/low   -> xhigh  HIT
    G2  P6 warm at medium        -> medium MISS   <-- identical request, so at least one
                                                      "miss" is not an effort effect at all
    stage 6: 12/12 identical repeats HIT (2s and 12s spacing)

A rate over INTERLEAVED arms is the only shape that separates these: same prefix,
alternating the two efforts within one sequence, so a sporadic channel miss costs the
same in both arms and an effort effect shows as a rate difference, not a single sample.

  PA: fresh prefix, warm at medium, then [medium, max] x3
  PB: fresh prefix, warm at medium, then [medium, high] x3

Prediction if effort IS in the key: medium hits 6/6, max 0/3, high 0/3 (or 3/3 if high
aliases to medium, which E2 suggests). Prediction if effort is NOT in the key: all arms
hit at the same rate, and misses appear in the medium arm too.

PART B. IS THE TEXTUAL "do not call any tools" NEEDED? D5/D6 (no denial clause) spent the
whole 220-token budget on reasoning and produced no content, so they cannot answer it.
Re-ask with max_tokens 900, on a warm prefix, plus a REPEAT for stability.

  PN: fresh prefix (never sent), summarise tail WITHOUT the denial clause, max_tokens 900, x2

Results land in results7/.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from probe import build_prefix, describe, messages_for, prefix_digest, TAIL_S  # noqa: E402
from probe2 import post, req  # noqa: E402

RESULTS7 = Path(__file__).with_name("results7")

TAIL_S_NO_DENIAL = (
    "Summarise the conversation so far in at most 150 words: "
    "what was attempted, what failed and why, and the exact next step."
)


def run(name: str, payload: dict, rows: list[dict], prefix_label: str) -> None:
    res = post(payload)
    RESULTS7.mkdir(exist_ok=True)
    d = describe(res)
    record = {
        "stage": name,
        "prefix_label": prefix_label,
        "request": payload,
        "response_status": res["status"],
        "elapsed_ms": res["elapsed_ms"],
        "response_headers_subset": {k: v for k, v in res["headers"].items() if k.lower() in ("x-oneapi-request-id", "date")},
        **d,
        "raw_head_on_error": res["raw_head"] if res["status"] != 200 else None,
    }
    path = RESULTS7 / f"{name}.json"
    path.write_text(json.dumps(record, indent=2, sort_keys=True), encoding="utf-8")
    u = d["usage"] or {}
    det = u.get("prompt_tokens_details") or {}
    r = {
        "prefix_label": prefix_label,
        "stage": name,
        "effort": (payload.get("reasoning_effort")),
        "status": res["status"],
        "prompt_tokens": u.get("prompt_tokens"),
        "cached_tokens": det.get("cached_tokens"),
        "created_cache_tokens": det.get("created_cache_tokens"),
        "completion_tokens": u.get("completion_tokens"),
        "reasoning_tokens": (u.get("completion_tokens_details") or {}).get("reasoning_tokens"),
        "finish_reason": d["finish_reason"],
        "tool_calls": len(d["tool_calls"] or []),
        "content_len": len(d["content"] or ""),
        "content_head": (d["content"] or "")[:160].replace("\n", " "),
        "request_id": next((v for k, v in res["headers"].items() if k.lower() == "x-oneapi-request-id"), None),
        "file": str(path.relative_to(Path(__file__).parent)),
    }
    rows.append(r)
    print(json.dumps(r, sort_keys=True))
    time.sleep(2.0)


def main() -> int:
    rows: list[dict] = []
    digests: dict[str, str] = {}

    # PART A
    for label, nonce, alternating in (
        ("PA", "p3-2026-12-08-effpa", "max"),
        ("PB", "p3-2026-12-08-effpb", "high"),
    ):
        prefix = build_prefix(nonce)
        digests[label] = prefix_digest(prefix)
        msgs = messages_for(prefix, TAIL_S)
        print(f"### {label} prefix={digests[label]}")
        run(f"{label}-warm-medium", req(msgs, eff="medium"), rows, label)
        for i in range(1, 4):
            run(f"{label}-medium-{i}", req(msgs, eff="medium"), rows, label)
            run(f"{label}-{alternating}-{i}", req(msgs, eff=alternating), rows, label)

    # PART B
    pn = build_prefix("p3-2026-12-08-nodenial2")
    digests["PN"] = prefix_digest(pn)
    msgs_no_denial = messages_for(pn, TAIL_S_NO_DENIAL)
    print(f"### PN prefix={digests['PN']}")
    run("PN-warm-medium", req(msgs_no_denial, eff="medium", max_tokens=900), rows, "PN")
    run("PN-nodenial-1", req(msgs_no_denial, eff="medium", max_tokens=900), rows, "PN")
    run("PN-nodenial-2", req(msgs_no_denial, eff="medium", max_tokens=900), rows, "PN")

    def rate(label: str, effort: str) -> dict:
        arm = [r for r in rows if r["prefix_label"] == label and r["effort"] == effort and r["status"] == 200]
        # exclude the warm row from the medium arm so it does not inflate the hit count
        arm = [r for r in arm if not r["stage"].endswith("warm-medium")]
        hits = [r for r in arm if (r["cached_tokens"] or 0) > 0]
        return {"n": len(arm), "hits": len(hits), "misses": len(arm) - len(hits)}

    summary = {
        "prefixes": digests,
        "rates": {
            "PA_medium": rate("PA", "medium"),
            "PA_max": rate("PA", "max"),
            "PB_medium": rate("PB", "medium"),
            "PB_high": rate("PB", "high"),
        },
        "rows": rows,
    }
    (RESULTS7 / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary["rates"], indent=2))
    print(f"summary written to {RESULTS7 / 'summary.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
