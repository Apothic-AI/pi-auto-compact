/**
 * DETERMINISTIC INTEGRATION. Proves the harness's central claim: Pi's compaction
 * can be run against a recorded session WITHOUT applying it.
 *
 * The transcript is a real session file on disk, written through SessionManager,
 * so the digest check at the end is a check of Pi's own persistence format.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { shadowCompact, sha256File } from "../shadow/shadow-compact.ts";

const root = mkdtempSync(join(tmpdir(), "pi-auto-compact-shadow-"));
after(() => rmSync(root, { recursive: true, force: true }));

const SUMMARY = "## Goal\nSHADOW_SUMMARY_MARKER: verified shadow compaction.\n## Next Steps\n1. report";

function stubStream(summary: string): unknown {
	return (model: { api: string; provider: string; id: string }) => {
		const message: AssistantMessage = {
			role: "assistant",
			api: model.api as AssistantMessage["api"],
			provider: model.provider as AssistantMessage["provider"],
			model: model.id,
			content: [{ type: "text", text: summary }],
			stopReason: "stop",
			usage: {
				input: 100,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
		return stream;
	};
}

async function fixtureSession(): Promise<{ path: string; cwd: string }> {
	const cwd = mkdtempSync(join(root, "workspace-"));
	const sessionDir = mkdtempSync(join(root, "sessions-"));
	const manager = SessionManager.create(cwd, sessionDir);
	const filler = (label: string): string => `${label} ` + "x".repeat(4000);
	manager.appendMessage({ role: "user", content: [{ type: "text", text: filler("turn-one") }], timestamp: Date.now() } as never);
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: filler("answer-one") }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 1000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 1050, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	} as never);
	manager.appendMessage({ role: "user", content: [{ type: "text", text: filler("turn-two") }], timestamp: Date.now() } as never);
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: filler("answer-two") }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 1000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 1050, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	} as never);
	const path = manager.getSessionFile();
	assert.ok(path, "session file written");
	return { path: path!, cwd };
}

async function fixtureModel(): Promise<unknown> {
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
	await runtime.setRuntimeApiKey("anthropic", "test-only-not-a-real-key");
	const base = runtime.getModel("anthropic", "claude-sonnet-4-5");
	assert.ok(base, "fixture model is in Pi's static catalog");
	return { ...base, contextWindow: 200_000, maxTokens: 8_000 };
}

test("shadow compaction produces a summary and leaves the transcript byte-identical", async () => {
	const { path } = await fixtureSession();
	const digestBefore = sha256File(path);
	const entriesBefore = SessionManager.open(path).getBranch().length;
	const model = await fixtureModel();

	const outcome = await shadowCompact(path, {
		model: model as never,
		streamFn: stubStream(SUMMARY) as never,
		keepRecentTokens: 1000,
		reserveTokens: 0,
	});

	assert.ok(outcome.preparation, `expected a preparation, got failure: ${outcome.failure}`);
	assert.ok(outcome.result, `expected a summary, got failure: ${outcome.failure}`);
	assert.match(outcome.result!.summary, /SHADOW_SUMMARY_MARKER/);
	assert.ok(outcome.result!.summary.includes("## Next Steps"), "Pi's checkpoint format is preserved");
	assert.equal(outcome.result!.firstKeptEntryId, outcome.preparation!.firstKeptEntryId);

	const digestAfter = sha256File(path);
	const entriesAfter = SessionManager.open(path).getBranch().length;
	assert.equal(digestAfter, digestBefore, "the session file must not change");
	assert.equal(entriesAfter, entriesBefore, "no entry may be appended");

	// The digest is only meaningful if the file is a real session: prove the fixture
	// had content and that a compaction entry was NOT written.
	const onDisk = readFileSync(path, "utf8");
	assert.ok(onDisk.includes('"session"'), "fixture is a real session header");
	assert.equal(onDisk.includes('"type":"compaction"'), false, "no compaction entry was persisted");
});

test("the provider was actually called, and a split turn is accounted for", async () => {
	const { path } = await fixtureSession();
	const model = await fixtureModel();
	const outcome = await shadowCompact(path, {
		model: model as never,
		streamFn: stubStream(SUMMARY) as never,
		keepRecentTokens: 1000,
		reserveTokens: 0,
	});
	assert.ok(outcome.llmCalls >= 1, "summary generation issues a provider call");
	// A split turn generates a history summary AND a turn-prefix summary.
	if (outcome.preparation!.isSplitTurn) assert.equal(outcome.llmCalls, 2);
	else assert.equal(outcome.llmCalls, 1);
	assert.equal(outcome.promptChars.length, outcome.llmCalls);
	assert.ok(outcome.promptChars.every((chars) => chars > 0), "no empty summarisation prompt");
});

test("preparation is deterministic for the same transcript and settings", async () => {
	const { path } = await fixtureSession();
	const model = await fixtureModel();
	const settings = { model: model as never, streamFn: stubStream(SUMMARY) as never, keepRecentTokens: 1000, reserveTokens: 0 };
	const first = await shadowCompact(path, settings);
	const second = await shadowCompact(path, settings);
	assert.equal(first.preparation!.firstKeptEntryId, second.preparation!.firstKeptEntryId);
	assert.equal(first.preparation!.tokensBefore, second.preparation!.tokensBefore);
	assert.equal(first.preparation!.messagesToSummarize.length, second.preparation!.messagesToSummarize.length);
});

test("prepareOnly never touches the provider (the --dry-run arm)", async () => {
	const { path } = await fixtureSession();
	const model = await fixtureModel();
	let called = false;
	const outcome = await shadowCompact(path, {
		model: model as never,
		streamFn: (() => {
			called = true;
			throw new Error("the provider must not be called in a prepare-only run");
		}) as never,
		keepRecentTokens: 1000,
		reserveTokens: 0,
		prepareOnly: true,
	});
	assert.equal(called, false, "no provider call");
	assert.equal(outcome.llmCalls, 0);
	assert.ok(outcome.preparation, "preparation still computed");
	assert.equal(outcome.result, null, "no summary in a prepare-only run");
	assert.equal(outcome.tokensAfterSource, "prepare-only run");
});

test("the harness prepares through the module AgentSession itself imports", () => {
	// Fidelity guard: prepareCompaction is not re-exported from the package root, so
	// the harness deep-imports it. If Pi moved it, this test fails instead of the
	// harness silently measuring a different function.
	const localAgentSession = readFileSync(
		join(
			process.cwd(),
			"node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
		),
		"utf8",
	);
	assert.match(localAgentSession, /from "\.\/compaction\/index\.js"/, "AgentSession imports compaction/index.js");
	assert.match(localAgentSession, /prepareCompaction/, "AgentSession prepares through prepareCompaction");
	assert.match(localAgentSession, /appendCompaction/, "applying is a separate step the harness never calls");
});
