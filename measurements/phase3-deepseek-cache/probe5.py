#!/usr/bin/env python3
"""Phase 3 measurement, stage 5 (swarm-c6v4.2) -- is reasoning_effort a cache-key input?

THE CONFLICT STAGE 4 LEFT. Two families of observation cannot both be explained by
"one cache entry per prompt, effort irrelevant":

  EFFORT CHANGES THAT MISSED on a warm prefix
    stage1 R9   medium->max    on P   : cached 0, created 6400
    stage3 C2   medium->max    on P2  : cached 0, created 6400
    stage3 C4   max->low       on P2  : cached 0, created 6400
  EFFORT CHANGES THAT HIT on a warm prefix
    stage2 R11  max repeat     on P   : cached 6400        (P had medium + max)
    stage2 R12  high, NEW      on P   : cached 6400
    stage4 D1   high, NEW      on P2  : cached 6400
    stage4 D4   xhigh, NEW     on P2  : cached 6400

Two mechanisms are consistent with all of it:
  M1  the cache key includes a NORMALISED effort bucket: medium / max / low are distinct
      entries, while high and xhigh ALIAS onto one of those (so their "new value" hits an
      entry that already existed).
  M2  the key is the prompt alone and the misses are channel/eviction noise -- the
      upstream provider has several channels behind one relay key, each with its own cache.

DISCRIMINATORS, each on a NEVER-SENT prefix so prior state cannot confound:

  P4: E1 high (cold) -> E2 medium -> E3 high -> E4 medium
      E2 HIT   => high aliases to the medium bucket (M1-aliasing) or there is one cache (M2)
      E2 MISS  => high is a bucket of its own, or aliases to max -- then E3/E4 must still hit
  P5: F1 max (cold) -> F2 high -> F3 max
      F2 MISS with F1 warm => high does NOT alias to max (so if E2 hit, high == medium)
  P6: G1 medium (cold) -> G2 medium -> G3 low -> G4 low -> G5 medium
      THE M1/M2 TEST. M1 predicts G3 MISS (low is its own bucket) and G5 hit.
      M2 predicts G3 HIT (nothing about the prompt changed; a miss could only be noise).
      Repeating stage 3's C1->C4 shape with the sanity rows in between makes a G3 miss
      attributable to effort rather than to "the call after a cold create".

Results land in results5/.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from probe import build_prefix, describe, messages_for, prefix_digest, TAIL_S  # noqa: E402
from probe2 import post, req  # noqa: E402

RESULTS5 = Path(__file__).with_name("results5")


def main() -> int:
    experiments = [
        ("P4", "p3-2026-12-08-eff5", [("E1-p4-high-cold", "high"), ("E2-p4-medium", "medium"), ("E3-p4-high", "high"), ("E4-p4-medium-again", "medium")]),
        ("P5", "p3-2026-12-08-eff6", [("F1-p5-max-cold", "max"), ("F2-p5-high", "high"), ("F3-p5-max", "max")]),
        ("P6", "p3-2026-12-08-eff7", [("G1-p6-medium-cold", "medium"), ("G2-p6-medium", "medium"), ("G3-p6-low", "low"), ("G4-p6-low", "low"), ("G5-p6-medium", "medium")]),
    ]

    rows = []
    digests = {}
    for label, nonce, steps in experiments:
        prefix = build_prefix(nonce)
        digests[label] = prefix_digest(prefix)
        msgs = messages_for(prefix, TAIL_S)
        print(f"### {label} prefix_sha256={digests[label]}")
        for name, eff in steps:
            payload = req(msgs, eff=eff)
            res = post(payload)
            RESULTS5.mkdir(exist_ok=True)
            d = describe(res)
            record = {
                "stage": name,
                "request": payload,
                "response_status": res["status"],
                "elapsed_ms": res["elapsed_ms"],
                "response_headers_subset": {k: v for k, v in res["headers"].items() if k.lower() in ("x-oneapi-request-id", "date")},
                **d,
                "raw_head_on_error": res["raw_head"] if res["status"] != 200 else None,
            }
            path = RESULTS5 / f"{name}.json"
            path.write_text(json.dumps(record, indent=2, sort_keys=True), encoding="utf-8")
            u = d["usage"] or {}
            det = u.get("prompt_tokens_details") or {}
            r = {
                "experiment": label,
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
            time.sleep(2.0)

    (RESULTS5 / "summary.json").write_text(json.dumps({"prefixes": digests, "rows": rows}, indent=2), encoding="utf-8")
    print(f"summary written to {RESULTS5 / 'summary.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
