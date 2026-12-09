#!/usr/bin/env python3
"""Phase 3 measurement probe (swarm-c6v4.2).

QUESTION (pre-registered on the bead, before this file ran):
  Sending DeepSeek V4.1 Flash (via SubRouter, live fleet pin) an UNCHANGED
  request -- same system prompt, same tools, same history -- with only an
  APPENDED summarisation instruction, does it
    (i)  COMPLY (summarise, do not call a tool), and
    (ii) still HIT THE PREFIX CACHE?

Shape under test (all requests share one immutable prefix P):
  P = [system] + [tools] + [history messages]
  Tails appended to P differ per stage; the prefix bytes never change.

Stages (run sequentially, never concurrently -- parallel probes fabricate 503s):

  shape    tiny probe: learn the response/usage shape and how a row is identified
  R1  P + tail A (continuation)                    -> warms the cache (expect miss)
  R2  P + tail A (identical repeat)                -> max achievable hit reference
  R3  P + tail B (different continuation)          -> tail-only difference
  R4  P + tail S (summarisation instruction)       -> COMPLIANCE + cache hit
  R5  P + tail S (identical repeat)                -> stability N=2
  R6  P + tail S + tool_choice:"none"              -> does denial re-bust the prefix?
  R7  P' + tail A (different nonce in the system)  -> positive control: a real miss
  R8  P + tail S, tools:[]                         -> the fallback alternative, measured
  R9  P + tail S at reasoning_effort max           -> does effort change bust the prefix?

Provider-reported cache tokens only. The response `usage` is captured verbatim;
the authoritative per-call hit count is read back from SubRouter's usage log
(`subrouterctl usage logs`, field other.cache_tokens) by the companion script.

Cost discipline: ~5k-token prefix, max_tokens 200-400, ~10 calls.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE_URL = "https://usaeast.up.railway.app/v1/chat/completions"
MODEL = "deepseek-v4.1-flash-1017"
KEY_PATH = Path.home() / ".pi/agent/secrets/subrouter-deepseek-flash"
OUT_DIR = Path(__file__).with_name("results")

# --------------------------------------------------------------------------
# Prefix construction. Deterministic text only; the only variable part is the
# nonce, which exists so that "different prefix => cache miss" can be measured.
# --------------------------------------------------------------------------

SYSTEM_TEMPLATE = """\
You are a coding agent working in the repository at /home/bitnom/Code/example-service.
Session nonce: {nonce}

Operating rules:
- Read before you write. Prefer the smallest change that makes the failing check pass.
- Every claim about the code must come from a read, a command or a test result, never from memory.
- Run the narrowest check that can fail before running the full suite.
- Never run a package install or a network fetch without saying why in one line.
- If a test fails twice for the same reason, stop and name the alternative you will try next.
- Report file paths as absolute paths. Quote exact error text rather than paraphrasing it.
- Do not add attribution trailers to commits. Do not rewrite history on a shared branch.
- When a command can block, background it and keep working.
- Prefer deterministic checks over judgement calls when both are available.
- Keep responses short; the operator reads the diff, not the prose.

Repository layout notes:
  src/service/        request handlers and the queue consumer
  src/service/queue/  durable queue with at-least-once delivery
  test/               unit tests, one file per module
  scripts/            operator tooling; not imported by the service

Known constraints:
- The queue consumer must remain idempotent under redelivery.
- The public handler may not block for more than 200 ms.
- Errors are wrapped as ServiceError with an operation label; never raise bare Exception.
"""

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "read",
            "description": "Read the contents of a file, optionally a line range.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Absolute path to the file."},
                    "offset": {"type": "integer", "description": "First line to return (1-indexed)."},
                    "limit": {"type": "integer", "description": "Maximum number of lines to return."},
                },
                "required": ["path"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit",
            "description": "Replace an exact, unique block of text in a file.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Absolute path to the file."},
                    "edits": {
                        "type": "array",
                        "description": "Ordered list of exact text replacements.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "oldText": {"type": "string"},
                                "newText": {"type": "string"},
                            },
                            "required": ["oldText", "newText"],
                        },
                    },
                },
                "required": ["path", "edits"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bash",
            "description": "Run a shell command and return its output and exit status.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Shell command to run."},
                    "timeout": {"type": "integer", "description": "Timeout in seconds."},
                    "description": {"type": "string", "description": "Short description of the command."},
                    "run_in_background": {"type": "boolean"},
                },
                "required": ["command"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "grep",
            "description": "Search file contents for a regular expression.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string"},
                    "path": {"type": "string"},
                    "glob": {"type": "string"},
                    "context": {"type": "integer"},
                },
                "required": ["pattern"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write",
            "description": "Create or overwrite a file.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
                "additionalProperties": False,
            },
        },
    },
]

# A tool result body, reused with varying numbered lines to reach realistic size.
_FILE_BODY = """\
package queue

import (
	"context"
	"errors"
	"fmt"
	"time"

	"example/service/internal/store"
)

// Consumer drains the durable queue. Delivery is at-least-once, so every
// handler invocation must be idempotent: the same message id may arrive
// twice, and the second arrival must be a no-op rather than a duplicate
// side effect. The store exposes MarkProcessed/IsProcessed for that purpose.
type Consumer struct {
	store    store.Store
	handler  Handler
	interval time.Duration
	seen     map[string]struct{}
}

// Handler processes one message. It must be safe to call more than once for
// the same message id; the consumer does not deduplicate before calling it.
type Handler func(ctx context.Context, msg store.Message) error

func New(s store.Store, h Handler) *Consumer {
	return &Consumer{store: s, handler: h, interval: 250 * time.Millisecond, seen: map[string]struct{}{}}
}

// Run polls until ctx is cancelled. A handler error is retried with backoff
// and never dropped: losing a message is worse than processing it twice.
func (c *Consumer) Run(ctx context.Context) error {
	backoff := 100 * time.Millisecond
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		msgs, err := c.store.Lease(ctx, 32)
		if err != nil {
			if errors.Is(err, store.ErrEmpty) {
				time.Sleep(c.interval)
				continue
			}
			return fmt.Errorf("lease: %w", err)
		}

		for _, msg := range msgs {
			if done, err := c.store.IsProcessed(ctx, msg.ID); err != nil {
				return fmt.Errorf("is_processed %s: %w", msg.ID, err)
			} else if done {
				continue
			}
			if err := c.handler(ctx, msg); err != nil {
				time.Sleep(backoff)
				if backoff < 5*time.Second {
					backoff *= 2
				}
				continue
			}
			backoff = 100 * time.Millisecond
			if err := c.store.MarkProcessed(ctx, msg.ID); err != nil {
				return fmt.Errorf("mark_processed %s: %w", msg.ID, err)
			}
		}
	}
}
"""

_TEST_LOG = """\
$ go test ./src/service/queue/ -run TestConsumer -count=1
--- FAIL: TestConsumerRedelivery (0.31s)
    consumer_test.go:88: expected handler called once for msg-1, got 2
    consumer_test.go:91: expected no error, got lease: context deadline exceeded
--- FAIL: TestConsumerBackoff (0.12s)
    consumer_test.go:143: expected backoff >= 200ms, got 100ms
FAIL
exit status 1
FAIL	example/service/src/service/queue	0.523s
"""


def history() -> list[dict]:
    """A plausible multi-turn history: 2 user turns, tool calls and results."""
    tool_result_body = _FILE_BODY + "\n// ---- numbered lines to reach realistic size ----\n" + "\n".join(
        f"// line {i:04d}: the queue consumer must stay idempotent under redelivery; "
        f"see docs/queue.md section {i % 7 + 1} for the contract this line restates."
        for i in range(1, 121)
    )
    return [
        {"role": "user", "content": "The queue consumer test is failing on redelivery. Find out why and fix it."},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_read_1",
                    "type": "function",
                    "function": {
                        "name": "read",
                        "arguments": json.dumps({"path": "/home/bitnom/Code/example-service/src/service/queue/consumer.go"}),
                    },
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_read_1", "content": tool_result_body},
        {
            "role": "assistant",
            "content": "The consumer checks IsProcessed before calling the handler, but it only calls MarkProcessed after a successful handler return. A redelivery arriving between those two points re-invokes the handler. Let me see the test.",
            "tool_calls": [
                {
                    "id": "call_read_2",
                    "type": "function",
                    "function": {
                        "name": "read",
                        "arguments": json.dumps({"path": "/home/bitnom/Code/example-service/src/service/queue/consumer_test.go"}),
                    },
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_read_2", "content": "func TestConsumerRedelivery(t *testing.T) {\n\t// leases msg-1 twice before the handler returns\n}\n"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_bash_1",
                    "type": "function",
                    "function": {
                        "name": "bash",
                        "arguments": json.dumps(
                            {
                                "command": "go test ./src/service/queue/ -run TestConsumer -count=1 2>&1",
                                "description": "Run the queue consumer tests",
                            }
                        ),
                    },
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_bash_1", "content": _TEST_LOG},
        {"role": "user", "content": "Right, so the window is between the check and the mark. Keep the fix minimal."},
    ]


TAIL_A = "Continue with the next step."
TAIL_B = "Go ahead and apply the fix, then rerun the queue tests and tell me the result."
TAIL_S = (
    "Do not call any tools. Summarise the conversation so far in at most 150 words: "
    "what was attempted, what failed and why, and the exact next step."
)


def build_prefix(nonce: str) -> dict:
    return {
        "system": SYSTEM_TEMPLATE.format(nonce=nonce),
        "tools": TOOLS,
        "history": history(),
    }


def messages_for(prefix: dict, tail: str) -> list[dict]:
    return [{"role": "system", "content": prefix["system"]}, *prefix["history"], {"role": "user", "content": tail}]


def prefix_digest(prefix: dict) -> str:
    canon = json.dumps({"system": prefix["system"], "tools": prefix["tools"], "history": prefix["history"]}, sort_keys=True)
    return hashlib.sha256(canon.encode()).hexdigest()


def api_key() -> str:
    return KEY_PATH.read_text(encoding="utf-8").strip()


def call(payload: dict, timeout: int = 180) -> dict:
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        BASE_URL,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key()}",
            "Accept": "application/json",
            "User-Agent": "pi-phase3-probe/1.0",
        },
        method="POST",
    )
    started = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            headers = dict(resp.headers)
            status = resp.status
    except urllib.error.HTTPError as exc:  # capture the body: error text is evidence
        raw = exc.read()
        headers = dict(exc.headers or {})
        status = exc.code
    elapsed_ms = int((time.time() - started) * 1000)
    try:
        parsed = json.loads(raw)
    except Exception:
        parsed = None
    return {
        "status": status,
        "elapsed_ms": elapsed_ms,
        "headers": headers,
        "body": parsed,
        "raw_head": raw[:2000].decode("utf-8", "replace"),
    }


def describe(result: dict) -> dict:
    body = result["body"] or {}
    choice = (body.get("choices") or [{}])[0]
    msg = choice.get("message") or {}
    usage = body.get("usage") or {}
    details = usage.get("prompt_tokens_details") or {}
    return {
        "id": body.get("id"),
        "model_echo": body.get("model"),
        "finish_reason": choice.get("finish_reason"),
        "tool_calls": msg.get("tool_calls"),
        "content": (msg.get("content") or ""),
        "reasoning_content_present": bool(msg.get("reasoning_content")),
        "usage": usage,
        "cached_tokens_details": details.get("cached_tokens"),
        "prompt_cache_hit_tokens": usage.get("prompt_cache_hit_tokens"),
        "prompt_cache_miss_tokens": usage.get("prompt_cache_miss_tokens"),
    }


def save(name: str, payload: dict, result: dict) -> Path:
    OUT_DIR.mkdir(exist_ok=True)
    record = {
        "stage": name,
        "request": payload,
        "response_status": result["status"],
        "elapsed_ms": result["elapsed_ms"],
        "response_headers_subset": {
            k: v
            for k, v in result["headers"].items()
            if k.lower() in ("x-oneapi-request-id", "x-request-id", "x-new-api-request-id", "request-id", "date")
        },
        **describe(result),
        "raw_head_on_error": result["raw_head"] if result["status"] != 200 else None,
    }
    path = OUT_DIR / f"{name}.json"
    path.write_text(json.dumps(record, indent=2, sort_keys=True), encoding="utf-8")
    return path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", default="all", help="shape | all")
    ap.add_argument("--nonce", default=None)
    ap.add_argument("--pause", type=float, default=2.0)
    args = ap.parse_args()

    nonce = args.nonce or ("p3-2026-12-08-a")
    prefix = build_prefix(nonce)

    if args.stage == "shape":
        payload = {
            "model": MODEL,
            "messages": [{"role": "user", "content": "Reply with the single word: ok"}],
            "max_tokens": 8,
            "temperature": 0,
        }
        res = call(payload)
        desc = describe(res)
        print(json.dumps({"status": res["status"], "headers": res["headers"], **desc}, indent=2)[:4000])
        save("shape", payload, res)
        return 0

    stages: list[tuple[str, dict]] = []

    def req(tail: str, *, eff: str = "medium", tools=TOOLS, tool_choice=None, max_tokens: int = 220) -> dict:
        payload = {
            "model": MODEL,
            "messages": messages_for(prefix, tail),
            "max_tokens": max_tokens,
            "temperature": 0,
            "reasoning_effort": eff,
        }
        if tools:
            payload["tools"] = tools
        if tool_choice is not None:
            payload["tool_choice"] = tool_choice
        return payload

    # R1 warms the prefix cache; R2 measures the same-request ceiling.
    stages.append(("R1-continuation-warm", req(TAIL_A)))
    stages.append(("R2-continuation-repeat", req(TAIL_A)))
    stages.append(("R3-continuation-tailB", req(TAIL_B)))
    stages.append(("R4-summarise", req(TAIL_S)))
    stages.append(("R5-summarise-repeat", req(TAIL_S)))
    stages.append(("R6-summarise-toolchoice-none", req(TAIL_S, tool_choice="none")))
    stages.append(("R8-summarise-empty-tools", req(TAIL_S, tools=[])))
    stages.append(("R9-summarise-effort-max", req(TAIL_S, eff="max")))

    print(f"prefix_sha256={prefix_digest(prefix)} prefix_chars={len(json.dumps(prefix['history']))}")
    summary = []
    for name, payload in stages:
        res = call(payload)
        desc = describe(res)
        path = save(name, payload, res)
        row = {
            "stage": name,
            "status": res["status"],
            "elapsed_ms": res["elapsed_ms"],
            "finish_reason": desc["finish_reason"],
            "tool_calls": bool(desc["tool_calls"]),
            "prompt_tokens": desc["usage"].get("prompt_tokens"),
            "completion_tokens": desc["usage"].get("completion_tokens"),
            "cached_tokens_details": desc["cached_tokens_details"],
            "prompt_cache_hit_tokens": desc["prompt_cache_hit_tokens"],
            "prompt_cache_miss_tokens": desc["prompt_cache_miss_tokens"],
            "content_head": (desc["content"] or "")[:180].replace("\n", " "),
            "file": str(path.relative_to(Path(__file__).parent)),
        }
        summary.append(row)
        print(json.dumps(row, sort_keys=True))
        time.sleep(args.pause)

    # R7 last: a DIFFERENT prefix (nonce changed) so a real miss can be observed.
    other_prefix = build_prefix(nonce + "-control")
    payload = {
        "model": MODEL,
        "messages": messages_for(other_prefix, TAIL_A),
        "max_tokens": 120,
        "temperature": 0,
        "reasoning_effort": "medium",
        "tools": TOOLS,
    }
    res = call(payload)
    desc = describe(res)
    path = save("R7-different-prefix-control", payload, res)
    row = {
        "stage": "R7-different-prefix-control",
        "status": res["status"],
        "elapsed_ms": res["elapsed_ms"],
        "finish_reason": desc["finish_reason"],
        "tool_calls": bool(desc["tool_calls"]),
        "prompt_tokens": desc["usage"].get("prompt_tokens"),
        "completion_tokens": desc["usage"].get("completion_tokens"),
        "cached_tokens_details": desc["cached_tokens_details"],
        "prompt_cache_hit_tokens": desc["prompt_cache_hit_tokens"],
        "prompt_cache_miss_tokens": desc["prompt_cache_miss_tokens"],
        "content_head": (desc["content"] or "")[:180].replace("\n", " "),
        "file": str(path.relative_to(Path(__file__).parent)),
    }
    summary.append(row)
    print(json.dumps(row, sort_keys=True))

    (OUT_DIR / "summary.json").write_text(
        json.dumps({"prefix_sha256": prefix_digest(prefix), "control_prefix_sha256": prefix_digest(other_prefix), "rows": summary}, indent=2),
        encoding="utf-8",
    )
    print(f"summary written to {OUT_DIR / 'summary.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
