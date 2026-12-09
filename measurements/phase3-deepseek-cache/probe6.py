#!/usr/bin/env python3
"""Phase 3 measurement, stage 6 (swarm-c6v4.2) -- the cache-miss floor on IDENTICAL requests.

WHY THIS EXISTS. Stage 5 produced a result that invalidates the simplest reading of
the earlier misses:

  G1 P6 medium  (cold)      -> cached 0,    created 6400
  G2 P6 medium  IDENTICAL    -> cached 0,    created 6400   <-- a MISS with no request change

So "the summarisation call missed, therefore the appended instruction busted the
prefix" is not a valid inference at all while misses occur without any change. Two
explanations remain for the ~22% miss rate seen on warm prefixes (6 of 27):

  L  WRITE-VISIBILITY LAG: the entry a call just created is not readable for some
     seconds, so the *next* call misses and re-creates it.
  C  CHANNEL ROUTING: the relay fronts several upstream channels, each with its own
     prefix cache; a request lands on a channel that never saw the prefix.

DISCRIMINATOR: one fresh prefix, warmed once, then N identical requests at a SHORT
spacing and N at a LONG spacing. L predicts misses only in the short-spacing group;
C predicts the same rate in both.

  H0  warm (cold), then 6 x identical @ 2s
  H1  6 x identical @ 12s

Also recorded: whether a hit/miss is visible in the usage row's provider fields
(provider_id / provider_slug) -- if a miss lands on a different upstream, that
field set would differ between hits and misses.

Results land in results6/.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from probe import build_prefix, describe, messages_for, prefix_digest, TAIL_S  # noqa: E402
from probe2 import post, req  # noqa: E402

RESULTS6 = Path(__file__).with_name("results6")
NONCE = "p3-2026-12-08-missfloor"


def main() -> int:
    prefix = build_prefix(NONCE)
    msgs = messages_for(prefix, TAIL_S)
    digest = prefix_digest(prefix)
    print(f"prefix_sha256={digest}")

    plan: list[tuple[str, float]] = [("H0-warm-cold", 2.0)]
    plan += [(f"H1-id-{i:02d}", 2.0) for i in range(1, 7)]
    plan += [(f"H2-id-{i:02d}", 12.0) for i in range(1, 7)]

    rows = []
    for name, pause in plan:
        payload = req(msgs, eff="medium")
        res = post(payload)
        RESULTS6.mkdir(exist_ok=True)
        d = describe(res)
        rid = next((v for k, v in res["headers"].items() if k.lower() == "x-oneapi-request-id"), None)
        record = {
            "stage": name,
            "request": payload,
            "response_status": res["status"],
            "elapsed_ms": res["elapsed_ms"],
            "response_headers_subset": {k: v for k, v in res["headers"].items() if k.lower() in ("x-oneapi-request-id", "date")},
            **d,
            "raw_head_on_error": res["raw_head"] if res["status"] != 200 else None,
        }
        path = RESULTS6 / f"{name}.json"
        path.write_text(json.dumps(record, indent=2, sort_keys=True), encoding="utf-8")
        u = d["usage"] or {}
        det = u.get("prompt_tokens_details") or {}
        r = {
            "stage": name,
            "pause_after_s": pause,
            "status": res["status"],
            "prompt_tokens": u.get("prompt_tokens"),
            "cached_tokens": det.get("cached_tokens"),
            "created_cache_tokens": det.get("created_cache_tokens"),
            "completion_tokens": u.get("completion_tokens"),
            "reasoning_tokens": (u.get("completion_tokens_details") or {}).get("reasoning_tokens"),
            "finish_reason": d["finish_reason"],
            "tool_calls": len(d["tool_calls"] or []),
            "request_id": rid,
            "file": str(path.relative_to(Path(__file__).parent)),
        }
        rows.append(r)
        print(json.dumps(r, sort_keys=True))
        if pause:
            time.sleep(pause)

    short = [r for r in rows if r["stage"].startswith("H1")]
    long_ = [r for r in rows if r["stage"].startswith("H2")]

    def rate(group: list[dict]) -> dict:
        ok = [r for r in group if r["status"] == 200]
        hits = [r for r in ok if (r["cached_tokens"] or 0) > 0]
        return {"n_ok": len(ok), "hits": len(hits), "misses": len(ok) - len(hits)}

    summary = {
        "prefix_sha256": digest,
        "identical_repeat_miss_rate": {
            "H1_2s": rate(short),
            "H2_12s": rate(long_),
        },
        "rows": rows,
    }
    (RESULTS6 / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary["identical_repeat_miss_rate"], sort_keys=True))
    print(f"summary written to {RESULTS6 / 'summary.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
