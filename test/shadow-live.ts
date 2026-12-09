/**
 * AGENT-JUDGED, NOT GATING. Network test: proves the harness can drive the real
 * fleet summariser (DeepSeek V4.1 Flash through SubRouter) and still apply
 * nothing. Skipped unless SHADOW_LIVE=1, so the merge gate stays offline.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { getAgentDir, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { shadowCompact, sha256File } from "../shadow/shadow-compact.ts";

const live = process.env.SHADOW_LIVE === "1";
const root = mkdtempSync(join(tmpdir(), "pi-auto-compact-shadow-live-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("live summariser: real DeepSeek Flash compaction, nothing applied", { skip: !live, timeout: 180_000 }, async () => {
	const cwd = mkdtempSync(join(root, "workspace-"));
	const sessionDir = mkdtempSync(join(root, "sessions-"));
	const manager = SessionManager.create(cwd, sessionDir);
	const filler = (label: string): string => `${label} ` + "y".repeat(3000);
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "Never push to origin. Bead swarm-live.1 is this lane's bead. " + filler("u1") }], timestamp: Date.now() } as never);
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: filler("a1") }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 900, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 940, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	} as never);
	manager.appendMessage({ role: "user", content: [{ type: "text", text: filler("u2") }], timestamp: Date.now() } as never);
	const path = manager.getSessionFile()!;
	const digest = sha256File(path);

	const agentDir = getAgentDir();
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		refreshOnCreate: false,
	});
	const model = runtime.getModel("subrouter-deepseek-flash", "deepseek-v4.1-flash-1017");
	assert.ok(model, "fleet summariser model resolves");

	const outcome = await shadowCompact(path, {
		model: model as never,
		streamFn: (streamModel, context, options) => runtime.streamSimple(streamModel as never, context as never, options as never),
		keepRecentTokens: 1000,
		reserveTokens: 0,
		thinkingLevel: "off",
	});
	assert.ok(outcome.result, `live summarisation failed: ${outcome.failure}`);
	assert.ok(outcome.result!.summary.length > 40, "a real summary came back");
	assert.ok(outcome.result!.usage, "provider usage captured");
	assert.equal(sha256File(path), digest, "nothing applied");
});
