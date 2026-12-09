#!/usr/bin/env python3
"""Final analysis for swarm-c6v4.2: every number in REPORT.md is computed here.

Outputs:
  results/analysis.json   machine-readable summary
  stdout                  a human table

Nothing is transcribed by hand into the report; the report quotes this output.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).parent

# ---------------------------------------------------------------- load probes
def load_probes() -> list[dict]:
    probes = []
    for d in sorted(HERE.glob("results*")):
        if not d.is_dir():
            continue
        for f in sorted(d.glob("*.json")):
            if f.name in ("summary.json", "usage_join.json", "analysis.json"):
                continue
            try:
                rec = json.loads(f.read_text())
            except Exception:
                continue
            if "stage" not in rec or "usage" not in rec:
                continue
            headers = rec.get("response_headers_subset") or {}
            rid = next((v for k, v in headers.items() if k.lower() == "x-oneapi-request-id"), None)
            u = rec.get("usage") or {}
            det = u.get("prompt_tokens_details") or {}
            req = rec.get("request") or {}
            probes.append(
                {
                    "dir": d.name,
                    "stage": rec["stage"],
                    "status": rec.get("response_status"),
                    "effort": req.get("reasoning_effort"),
                    "tool_choice": req.get("tool_choice"),
                    "n_tools": len(req.get("tools") or []),
                    "stream": bool(req.get("stream")),
                    "max_tokens": req.get("max_tokens"),
                    "prompt_tokens": u.get("prompt_tokens"),
                    "cached": det.get("cached_tokens"),
                    "created": det.get("created_cache_tokens"),
                    "completion": u.get("completion_tokens"),
                    "reasoning": (u.get("completion_tokens_details") or {}).get("reasoning_tokens"),
                    "finish": rec.get("finish_reason"),
                    "n_tool_calls": len(rec.get("tool_calls") or []),
                    "tool_calls": rec.get("tool_calls") or [],
                    "content": rec.get("content") or "",
                    "request_id": rid,
                    "elapsed_ms": rec.get("elapsed_ms"),
                }
            )
    return probes


# --------------------------------------------------------- effort bucket model
BUCKET = {"medium": "B1", "high": "B1", "xhigh": "B1", "max": "B2", "low": "B3"}


def main() -> int:
    probes = load_probes()
    ok = [p for p in probes if p["status"] == 200]
    failed = [p for p in probes if p["status"] != 200]

    out: dict = {
        "n_probes_total": len(probes),
        "n_probes_2xx": len(ok),
        "n_probes_failed": len(failed),
        "failed_breakdown": {},
    }
    for p in failed:
        key = f"HTTP {p['status']}"
        out["failed_breakdown"][key] = out["failed_breakdown"].get(key, 0) + 1

    # ---- 1. THE HEADLINE COMPARISON: continuation baseline vs summarise call
    def g(stage: str) -> dict | None:
        for p in probes:
            if p["stage"] == stage:
                return p
        return None

    headline_stages = [
        "R1-continuation-warm",
        "R2-continuation-repeat",
        "R3-continuation-tailB",
        "R4-summarise",
        "R5-summarise-repeat",
        "R6-summarise-toolchoice-none",
        "R8-summarise-empty-tools",
        "R9-summarise-effort-max",
        "R7-different-prefix-control",
    ]
    out["headline"] = []
    for s in headline_stages:
        p = g(s)
        if not p:
            continue
        out["headline"].append(
            {
                "stage": s,
                "status": p["status"],
                "prompt_tokens": p["prompt_tokens"],
                "cached_tokens": p["cached"],
                "created_cache_tokens": p["created"],
                "cache_hit_pct": round(100.0 * p["cached"] / p["prompt_tokens"], 2) if p["prompt_tokens"] else None,
                "n_tool_calls": p["n_tool_calls"],
                "finish": p["finish"],
                "content_len": len(p["content"]),
                "effort": p["effort"],
                "n_tools": p["n_tools"],
            }
        )

    # ---- 2. The decisive comparison: shared-prefix cached token count between a
    #         continuation tail and a summarise tail on the SAME prefix.
    r2, r3, r4, r5 = g("R2-continuation-repeat"), g("R3-continuation-tailB"), g("R4-summarise"), g("R5-summarise-repeat")
    out["shared_prefix_comparison"] = {
        "continuation_repeat_cached": r2["cached"] if r2 else None,
        "continuation_other_tail_cached": r3["cached"] if r3 else None,
        "summarise_first_use_cached": r4["cached"] if r4 else None,
        "summarise_repeat_cached": r5["cached"] if r5 else None,
        "summarise_tail_extra_tokens_vs_continuation_tail": (r4["prompt_tokens"] - r2["prompt_tokens"]) if (r4 and r2) else None,
        "summarise_tail_extra_tokens_vs_other_continuation_tail": (r4["prompt_tokens"] - r3["prompt_tokens"]) if (r4 and r3) else None,
    }

    # ---- 3. Compliance: every call whose instruction was a summarisation
    summ = [p for p in ok if any(k in p["stage"] for k in ("summarise", "nodenial", "N1-", "PN-nodenial"))]
    out["compliance"] = {
        "n_summarise_calls": len(summ),
        "n_with_tool_calls": sum(1 for p in summ if p["n_tool_calls"] > 0),
        "n_completed_summaries_finish_stop": sum(1 for p in summ if p["finish"] == "stop" and len(p["content"]) > 100),
        "n_truncated_by_max_tokens": sum(1 for p in summ if p["finish"] == "length"),
        "tool_call_examples": [p["tool_calls"] for p in summ if p["n_tool_calls"] > 0],
        "n_with_denial_clause": sum(1 for p in summ if p["stage"].startswith(("R4", "R5", "R6", "R8", "R9", "R10", "R11", "R12", "R13", "R14", "R15", "C", "D1", "D2", "D3", "D4", "E", "F", "G", "M", "X", "PB"))),
        "n_without_denial_clause": sum(1 for p in summ if "nodenial" in p["stage"].lower()),
        "without_denial_tool_calls": sum(1 for p in summ if "nodenial" in p["stage"].lower() and p["n_tool_calls"] > 0),
    }

    # ---- 4. tool_choice: is it honoured, and does it re-bust the prefix?
    d7 = g("D7-continuation-toolchoice-none")
    r1 = g("R1-continuation-warm")
    r3b = g("R3-continuation-tailB")
    out["tool_choice"] = {
        "continuation_without_tool_choice_tool_calls": [r1["n_tool_calls"] if r1 else None, r3b["n_tool_calls"] if r3b else None],
        "continuation_with_tool_choice_none_tool_calls": d7["n_tool_calls"] if d7 else None,
        "continuation_with_tool_choice_none_cached": d7["cached"] if d7 else None,
        "summarise_cached_without_tool_choice": r4["cached"] if r4 else None,
        "summarise_cached_with_tool_choice_none": g("R6-summarise-toolchoice-none")["cached"] if g("R6-summarise-toolchoice-none") else None,
        "summarise_toolchoice_none_budget900_cached": g("R14-toolchoice-none-budget900")["cached"] if g("R14-toolchoice-none-budget900") else None,
    }

    # ---- 5. The fallback alternative, measured: tools removed
    r8 = g("R8-summarise-empty-tools")
    out["empty_tools_alternative"] = {
        "prompt_tokens": r8["prompt_tokens"] if r8 else None,
        "cached_tokens": r8["cached"] if r8 else None,
        "cache_hit_pct": round(100.0 * r8["cached"] / r8["prompt_tokens"], 2) if r8 and r8["prompt_tokens"] else None,
        "tool_schema_token_cost": (r4["prompt_tokens"] - r8["prompt_tokens"]) if (r4 and r8) else None,
    }

    # ---- 6. reasoning_effort bucket model, prediction-by-prediction
    # Walk each prefix in call order; track which effort buckets have created an entry.
    order: list[str] = []
    for p in probes:
        key = p["dir"]
        if p["effort"] is None:
            continue
        if key not in order:
            order.append(key)

    # Rebuild per-prefix sequences from the recorded nonce per script family.
    sequences = {
        "P (stage1/2, nonce p3-2026-12-08-a)": [
            "R1-continuation-warm", "R2-continuation-repeat", "R3-continuation-tailB", "R4-summarise",
            "R5-summarise-repeat", "R6-summarise-toolchoice-none", "R9-summarise-effort-max",
            "R10-medium-repeat", "R11-effort-max-repeat", "R12-effort-high", "R13-effort-high-repeat",
            "R14-toolchoice-none-budget900", "R15-summarise-stream",
        ],
        "P2 (stage3/4, nonce p3-2026-12-08-effortkey)": [
            "C1-fresh-medium", "C2-fresh-max", "C3-fresh-max-repeat", "C4-fresh-low",
            "D1-p2-high", "D4-p2-xhigh", "D5-summarise-no-denial", "D6-summarise-no-denial-repeat",
            "D7-continuation-toolchoice-none",
        ],
        "P4 (stage5, nonce p3-2026-12-08-eff5)": ["E1-p4-high-cold", "E2-p4-medium", "E3-p4-high", "E4-p4-medium-again"],
        "P5 (stage5, nonce p3-2026-12-08-eff6)": ["F1-p5-max-cold", "F2-p5-high", "F3-p5-max"],
        "P6 (stage5, nonce p3-2026-12-08-eff7)": ["G1-p6-medium-cold", "G2-p6-medium", "G3-p6-low", "G4-p6-low", "G5-p6-medium"],
        "PB (stage7)": ["PB-warm-medium", "PB-medium-1", "PB-high-1", "PB-medium-2", "PB-high-2", "PB-medium-3", "PB-high-3"],
        "PN (stage7, no denial clause)": ["PN-warm-medium", "PN-nodenial-1", "PN-nodenial-2"],
        "P7 (stage8, nonce p3-2026-12-08-effort-rerun)": [
            "M0-warm-medium-cold", "M1-medium", "X1-max", "M2-medium", "X2-max", "M3-medium", "X3-max",
        ],
        "P8 (stage6, nonce p3-2026-12-08-missfloor)": [
            "H0-warm-cold", "H1-id-01", "H1-id-02", "H1-id-03", "H1-id-04", "H1-id-05", "H1-id-06",
            "H2-id-01", "H2-id-02", "H2-id-03", "H2-id-04", "H2-id-05", "H2-id-06",
        ],
    }
    by_stage = {p["stage"]: p for p in probes}
    model_rows = []
    for label, stages in sequences.items():
        warm: set[str] = set()
        for s in stages:
            p = by_stage.get(s)
            if p is None:
                continue
            b = BUCKET.get(p["effort"], "?")
            predicted = "hit" if b in warm else "miss"  # first call on a fresh prefix has no warm bucket
            if p["status"] != 200:
                observed = "error"
            else:
                observed = "hit" if (p["cached"] or 0) > 0 else "miss"
            model_rows.append(
                {
                    "prefix": label,
                    "stage": s,
                    "effort": p["effort"],
                    "bucket": b,
                    "warm_buckets_before": sorted(warm),
                    "predicted": predicted,
                    "observed": observed,
                    "cached": p["cached"],
                    "created": p["created"],
                    "prompt_tokens": p["prompt_tokens"],
                    "status": p["status"],
                    "contradicts_model": observed not in ("error", predicted),
                }
            )
            # A 2xx with zero cached tokens is a MISS and populates its bucket, whether or
            # not the response reported created_cache_tokens (PB-medium-1, the cold call after
            # a 429 warm-up, reported cached=0 with created=null). Counting only rows with a
            # non-null created field left PB's warm set empty and manufactured 5 contradictions.
            if p["status"] == 200 and (p["cached"] or 0) == 0:
                warm.add(b)
    scored = [r for r in model_rows if r["observed"] != "error"]
    out["effort_bucket_model"] = {
        "bucket_map_assumed": BUCKET,
        "n_predictions_scored": len(scored),
        "n_correct": sum(1 for r in scored if not r["contradicts_model"]),
        "n_contradicting": sum(1 for r in scored if r["contradicts_model"]),
        "contradictions": [r for r in scored if r["contradicts_model"]],
        "rows": model_rows,
    }

    # ---- 7. identical-repeat control (stage 6)
    h1 = [p for p in ok if p["stage"].startswith("H1")]
    h2 = [p for p in ok if p["stage"].startswith("H2")]
    out["identical_repeat_control"] = {
        "short_spacing_2s": {"n": len(h1), "hits": sum(1 for p in h1 if (p["cached"] or 0) > 0)},
        "long_spacing_12s": {"n": len(h2), "hits": sum(1 for p in h2 if (p["cached"] or 0) > 0)},
    }

    # ---- 8. token accounting of the appended instruction
    out["appended_instruction_tokens"] = {
        "vs_short_continuation_tail": out["shared_prefix_comparison"]["summarise_tail_extra_tokens_vs_continuation_tail"],
        "vs_other_continuation_tail": out["shared_prefix_comparison"]["summarise_tail_extra_tokens_vs_other_continuation_tail"],
        "cached_region_identical_across_shapes": out["shared_prefix_comparison"]["continuation_repeat_cached"] == out["shared_prefix_comparison"]["summarise_first_use_cached"],
    }

    (HERE / "results" / "analysis.json").write_text(json.dumps(out, indent=2), encoding="utf-8")

    # ---------------------------------------------------------------- print
    print("=== PROBES ===")
    print(f"total={out['n_probes_total']} 2xx={out['n_probes_2xx']} failed={out['n_probes_failed']} {out['failed_breakdown']}")
    print("\n=== HEADLINE (prefix P, 6.4k-token prompt, tools present) ===")
    for h in out["headline"]:
        print(
            f"{h['stage']:<34} status={h['status']} prompt={h['prompt_tokens']} cached={h['cached_tokens']} "
            f"created={h['created_cache_tokens']} hit={h['cache_hit_pct']}% tools_called={h['n_tool_calls']} finish={h['finish']} effort={h['effort']}"
        )
    print("\n=== SHARED-PREFIX COMPARISON ===")
    print(json.dumps(out["shared_prefix_comparison"], indent=2))
    print("\n=== COMPLIANCE ===")
    print(json.dumps(out["compliance"], indent=2))
    print("\n=== TOOL_CHOICE ===")
    print(json.dumps(out["tool_choice"], indent=2))
    print("\n=== EMPTY TOOLS ALTERNATIVE ===")
    print(json.dumps(out["empty_tools_alternative"], indent=2))
    print("\n=== EFFORT BUCKET MODEL ===")
    eb = out["effort_bucket_model"]
    print(f"scored={eb['n_predictions_scored']} correct={eb['n_correct']} contradicting={eb['n_contradicting']}")
    for c in eb["contradictions"]:
        print(f"  CONTRA: {c['prefix']} {c['stage']} effort={c['effort']} warm={c['warm_buckets_before']} predicted={c['predicted']} observed={c['observed']}")
    print("\n=== IDENTICAL REPEAT CONTROL ===")
    print(json.dumps(out["identical_repeat_control"], indent=2))
    print("\n=== APPENDED INSTRUCTION TOKENS ===")
    print(json.dumps(out["appended_instruction_tokens"], indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
