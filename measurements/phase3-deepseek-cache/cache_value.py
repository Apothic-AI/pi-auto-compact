#!/usr/bin/env python3
"""What is a prefix-cache HIT worth on this route? (swarm-c6v4.2)

Phase 3's cost case is usually "the summarisation call is cache-identical, so it is
nearly free". That is a claim about the DISCOUNT, which is a separate measurement from
the hit rate. On this pin the usage rows report
    other.cache_ratio = 0.9119437340153452
and the provider price fields
    provider_input_price       = 0.00782
    provider_cache_read_price  = 0.0071314
0.0071314 / 0.00782 = 0.9119 -- i.e. a cached token is billed at 91.2% of a fresh
input token, an 8.8% discount on input, NOT the ~90% discount the phrase
"cache-identical" invites you to assume.

This script measures the REALISED difference instead of deriving it: compare quota
charged for matched pairs that differ only in whether the prefix was cached.

  pair 1  R1 (cold, 6392 prompt) vs R2 (warm, 6392 prompt)   -- same tokens, same effort
  pair 2  R4 (summarise, 6420 prompt) vs its own uncached cost model

and prints quota per 1k prompt tokens for hit vs miss rows across every probe.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).parent
JOIN = HERE / "results" / "usage_join.json"


def main() -> int:
    if not JOIN.exists():
        print("run join_usage.py first", file=sys.stderr)
        return 1
    data = json.loads(JOIN.read_text())
    joined = data["joined"]

    rows = []
    for j in joined:
        u = j.get("usage_row")
        if not u or j.get("resp_status") != 200:
            continue
        pt = u.get("prompt_tokens") or 0
        ct = u.get("completion_tokens") or 0
        cached = u.get("cache_tokens") or 0
        quota = u.get("quota") or 0
        rows.append(
            {
                "stage": j["stage"],
                "prompt": pt,
                "cached": cached,
                "completion": ct,
                "quota": quota,
                "hit": cached > 0,
                "price_fields": {
                    "input": (u.get("provider_input_price")),
                    "cache_read": (u.get("provider_cache_read_price")),
                },
            }
        )

    hits = [r for r in rows if r["hit"]]
    misses = [r for r in rows if not r["hit"]]

    def agg(group: list[dict]) -> dict:
        n = len(group)
        quota = sum(r["quota"] for r in group)
        prompt = sum(r["prompt"] for r in group)
        cached = sum(r["cached"] for r in group)
        comp = sum(r["completion"] for r in group)
        return {
            "n": n,
            "sum_quota": quota,
            "sum_prompt_tokens": prompt,
            "sum_cached_tokens": cached,
            "sum_completion_tokens": comp,
            "quota_per_1k_prompt_tokens": round(1000.0 * quota / prompt, 4) if prompt else None,
            "quota_per_1k_completion_tokens": round(1000.0 * quota / comp, 4) if comp else None,
        }

    by_stage = {r["stage"]: r for r in rows}
    pair1 = {
        "cold_R1": by_stage.get("R1-continuation-warm"),
        "warm_R2": by_stage.get("R2-continuation-repeat"),
    }
    p1 = None
    if pair1["cold_R1"] and pair1["warm_R2"]:
        c, w = pair1["cold_R1"], pair1["warm_R2"]
        p1 = {
            "cold_quota": c["quota"],
            "warm_quota": w["quota"],
            "same_prompt_tokens": c["prompt"] == w["prompt"],
            "same_completion_tokens": c["completion"] == w["completion"],
            "saving_quota_units": c["quota"] - w["quota"],
            "saving_pct_of_cold_request": round(100.0 * (c["quota"] - w["quota"]) / c["quota"], 2) if c["quota"] else None,
        }

    out = {
        "note": "quota units are SubRouter platform units; 500000 units = 1 USD",
        "hit_rows": agg(hits),
        "miss_rows": agg(misses),
        "matched_pair_continuation": p1,
        "price_fields_observed": {
            k: v for k, v in (rows[0]["price_fields"].items() if rows else [])
        },
        "rows": rows,
    }
    (HERE / "results" / "cache_value.json").write_text(json.dumps(out, indent=2), encoding="utf-8")

    print("=== HIT vs MISS (all 2xx probes with a usage row) ===")
    print(json.dumps({"hits": out["hit_rows"], "misses": out["miss_rows"]}, indent=2))
    print("\n=== MATCHED PAIR: identical continuation request, cold vs warm ===")
    print(json.dumps(p1, indent=2))
    print("\n=== PRICE FIELDS ===")
    print(json.dumps(out["price_fields_observed"], indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())