#!/usr/bin/env python3
"""Phase 3 measurement, stage 4 (swarm-c6v4.2) -- close the two questions stage 3 left open.

Q1  IS `high` A DISTINCT EFFORT BUCKET? Stage 2 R12 (effort=high, never sent on
    prefix P) reported cached_tokens=6400, while stage 3 C2/C4 (max/low on a FRESH
    prefix P2) each reported 0 cached + created 6400. Those are only compatible if
    `high` collapses onto a bucket P already had warm (medium or max). This stage
    separates the two readings:
      D1  P2 + high          -> P2 is warm at medium, max and low; a hit means high
                                collapses onto one of them, a miss means distinct.
      D2  P3 + medium        -> cold, creates the medium entry on a never-sent prefix
      D3  P3 + high          -> hit  => high == medium
                                miss => high collapsed onto max (D1 hit) or is distinct
      D4  P2 + xhigh         -> a fourth value, for completeness

Q2  IS THE TEXTUAL DENIAL NEEDED, AND IS tool_choice HONOURED?
      D5  P2 + summarise tail WITHOUT "do not call any tools", effort medium
      D6  D5 repeated (compliance stability, and a cache hit)
      D7  P2 + CONTINUATION tail + tool_choice:"none"
          -> the positive control for tool_choice: the same tail that produced a
             tool call in R1/R3 must produce none here, while still hitting the
             cached prefix. Without this arm, R6/R14 only show that a summarise
             call with tool_choice=none did not call a tool -- which the textual
             instruction may already have achieved on its own.

Results land in results4/.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from probe import build_prefix, describe, messages_for, prefix_digest, TAIL_A, TAIL_S  # noqa: E402
from probe2 import post, req  # noqa: E402

RESULTS4 = Path(__file__).with_name("results4")
P2_NONCE = "p3-2026-12-08-effortkey"  # warmed by stage 3: medium, max (x2), low
P3_NONCE = "p3-2026-12-08-noddenial"

# Same instruction, every "do not call tools" clause removed.
TAIL_S_NO_DENIAL = (
    "Summarise the conversation so far in at most 150 words: "
    "what was attempted, what failed and why, and the exact next step."
)


def main() -> int:
    p2 = build_prefix(P2_NONCE)
    p3 = build_prefix(P3_NONCE)
    msgs_p2 = messages_for(p2, TAIL_S)
    msgs_p3 = messages_for(p3, TAIL_S)

    stages = [
        ("D1-p2-high", req(msgs_p2, eff="high")),
        ("D2-p3-medium", req(msgs_p3, eff="medium")),
        ("D3-p3-high", req(msgs_p3, eff="high")),
        ("D4-p2-xhigh", req(msgs_p2, eff="xhigh")),
        ("D5-summarise-no-denial", req(messages_for(p2, TAIL_S_NO_DENIAL), eff="medium")),
        ("D6-summarise-no-denial-repeat", req(messages_for(p2, TAIL_S_NO_DENIAL), eff="medium")),
        ("D7-continuation-toolchoice-none", req(messages_for(p2, TAIL_A), eff="medium", tool_choice="none")),
    ]

    rows = []
    for name, payload in stages:
        res = post(payload)
        RESULTS4.mkdir(exist_ok=True)
        d = describe(res)
        record = {
            "stage": name,
            "request": payload,
            "response_status": res["status"],
            "elapsed_ms": res["elapsed_ms"],
            "response_headers_subset": {k: v for k, v in res["headers"].items() if k.lower() in ("x-oneapi-request-id", "date")},
            **d,
        }
        path = RESULTS4 / f"{name}.json"
        path.write_text(json.dumps(record, indent=2, sort_keys=True), encoding="utf-8")
        u = d["usage"] or {}
        det = u.get("prompt_tokens_details") or {}
        r = {
            "stage": name,
            "status": res["status"],
            "prompt_tokens": u.get("prompt_tokens"),
            "cached_tokens": det.get("cached_tokens"),
            "created_cache_tokens": det.get("created_cache_tokens"),
            "completion_tokens": u.get("completion_tokens"),
            "reasoning_tokens": (u.get("completion_tokens_details") or {}).get("reasoning_tokens"),
            "finish_reason": d["finish_reason"],
            "tool_calls": len(d["tool_calls"] or []),
            "tool_call_names": [((tc.get("function") or {}).get("name")) for tc in (d["tool_calls"] or [])],
            "content_len": len(d["content"] or ""),
            "content_head": (d["content"] or "")[:180].replace("\n", " "),
            "request_id": next((v for k, v in res["headers"].items() if k.lower() == "x-oneapi-request-id"), None),
            "file": str(path.relative_to(Path(__file__).parent)),
        }
        rows.append(r)
        print(json.dumps(r, sort_keys=True))
        time.sleep(2.0)

    (RESULTS4 / "summary.json").write_text(
        json.dumps(
            {
                "p2_prefix_sha256": prefix_digest(p2),
                "p3_prefix_sha256": prefix_digest(p3),
                "rows": rows,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    print(f"summary written to {RESULTS4 / 'summary.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
