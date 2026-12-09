#!/usr/bin/env python3
"""Phase 3 measurement, stage 8 (swarm-c6v4.2) -- the effort/cache-key rate, re-run cleanly.

WHY THIS EXISTS. Stage 7's PA arm (fresh prefix, warm at medium, alternate medium/max)
was destroyed by a genuine relay outage: all 12 calls returned
    503 model_not_found  分组 provider:apicalypse 下模型 deepseek-v4.1-flash-1017 无可用渠道
at 00:04:10-00:04:29Z, and PB-warm-medium returned 429 "Inference provider refused the
request" after 122 s. Those arms measure the relay, not the cache, so they cannot be
counted. This script re-runs the discriminator in a quiet window.

THE SHAPE. One fresh prefix P7, warmed once at medium, then:

    M1 medium   -> warm-prefix control
    X1 max      -> the question
    M2 medium   -> control
    X2 max      -> if X1 missed and created its own entry, this should HIT
    M3 medium   -> control
    X3 max      -> should HIT

PREDICTIONS
  EFFORT IN THE KEY (bucketed): M,M,M all hit; X1 MISSES (first max on this prefix) and
     creates a max entry; X2, X3 then HIT it. Signature: H M H H H H.
  ONE ENTRY PER PROMPT: every call hits. Signature: H H H H H H (any miss would be
     noise, which stage 6 bounded at 0/12 on identical repeats).

A miss in M1-M3 would mean the window is still noisy and the arm must not be read.

Results land in results8/.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from probe import build_prefix, describe, messages_for, prefix_digest, TAIL_S  # noqa: E402
from probe2 import post, req  # noqa: E402

RESULTS8 = Path(__file__).with_name("results8")
NONCE = "p3-2026-12-08-effort-rerun"


def main() -> int:
    prefix = build_prefix(NONCE)
    msgs = messages_for(prefix, TAIL_S)
    digest = prefix_digest(prefix)
    print(f"prefix_sha256={digest}")

    plan = [
        ("M0-warm-medium-cold", "medium"),
        ("M1-medium", "medium"),
        ("X1-max", "max"),
        ("M2-medium", "medium"),
        ("X2-max", "max"),
        ("M3-medium", "medium"),
        ("X3-max", "max"),
    ]

    rows: list[dict] = []
    for name, eff in plan:
        res = post(req(msgs, eff=eff))
        RESULTS8.mkdir(exist_ok=True)
        d = describe(res)
        record = {
            "stage": name,
            "request": req(msgs, eff=eff),
            "response_status": res["status"],
            "elapsed_ms": res["elapsed_ms"],
            "response_headers_subset": {k: v for k, v in res["headers"].items() if k.lower() in ("x-oneapi-request-id", "date")},
            **d,
            "raw_head_on_error": res["raw_head"] if res["status"] != 200 else None,
        }
        path = RESULTS8 / f"{name}.json"
        path.write_text(json.dumps(record, indent=2, sort_keys=True), encoding="utf-8")
        u = d["usage"] or {}
        det = u.get("prompt_tokens_details") or {}
        r = {
            "stage": name,
            "effort": eff,
            "status": res["status"],
            "prompt_tokens": u.get("prompt_tokens"),
            "cached_tokens": det.get("cached_tokens"),
            "created_cache_tokens": det.get("created_cache_tokens"),
            "completion_tokens": u.get("completion_tokens"),
            "reasoning_tokens": (u.get("completion_tokens_details") or {}).get("reasoning_tokens"),
            "finish_reason": d["finish_reason"],
            "tool_calls": len(d["tool_calls"] or []),
            "content_len": len(d["content"] or ""),
            "request_id": next((v for k, v in res["headers"].items() if k.lower() == "x-oneapi-request-id"), None),
            "file": str(path.relative_to(Path(__file__).parent)),
        }
        rows.append(r)
        print(json.dumps(r, sort_keys=True))
        time.sleep(3.0)

    sig = "".join(
        "H" if (r["status"] == 200 and (r["cached_tokens"] or 0) > 0) else ("M" if r["status"] == 200 else "E")
        for r in rows[1:]
    )
    summary = {
        "prefix_sha256": digest,
        "signature": sig,
        "predictions": {"effort_bucketed": "HMHHHH".replace("M", "H")[:0] or "H M H H H H", "single_entry": "H H H H H H"},
        "medium_control_hits": sum(1 for r in rows if r["effort"] == "medium" and (r["cached_tokens"] or 0) > 0),
        "medium_control_n": sum(1 for r in rows if r["effort"] == "medium"),
        "rows": rows,
    }
    (RESULTS8 / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print("signature(after warm)=" + sig)
    print(f"summary written to {RESULTS8 / 'summary.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
