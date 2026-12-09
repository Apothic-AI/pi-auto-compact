#!/usr/bin/env python3
"""Phase 3 measurement, stage 3 (swarm-c6v4.2) -- is reasoning_effort part of the cache key?

WHY THIS EXISTS. Stage 1 R9 (effort=max on the warm prefix) reported cached_tokens=0
with created_cache_tokens=6400. Stage 2 could not settle the mechanism: R11
(effort=max repeat) and R12 (effort=high, a value never sent before) BOTH reported
cached_tokens=6400. Those numbers are consistent with two different worlds:

  W1  one cache entry per prompt: effort is NOT in the key, and R9 was a transient
      miss (cold channel or eviction).
  W2  one cache entry per (prompt, effort): R9 cold-started the "max" entry, R11 hit
      it, and R12's "high" hit... the medium entry? Either way, indistinguishable
      from W1 by the numbers alone, because every entry here is 6400 tokens.

THE DISCRIMINATOR: a FRESH prefix. On a prefix nobody has ever sent, the first call
warms exactly one entry. A second call with IDENTICAL prompt tokens but a different
reasoning_effort then either hits (W1) or misses (W2). Same argument on a value
that was never used on this prefix removes every "it happened to be warm" reading.

  C1  P2 + TAIL_S, effort=medium   -> cold: cached 0, creates the entry
  C2  P2 + TAIL_S, effort=max      -> W1: cached ~6272+   |  W2: cached 0
  C3  P2 + TAIL_S, effort=max      -> if W2, this hit proves C2 created its own entry
  C4  P2 + TAIL_S, effort=low      -> cheap-effort compliance sample (Phase 3 would use it)

P2 = the stage-1/2 prefix with a DIFFERENT nonce, so no prior call touched it.
Results land in results3/.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from probe import build_prefix, describe, messages_for, prefix_digest, TAIL_S  # noqa: E402
from probe2 import post, req  # noqa: E402

RESULTS3 = Path(__file__).with_name("results3")
NONCE = "p3-2026-12-08-effortkey"


def main() -> int:
    prefix = build_prefix(NONCE)
    msgs = messages_for(prefix, TAIL_S)
    print(f"prefix_sha256={prefix_digest(prefix)}")

    stages = [
        ("C1-fresh-medium", req(msgs, eff="medium")),
        ("C2-fresh-max", req(msgs, eff="max")),
        ("C3-fresh-max-repeat", req(msgs, eff="max")),
        ("C4-fresh-low", req(msgs, eff="low")),
    ]

    rows = []
    for name, payload in stages:
        res = post(payload)
        RESULTS3.mkdir(exist_ok=True)
        d = describe(res)
        record = {
            "stage": name,
            "request": payload,
            "response_status": res["status"],
            "elapsed_ms": res["elapsed_ms"],
            "response_headers_subset": {k: v for k, v in res["headers"].items() if k.lower() in ("x-oneapi-request-id", "date")},
            **d,
        }
        path = RESULTS3 / f"{name}.json"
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
            "content_len": len(d["content"] or ""),
            "content_head": (d["content"] or "")[:200].replace("\n", " "),
            "request_id": next((v for k, v in res["headers"].items() if k.lower() == "x-oneapi-request-id"), None),
            "file": str(path.relative_to(Path(__file__).parent)),
        }
        rows.append(r)
        print(json.dumps(r, sort_keys=True))
        time.sleep(2.0)

    (RESULTS3 / "summary.json").write_text(
        json.dumps({"prefix_sha256": prefix_digest(prefix), "rows": rows}, indent=2), encoding="utf-8"
    )
    print(f"summary written to {RESULTS3 / 'summary.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
