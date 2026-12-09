#!/usr/bin/env python3
"""Join every probe request id to its SubRouter usage row (swarm-c6v4.2).

WHY: the response body reports cached_tokens, but the AUTHORITATIVE provider-side
record is the usage row (other.cache_tokens), and that row also carries the upstream
identity (other.provider_id / provider_slug / provider_name / frt / upstream_request_id).
If the misses landed on a different upstream than the hits, the "effort is part of
the cache key" reading is wrong and the real mechanism is channel routing.

One API call: pull the whole window, then join locally on request_id.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).parent
OUT = HERE / "results" / "usage_join.json"


def window() -> list[dict]:
    cmd = ["subrouterctl", "-o", "json", "--cache-ttl", "0", "usage", "logs", "--from", "3h", "--limit", "0"]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
    if proc.returncode != 0:
        print(proc.stderr[:2000], file=sys.stderr)
        sys.exit(1)
    return json.loads(proc.stdout or "[]")


def collect_probes() -> list[dict]:
    probes = []
    for d in sorted(HERE.glob("results*")):
        for f in sorted(d.glob("*.json")):
            if f.name == "summary.json" or f.name == "usage_join.json":
                continue
            try:
                rec = json.loads(f.read_text())
            except Exception:
                continue
            if "stage" not in rec or "usage" not in rec:
                continue
            headers = rec.get("response_headers_subset") or {}
            rid = next((v for k, v in headers.items() if k.lower() == "x-oneapi-request-id"), None)
            if not rid:
                continue
            u = rec.get("usage") or {}
            det = u.get("prompt_tokens_details") or {}
            req = rec.get("request") or {}
            probes.append(
                {
                    "dir": d.name,
                    "stage": rec["stage"],
                    "request_id": rid,
                    "effort": req.get("reasoning_effort"),
                    "tool_choice": req.get("tool_choice"),
                    "n_tools": len(req.get("tools") or []),
                    "stream": bool(req.get("stream")),
                    "max_tokens": req.get("max_tokens"),
                    "resp_status": rec.get("response_status"),
                    "resp_prompt_tokens": u.get("prompt_tokens"),
                    "resp_cached_tokens": det.get("cached_tokens"),
                    "resp_created_cache_tokens": det.get("created_cache_tokens"),
                }
            )
    return probes


def main() -> int:
    rows = window()
    print(f"usage rows in window: {len(rows)}")
    by_id = {r.get("request_id"): r for r in rows}

    probes = collect_probes()
    joined = []
    missing = 0
    for p in probes:
        row = by_id.get(p["request_id"])
        if row is None:
            missing += 1
            joined.append({**p, "usage_row": None})
            continue
        o = row.get("other") or {}
        joined.append(
            {
                **p,
                "usage_row": {
                    "prompt_tokens": row.get("prompt_tokens"),
                    "completion_tokens": row.get("completion_tokens"),
                    "quota": row.get("quota"),
                    "cache_tokens": o.get("cache_tokens"),
                    "provider_id": o.get("provider_id"),
                    "provider_slug": o.get("provider_slug"),
                    "provider_name": o.get("provider_name"),
                    "group": row.get("group"),
                    "channel": row.get("channel"),
                    "channel_name": row.get("channel_name"),
                    "upstream_request_id": row.get("upstream_request_id"),
                    "frt": o.get("frt"),
                    "reasoning_effort": o.get("reasoning_effort"),
                    "request_path": o.get("request_path"),
                },
            }
        )

    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(json.dumps({"n_usage_rows": len(rows), "n_probes": len(probes), "n_missing": missing, "joined": joined}, indent=2), encoding="utf-8")

    hits = [j for j in joined if (j.get("resp_cached_tokens") or 0) > 0]
    misses = [j for j in joined if j.get("resp_status") == 200 and (j.get("resp_cached_tokens") or 0) == 0]

    def prov(group: list[dict]) -> dict:
        out: dict[str, int] = {}
        for j in group:
            u = j.get("usage_row") or {}
            key = f"{u.get('provider_id')}/{u.get('provider_slug')}"
            out[key] = out.get(key, 0) + 1
        return out

    summary = {
        "n_usage_rows_in_window": len(rows),
        "n_probes": len(probes),
        "n_missing_usage_row": missing,
        "n_hit": len(hits),
        "n_miss": len(misses),
        "provider_mix_hits": prov(hits),
        "provider_mix_misses": prov(misses),
        "miss_stages": [j["stage"] for j in misses],
        "hit_stages": [j["stage"] for j in hits],
        "agreement_response_vs_usage_cache_tokens": sum(
            1
            for j in joined
            if j.get("usage_row") is not None and (j.get("resp_cached_tokens") or 0) == (j["usage_row"].get("cache_tokens") or 0)
        ),
        "n_with_usage_row": sum(1 for j in joined if j.get("usage_row") is not None),
        "total_quota": sum((j.get("usage_row") or {}).get("quota") or 0 for j in joined),
    }
    print(json.dumps(summary, indent=2))
    (HERE / "results" / "usage_join_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
