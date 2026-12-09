#!/usr/bin/env python3
"""Phase 3 measurement, stage 2 (swarm-c6v4.2) -- the follow-ups that stage 1 raised.

Stage 1 (probe.py) left two single-sample observations that must not be recorded
as verdicts:

  O1  R9 (identical prefix + identical summarise tail, reasoning_effort="max")
      reported cached_tokens=0 and created_cache_tokens=6400, while R4-R6 at
      reasoning_effort="medium" reported cached_tokens=6272-6400 on the same
      prefix. One sample cannot tell "reasoning_effort is part of the cache key"
      from "the provider evicted" or "max routed to a cold channel".

  O2  R6 (tool_choice:"none") returned empty content because all 220 completion
      tokens went to reasoning_tokens. That is a max_tokens artefact, not a
      compliance verdict.

Stages here:

  R10  summarise, effort medium, IDENTICAL body to R5   -> medium cache still warm?
  R11  summarise, effort max,    IDENTICAL body to R9   -> has max its own entry?
  R12  summarise, effort high   (a third value)         -> third key?
  R13  summarise, effort high, repeat                   -> does high warm+hit?
  R14  summarise, effort medium, tool_choice:"none", max_tokens 900 -> compliance with budget
  R15  summarise, effort medium, stream:true, stream_options.include_usage -> stream/non-stream parity

Provider-reported cache tokens only. Results land in results2/.
"""

from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from probe import (  # noqa: E402
    BASE_URL,
    MODEL,
    OUT_DIR,
    TAIL_S,
    api_key,
    build_prefix,
    describe,
    messages_for,
    prefix_digest,
    save,
)

RESULTS2 = Path(__file__).with_name("results2")

NONCE = "p3-2026-12-08-a"  # SAME prefix as stage 1 -- the whole point


def post(payload: dict, timeout: int = 240, stream: bool = False) -> dict:
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        BASE_URL,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key()}",
            "Accept": "text/event-stream" if stream else "application/json",
            "User-Agent": "pi-phase3-probe/1.0",
        },
        method="POST",
    )
    started = time.time()
    status = 0
    headers: dict = {}
    raw = b""
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            headers = dict(resp.headers)
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        status = exc.code
        headers = dict(exc.headers or {})
        raw = exc.read()
    elapsed_ms = int((time.time() - started) * 1000)

    parsed = None
    content_parts: list[str] = []
    tool_calls: list = []
    finish = None
    if stream:
        usage = None
        for line in raw.decode("utf-8", "replace").splitlines():
            line = line.strip()
            if not line.startswith("data:"):
                continue
            chunk = line[5:].strip()
            if chunk == "[DONE]":
                break
            try:
                obj = json.loads(chunk)
            except Exception:
                continue
            if obj.get("usage"):
                usage = obj["usage"]
            for ch in obj.get("choices") or []:
                delta = ch.get("delta") or {}
                if delta.get("content"):
                    content_parts.append(delta["content"])
                if delta.get("tool_calls"):
                    tool_calls.extend(delta["tool_calls"])
                if ch.get("finish_reason"):
                    finish = ch["finish_reason"]
                if ch.get("message"):
                    m = ch["message"]
                    content_parts.append(m.get("content") or "")
                    tool_calls.extend(m.get("tool_calls") or [])
                    finish = finish or ch.get("finish_reason")
        parsed = {
            "stream": True,
            "usage": usage or {},
            "choices": [
                {
                    "finish_reason": finish,
                    "message": {"content": "".join(content_parts), "tool_calls": tool_calls or None},
                }
            ],
        }
    else:
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = None

    return {"status": status, "elapsed_ms": elapsed_ms, "headers": headers, "body": parsed, "raw_head": raw[:2000].decode("utf-8", "replace")}


def save2(name: str, payload: dict, result: dict) -> Path:
    RESULTS2.mkdir(exist_ok=True)
    desc = describe(result)
    record = {
        "stage": name,
        "request": payload,
        "response_status": result["status"],
        "elapsed_ms": result["elapsed_ms"],
        "response_headers_subset": {k: v for k, v in result["headers"].items() if k.lower() in ("x-oneapi-request-id", "date")},
        **desc,
        "raw_head_on_error": result["raw_head"] if result["status"] != 200 else None,
    }
    path = RESULTS2 / f"{name}.json"
    path.write_text(json.dumps(record, indent=2, sort_keys=True), encoding="utf-8")
    return path


def req(messages: list[dict], *, eff: str, tool_choice=None, max_tokens: int = 220, stream: bool = False) -> dict:
    payload = {
        "model": MODEL,
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": 0,
        "reasoning_effort": eff,
        "tools": build_prefix(NONCE)["tools"],
    }
    if tool_choice is not None:
        payload["tool_choice"] = tool_choice
    if stream:
        payload["stream"] = True
        payload["stream_options"] = {"include_usage": True}
    return payload


def row(name: str, res: dict, path: Path) -> dict:
    d = describe(res)
    u = d["usage"] or {}
    details = u.get("prompt_tokens_details") or {}
    return {
        "stage": name,
        "status": res["status"],
        "elapsed_ms": res["elapsed_ms"],
        "finish_reason": d["finish_reason"],
        "tool_calls": len(d["tool_calls"] or []),
        "prompt_tokens": u.get("prompt_tokens"),
        "cached_tokens": details.get("cached_tokens"),
        "created_cache_tokens": details.get("created_cache_tokens"),
        "completion_tokens": u.get("completion_tokens"),
        "reasoning_tokens": (u.get("completion_tokens_details") or {}).get("reasoning_tokens"),
        "content_head": (d["content"] or "")[:200].replace("\n", " "),
        "content_len": len(d["content"] or ""),
        "file": str(path.relative_to(Path(__file__).parent)),
    }


def main() -> int:
    prefix = build_prefix(NONCE)
    msgs = messages_for(prefix, TAIL_S)
    print(f"prefix_sha256={prefix_digest(prefix)}")

    stages: list[tuple[str, dict]] = [
        ("R10-medium-repeat", req(msgs, eff="medium")),
        ("R11-effort-max-repeat", req(msgs, eff="max")),
        ("R12-effort-high", req(msgs, eff="high")),
        ("R13-effort-high-repeat", req(msgs, eff="high")),
        ("R14-toolchoice-none-budget900", req(msgs, eff="medium", tool_choice="none", max_tokens=900)),
    ]

    rows = []
    for name, payload in stages:
        res = post(payload)
        saved = save2(name, payload, res)
        r = row(name, res, saved)
        rows.append(r)
        print(json.dumps(r, sort_keys=True))
        time.sleep(2.0)

    # Streaming parity last, after every non-stream probe is done.
    res = post(req(msgs, eff="medium", stream=True), stream=True)
    saved = save2("R15-summarise-stream", req(msgs, eff="medium", stream=True), res)
    r = row("R15-summarise-stream", res, saved)
    rows.append(r)
    print(json.dumps(r, sort_keys=True))

    (RESULTS2 / "summary.json").write_text(
        json.dumps({"prefix_sha256": prefix_digest(prefix), "rows": rows}, indent=2), encoding="utf-8"
    )
    print(f"summary written to {RESULTS2 / 'summary.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
