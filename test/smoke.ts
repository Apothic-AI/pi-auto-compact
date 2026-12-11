/**
 * Mock smoke test for extensions/auto-compact.ts.
 *
 * Runs with plain Node (>=22.18 / >=23.6 native TS type stripping):
 *   npm test
 *
 * Mocks the ExtensionAPI surface (events, commands, ctx.ui, ctx.compact) and
 * covers: threshold math, soft-error fail-open, hard-fail fail-closed,
 * concurrent-prompt serialization, session-switch guarding, config
 * persistence/hot reload, the mid-run tool_call check, and Pi threshold
 * alignment. The real pi SDK is imported for
 * estimateTokens/getAgentDir; no agent state is touched because
 * PI_CODING_AGENT_DIR points at a throwaway temp dir set before the
 * extension module resolves CONFIG_FILE.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { after, test } from "node:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
} from "@earendil-works/pi-ai";

const agentDir = mkdtempSync(join(tmpdir(), "pi-auto-compact-smoke-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
// The suite owns this throwaway agent dir; leaving one per run behind fills %TEMP%.
after(() => rmSync(agentDir, { recursive: true, force: true }));
const CONFIG_FILE = join(agentDir, "pi-auto-compact.json");
const SETTINGS_FILE = join(agentDir, "settings.json");
/** deepseek-flash-shaped model: 1M window, so 78% leaves a 220k reserve. */
const MODEL = { provider: "deepseek", id: "deepseek-flash", contextWindow: 1_000_000 };
const GPT_MODEL = { provider: "subrouter-gpt", id: "gpt-6.2-sol", contextWindow: 1_050_000 };
const OTHER_GPT_MODEL = { provider: "relayfast", id: "gpt-6-sol", contextWindow: 1_050_000 };

const { default: createExtension } = await import(
	"../extensions/auto-compact.ts"
);

type Handler = (event: any, ctx: any) => any;

interface MockPi {
	pi: any;
	events: Map<string, Handler[]>;
	commands: Map<
		string,
		{
			description: string;
			getArgumentCompletions?: (prefix: string) => any;
			handler: Handler;
		}
	>;
}

function makePi(): MockPi {
	const events = new Map<string, Handler[]>();
	const commands = new Map<
		string,
		{
			description: string;
			getArgumentCompletions?: (prefix: string) => any;
			handler: Handler;
		}
	>();
	const pi = {
		on(name: string, handler: Handler) {
			if (!events.has(name)) events.set(name, []);
			events.get(name)!.push(handler);
		},
		registerCommand(
			name: string,
			def: {
				description: string;
				getArgumentCompletions?: (prefix: string) => any;
				handler: Handler;
			},
		) {
			commands.set(name, def);
		},
		sentMessages: [] as Array<{ message: any; options: any }>,
		sendMessage(message: any, options: any) {
			(pi.sentMessages as Array<{ message: any; options: any }>).push({ message, options });
		},
		// Pi serves the merged global+project settings from disk; the tests only
		// ever write the global one.
		getSettings(): Record<string, unknown> {
			try {
				return JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
			} catch {
				return {};
			}
		},
	};
	return { pi, events, commands };
}

function install(pi: MockPi) {
	createExtension(pi.pi);
	return {
		fireInput: (event: any, ctx: any) =>
			pi.events.get("input")![0]!({ source: "interactive", ...event }, ctx),
		fireTurnEnd: async (ctx: any, event: any = {}) => {
			const results = [];
			for (const h of pi.events.get("turn_end")!) {
				results.push(await h(event, ctx));
			}
			return results;
		},

		fireSessionBeforeCompact: async (event: any, ctx: any) => {
			const results = [];
			for (const handler of pi.events.get("session_before_compact")!) {
				results.push(await handler(event, ctx));
			}
			return results[0];
		},
		fireSessionStart: (ctx: any) =>
			pi.events.get("session_start")!.map((h) => h({}, ctx)),
		fireSessionCompact: (ctx: any) =>
			pi.events
				.get("session_compact")!
				.map((h) => h({ compactionEntry: {}, fromExtension: false, reason: "manual", willRetry: false }, ctx)),
		fireToolCall: (ctx: any, toolName = "bash") =>
			pi.events.get("tool_call")!.map((h) => h({ toolName, input: {} }, ctx)),
		fireSessionBeforeTree: async (event: any, ctx: any) => {
			const handlers = pi.events.get("session_before_tree") ?? [];
			const results = [];
			for (const handler of handlers) results.push(await handler(event, ctx));
			return results[0];
		},
		sentMessages: () => (pi.pi as any).sentMessages as Array<{ message: any; options: any }>,
		fireModelSelect: (ctx: any) =>
			pi.events
				.get("model_select")!
				.map((h) => h({ model: MODEL, previousModel: undefined, source: "set" }, ctx)),
		command: (name: string) => pi.commands.get(name)!,
	};
}

interface CompactHandler {
	onComplete?: (result: any) => void;
	onError?: (error: Error) => void;
}

interface CtxHarness {
	ctx: any;
	compacts: CompactHandler[];
	statuses: (string | undefined)[];
	notifies: { text: string; kind: string }[];
}

function makeAssistantResponse(text: string): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: MODEL.provider,
		model: MODEL.id,
		content: [{ type: "text", text }],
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
}

function makeBoundaryContextEntries(entries: Array<{
	id: string;
	role: "user" | "assistant" | "toolResult";
	text: string;
	toolCallId?: string;
	toolName?: string;
}>) {
	return entries.map((item) => {
		const message =
			item.role === "user"
				? { role: "user", content: item.text, timestamp: Date.now() }
				: item.role === "assistant"
					? {
							...makeAssistantResponse(item.text),
							content: item.toolCallId
								? [
										{ type: "text", text: item.text },
										{ type: "toolCall", id: item.toolCallId, name: item.toolName ?? "bash", arguments: {} },
									]
								: [{ type: "text", text: item.text }],
						}
					: {
							role: "toolResult",
							toolCallId: item.toolCallId ?? "call-1",
							toolName: item.toolName ?? "bash",
							content: [{ type: "text", text: item.text }],
							isError: false,
							timestamp: Date.now(),
						};
		return {
			sourceEntry: {
				type: "message",
				id: item.id,
				parentId: null,
				timestamp: new Date().toISOString(),
				message,
			},
			messages: [message],
		};
	});
}

function makeCtx(opts: {
	usage?: { tokens: number | null; contextWindow: number };
	onCompact?: (handlers: CompactHandler) => void;
	model?: { provider: string; id: string; contextWindow: number } | undefined;
	streamSimple?: (...args: any[]) => any;
	findModel?: (provider: string, id: string) => any;
	allModels?: any[];
	signal?: AbortSignal;
	thinkingLevel?: string;
}): CtxHarness {
	const compacts: CompactHandler[] = [];
	const harness: CtxHarness = {
		ctx: {
			hasUI: true,
			model: "model" in opts ? opts.model : MODEL,
			signal: opts.signal,
			thinkingLevel: opts.thinkingLevel ?? "off",
			modelRegistry:
				opts.streamSimple || opts.findModel || opts.allModels
					? {
							streamSimple: opts.streamSimple,
							find: opts.findModel,
							getAll: opts.allModels ? () => opts.allModels : undefined,
						}
					: undefined,
			getContextUsage: () => opts.usage,
			compact(handlers: CompactHandler) {
				compacts.push(handlers);
				opts.onCompact?.(handlers);
			},
			ui: {
				setStatus: (_key: string, text: string | undefined) => {
					harness.statuses.push(text);
				},
				notify: (text: string, kind: string) => {
					harness.notifies.push({ text, kind });
				},
				theme: { fg: (_kind: string, text: string) => text },
			},
		},
		compacts,
		statuses: [],
		notifies: [],
	};
	return harness;
}

function writeConfig(value: Record<string, unknown>) {
	writeFileSync(CONFIG_FILE, JSON.stringify(value, null, 2), "utf8");
}

function writePiSettings(value: Record<string, unknown>) {
	writeFileSync(SETTINGS_FILE, JSON.stringify(value, null, 2), "utf8");
}

function readPiSettings(): Record<string, any> {
	try {
		return JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
	} catch {
		return {};
	}
}

// --- baseline gating ---------------------------------------------------------

test("below threshold: prompt flows through without compaction", async () => {
	const pi = install(makePi());
	const h = makeCtx({ usage: { tokens: 10, contextWindow: 100 } });
	const res = await pi.fireInput({ text: "hi" }, h.ctx);
	assert.equal(res.action, "continue");
	assert.equal(h.compacts.length, 0);
});

test("unknown usage or queued steer/followUp: preflight skipped", async () => {
	const pi = install(makePi());
	const noUsage = makeCtx({ usage: undefined });
	assert.equal(
		(await pi.fireInput({ text: "hi" }, noUsage.ctx)).action,
		"continue",
	);
	assert.equal(noUsage.compacts.length, 0);

	const nullTokens = makeCtx({ usage: { tokens: null, contextWindow: 100 } });
	assert.equal(
		(await pi.fireInput({ text: "hi" }, nullTokens.ctx)).action,
		"continue",
	);

	const queued = makeCtx({ usage: { tokens: 99, contextWindow: 100 } });
	const res = await pi.fireInput(
		{ text: "hi", streamingBehavior: "steer" },
		queued.ctx,
	);
	assert.equal(res.action, "continue");
	assert.equal(queued.compacts.length, 0);
});

test("projected over threshold: compact once, then send", async () => {
	const pi = install(makePi());
	const h = makeCtx({
		usage: { tokens: 90, contextWindow: 100 },
		onCompact: (c) => c.onComplete?.({}),
	});
	const res = await pi.fireInput({ text: "a long prompt goes here" }, h.ctx);
	assert.equal(res.action, "continue");
	assert.equal(h.compacts.length, 1);
	assert.match(h.statuses[0]!, /projected/);
	assert.equal(h.statuses.at(-1), undefined, "status cleared after success");
});

test("image prompts project image cost into usage (text alone stays below)", async () => {
	const pi = install(makePi());
	const textOnly = makeCtx({ usage: { tokens: 76, contextWindow: 100 } });
	await pi.fireInput({ text: "hi" }, textOnly.ctx);
	assert.equal(
		textOnly.compacts.length,
		0,
		"76 + ~1 token stays under the 78% line",
	);

	const withImage = makeCtx({
		usage: { tokens: 76, contextWindow: 100 },
		onCompact: (c) => c.onComplete?.({}),
	});
	const res = await pi.fireInput(
		{
			text: "hi",
			images: [{ type: "image", data: "Zm9v", mimeType: "image/png" }],
		},
		withImage.ctx,
	);
	assert.equal(res.action, "continue");
	assert.equal(
		withImage.compacts.length,
		1,
		"image adds 4800 chars, pushing projection past the line",
	);
});

// --- failure classification --------------------------------------------------

test("soft errors fail open without an error status", async () => {
	for (const message of [
		"Nothing to compact (session too small)",
		"Already compacted",
	]) {
		const pi = install(makePi());
		const h = makeCtx({
			usage: { tokens: 90, contextWindow: 100 },
			onCompact: (c) => c.onError?.(new Error(message)),
		});
		const res = await pi.fireInput({ text: "hi" }, h.ctx);
		assert.equal(res.action, "continue", message);
		assert.equal(h.notifies.at(-1)?.kind, "warning", message);
		assert.match(h.notifies.at(-1)!.text, /Sending prompt anyway/, message);
		assert.ok(!h.statuses.includes("compact failed"), message);
	}
});

test("aborted compaction is fail-closed: prompt not sent", async () => {
	const pi = install(makePi());
	const error = new Error("Compaction cancelled");
	error.name = "AbortError";
	const h = makeCtx({
		usage: { tokens: 90, contextWindow: 100 },
		onCompact: (c) => c.onError?.(error),
	});
	const res = await pi.fireInput({ text: "hi" }, h.ctx);
	assert.equal(res.action, "handled");
	assert.equal(h.notifies.at(-1)?.kind, "error");
	assert.match(h.notifies.at(-1)!.text, /Prompt not sent/);
	assert.ok(h.statuses.includes("compact failed"));
});

test("hard error: prompt not sent", async () => {
	const pi = install(makePi());
	const h = makeCtx({
		usage: { tokens: 90, contextWindow: 100 },
		onCompact: (c) => c.onError?.(new Error("provider exploded")),
	});
	const res = await pi.fireInput({ text: "important long prompt" }, h.ctx);
	assert.equal(res.action, "handled");
	assert.equal(h.notifies.at(-1)?.kind, "error");
	assert.match(h.notifies.at(-1)!.text, /Prompt not sent — resubmit when ready/);
});

// --- concurrency / session guarding -------------------------------------------

test("two prompts racing past the guard share one compaction", async () => {
	const pi = install(makePi());
	const h = makeCtx({
		usage: { tokens: 90, contextWindow: 100 },
		onCompact: () => undefined,
	});
	const p1 = pi.fireInput({ text: "first" }, h.ctx);
	const p2 = pi.fireInput({ text: "second" }, h.ctx);
	h.compacts[0]!.onComplete?.({});
	assert.equal((await p1).action, "continue");
	assert.equal((await p2).action, "continue");
	assert.equal(h.compacts.length, 1);
});

test("session switch mid-compaction: stale callbacks never touch UI", async () => {
	const pi = install(makePi());
	const h = makeCtx({
		usage: { tokens: 90, contextWindow: 100 },
		onCompact: () => undefined,
	});
	const pending = pi.fireInput({ text: "hi" }, h.ctx);
	pi.fireSessionStart(makeCtx({ usage: undefined }).ctx); // bumps generation
	h.compacts[0]!.onComplete?.({});
	assert.equal((await pending).action, "continue");
	assert.equal(
		h.statuses.length,
		1,
		"only the pre-compaction status was written",
	);
	assert.equal(h.notifies.length, 0);
});

// --- configuration -------------------------------------------------------------

test("turn_end status reflects the threshold and clears below it", async () => {
	writeConfig({ threshold: 50 });
	try {
		const pi = install(makePi());
		const hot = makeCtx({ usage: { tokens: 90, contextWindow: 100 } });
		await pi.fireTurnEnd(hot.ctx);
		assert.match(hot.statuses.at(-1)!, /compact before next prompt/);
		const cool = makeCtx({ usage: { tokens: 10, contextWindow: 100 } });
		await pi.fireTurnEnd(cool.ctx);
		assert.equal(cool.statuses.at(-1), undefined);
	} finally {
		writeConfig({ threshold: 78 });
	}
});

test("threshold hot-reloads from disk between prompts", async () => {
	writeConfig({ threshold: 95 });
	const pi = install(makePi());
	const calm = makeCtx({ usage: { tokens: 90, contextWindow: 100 } });
	await pi.fireInput({ text: "hi" }, calm.ctx);
	assert.equal(calm.compacts.length, 0, "90% < 95% threshold");

	writeConfig({ threshold: 50 });
	const hot = makeCtx({
		usage: { tokens: 90, contextWindow: 100 },
		onCompact: (c) => c.onComplete?.({}),
	});
	await pi.fireInput({ text: "hi" }, hot.ctx);
	assert.equal(hot.compacts.length, 1, "90% >= 50% after hot reload");

	// Out-of-range hand edits must fall back to the last valid value (92), not the tampered one.
	writeConfig({ threshold: 92 });
	const above92 = makeCtx({ usage: { tokens: 90, contextWindow: 100 } });
	await pi.fireInput({ text: "hi" }, above92.ctx);
	assert.equal(above92.compacts.length, 0, "90% < 92%");

	writeConfig({ threshold: 25 }); // below MIN_THRESHOLD: reject, keep 92
	const tampered = makeCtx({ usage: { tokens: 90, contextWindow: 100 } });
	await pi.fireInput({ text: "hi" }, tampered.ctx);
	assert.equal(tampered.compacts.length, 0, "tampered 25% must not take effect");
});

test("/compact-threshold persists atomically, merges keys, validates input", async () => {
	writeConfig({ threshold: 78, compactTimeoutMs: 5000 });
	const pi = install(makePi());
	const cmd = pi.command("compact-threshold");
	const h = makeCtx({ usage: undefined });

	await cmd.handler("", h.ctx);
	assert.match(h.notifies.at(-1)!.text, /^Auto-compaction threshold: 78%/);

	await cmd.handler("62", h.ctx);
	const saved = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
	assert.equal(saved.threshold, 62);
	assert.equal(
		saved.compactTimeoutMs,
		5000,
		"unknown config keys survive a save",
	);

	for (const bad of ["0", "20", "abc", "99", "100", "-5"]) {
		const before = readFileSync(CONFIG_FILE, "utf8");
		await cmd.handler(bad, h.ctx);
		assert.equal(h.notifies.at(-1)!.kind, "warning", bad);
		assert.equal(
			readFileSync(CONFIG_FILE, "utf8"),
			before,
			`${bad} must not touch the file`,
		);
	}

	await cmd.handler("reset", h.ctx);
	assert.ok(!existsSync(CONFIG_FILE), "reset removes the config file");
});

// --- mid-run (tool_call) check ------------------------------------------------

test("tool_call below threshold stays silent and never compacts", () => {
	const pi = install(makePi());
	const h = makeCtx({ usage: { tokens: 10, contextWindow: 100 } });
	pi.fireToolCall(h.ctx);
	assert.equal(h.statuses.at(-1), undefined);
	assert.equal(h.compacts.length, 0, "a tool call must never trigger ctx.compact()");
});

test("tool_call above threshold reports mid-run compaction after the batch", () => {
	const pi = install(makePi());
	const h = makeCtx({ usage: { tokens: 800_000, contextWindow: 1_000_000 } });
	pi.fireToolCall(h.ctx, "read");
	assert.match(h.statuses.at(-1)!, /context 80% . compacting after this tool batch/);
	assert.equal(h.compacts.length, 0, "ctx.compact() aborts the run; never called here");
	// Repeated identical checks must not re-write the status line.
	const before = h.statuses.length;
	pi.fireToolCall(h.ctx, "read");
	assert.equal(h.statuses.length, before, "status writes are deduplicated");
});

test("tool_call clears stale status when usage becomes unknown and hot-reloads config", () => {
	writeConfig({ threshold: 50 });
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: { tokens: 60, contextWindow: 100 } });
		pi.fireToolCall(h.ctx);
		assert.match(h.statuses.at(-1)!, /context 60% . compacting after this tool batch/);

		const unknown = makeCtx({ usage: { tokens: null, contextWindow: 100 } });
		pi.fireToolCall(unknown.ctx);
		assert.equal(unknown.statuses.at(-1), undefined);
	} finally {
		writeConfig({ threshold: 78 });
	}
});

test("tool_call without a model still reports mid-run compaction pressure", () => {
	const pi = install(makePi());
	const h = makeCtx({
		usage: { tokens: 90, contextWindow: 100 },
		model: undefined,
	});
	pi.fireToolCall(h.ctx);
	assert.match(h.statuses.at(-1)!, /context 90% . compacting after this tool batch/);
});

// --- pi threshold alignment ----------------------------------------------------

test("configured pattern applies to matching providers, exact key overrides it, and unmatched models use global fallback", async () => {
	writeConfig({ threshold: 78, modelThresholds: { "*/gpt-*": 40, "subrouter-gpt/gpt-6.2-sol": 47.62, "relayfast/gpt-6-sol*": 45 } });
	try {
		const pi = install(makePi());
		const command = makeCtx({ model: MODEL, usage: undefined });
		await pi.command("compact-threshold").handler("model */claude-* 55", command.ctx);
		assert.equal(JSON.parse(readFileSync(CONFIG_FILE, "utf8")).modelThresholds["*/claude-*"], 55, "command writes arbitrary configured pattern");
		writeConfig({ threshold: 78, modelThresholds: { "*/gpt-*": 40, "subrouter-gpt/gpt-6.2-sol": 47.62, "relayfast/gpt-6-sol*": 45 } });
		const exact = makeCtx({ model: GPT_MODEL, usage: { tokens: 450_000, contextWindow: 1_050_000 } });
		pi.fireToolCall(exact.ctx);
		assert.equal(exact.statuses.at(-1), undefined, "exact 47.62 value wins over the matching 40% wildcard");

		const pattern = makeCtx({ model: OTHER_GPT_MODEL, usage: { tokens: 480_000, contextWindow: 1_050_000 } });
		pi.fireToolCall(pattern.ctx);
		assert.match(pattern.statuses.at(-1)!, /compacting after this tool batch/, "most-specific configured wildcard wins");

		const unmatched = makeCtx({ model: MODEL, usage: { tokens: 450_000, contextWindow: 1_000_000 } });
		pi.fireToolCall(unmatched.ctx);
		assert.equal(unmatched.statuses.at(-1), undefined, "unmatched model uses 78% global fallback");
	} finally {
		writeConfig({ threshold: 78 });
	}
});

test("align on writes a per-model reserve so pi compacts mid-run at our threshold", async () => {
	writeConfig({ threshold: 78 });
	writePiSettings({ theme: "dark", compaction: { enabled: true } });
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("align on", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /follows 78%/);
		assert.match(h.notifies.at(-1)!.text, /run \/reload to apply/);

		const settings = readPiSettings();
		assert.deepEqual(settings.compaction, {
			enabled: true,
			modelOverrides: { "deepseek/deepseek-flash": { reserveTokens: 220_000 } },
		});
		assert.equal(settings.theme, "dark", "unrelated settings survive");

		// pi now compacts at contextWindow - reserveTokens = 78%.
		const ctx = makeCtx({ usage: { tokens: 800_000, contextWindow: 1_000_000 } });
		pi.fireToolCall(ctx.ctx);
		assert.match(ctx.statuses.at(-1)!, /context 80% . compacting after this tool batch/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("a model switch re-aligns the new model", () => {
	writeConfig({ threshold: 78, alignPiThreshold: true });
	rmSync(SETTINGS_FILE, { force: true });
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: undefined });
		pi.fireModelSelect(h.ctx);
		assert.equal(
			readPiSettings().compaction.modelOverrides["deepseek/deepseek-flash"]
				.reserveTokens,
			220_000,
		);
		assert.match(h.notifies.at(-1)!.text, /aligned to 78%.*run \/reload to apply/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("exact model percentage overrides configured wildcard and preserves a user-owned reserve", async () => {
	writeConfig({ threshold: 78, modelThresholds: { "*/gpt-*": 40, "subrouter-gpt/gpt-6.2-sol": 47.62 }, alignPiThreshold: true });
	writePiSettings({ compaction: { modelOverrides: { "subrouter-gpt/gpt-6.2-sol": { reserveTokens: 550_000 } } } });
	try {
		const pi = install(makePi());
		const h = makeCtx({ model: GPT_MODEL, usage: undefined });
		await pi.command("compact-threshold").handler("", h.ctx);
		const report = h.notifies.find((item) => item.text.includes("Auto-compaction threshold: 47.62% for subrouter-gpt/gpt-6.2-sol"))?.text;
		assert.ok(report, "status report uses exact model threshold");
		assert.match(report, /Global fallback: 78%/);
		assert.equal(readPiSettings().compaction.modelOverrides["subrouter-gpt/gpt-6.2-sol"].reserveTokens, 550_000,
			"explicit 500k-policy reserve remains user-owned and untouched");

		const gptBelowExact = makeCtx({ model: GPT_MODEL, usage: { tokens: 450_000, contextWindow: 1_050_000 } });
		pi.fireToolCall(gptBelowExact.ctx);
		assert.equal(gptBelowExact.statuses.at(-1), undefined, "exact 47.62% threshold overrides configured 40% wildcard");
		const gptAboveExact = makeCtx({ model: GPT_MODEL, usage: { tokens: 501_000, contextWindow: 1_050_000 } });
		pi.fireToolCall(gptAboveExact.ctx);
		assert.match(gptAboveExact.statuses.at(-1)!, /context 48% · compacting after this tool batch/);

		const deepseek = makeCtx({ model: MODEL, usage: { tokens: 450_000, contextWindow: 1_000_000 } });
		pi.fireToolCall(deepseek.ctx);
		assert.equal(deepseek.statuses.at(-1), undefined, "non-GPT model retains global 78% fallback");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("align computes reserve from configured model pattern when no user reserve exists", async () => {
	writeConfig({ threshold: 78, modelThresholds: { "*/gpt-*": 40 }, alignPiThreshold: true });
	writePiSettings({ compaction: { enabled: true } });
	try {
		const pi = install(makePi());
		const h = makeCtx({ model: GPT_MODEL, usage: undefined });
		pi.fireSessionStart(h.ctx);
		assert.equal(readPiSettings().compaction.modelOverrides["subrouter-gpt/gpt-6.2-sol"].reserveTokens, 630_000,
			"configured 40% of 1,050,000 leaves a 630,000-token reserve");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("align on never overwrites a reserve the user configured", async () => {
	writeConfig({ threshold: 78, alignPiThreshold: true });
	writePiSettings({ compaction: { reserveTokens: 400_000 } });
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("align on", h.ctx);
		assert.equal(h.notifies.at(-1)!.kind, "warning");
		assert.match(h.notifies.at(-1)!.text, /already has a compaction budget/);
		assert.equal(
			readPiSettings().compaction.reserveTokens,
			400_000,
			"the user's global reserve is untouched",
		);
		assert.ok(
			!readPiSettings().compaction.modelOverrides,
			"no per-model override is written either",
		);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("align off removes only the reserve this extension wrote", async () => {
	writeConfig({
		threshold: 78,
		alignPiThreshold: true,
		alignedReserveTokens: { "deepseek/deepseek-flash": 220_000 },
	});
	writePiSettings({
		compaction: {
			keepRecentTokens: 20_000,
			modelOverrides: {
				"deepseek/deepseek-flash": { reserveTokens: 220_000 },
				"xai/grok-4.7": { reserveTokens: 5_000 },
			},
		},
	});
	try {
		const pi = install(makePi());
		pi.fireSessionStart(makeCtx({ usage: undefined }).ctx);

		const h = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("align off", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /back to its own threshold/);
		const compaction = readPiSettings().compaction;
		assert.deepEqual(compaction.keepRecentTokens, 20_000);
		assert.deepEqual(compaction.modelOverrides, {
			"xai/grok-4.7": { reserveTokens: 5_000 },
		});
		assert.equal(
			JSON.parse(readFileSync(CONFIG_FILE, "utf8")).alignedReserveTokens?.["deepseek/deepseek-flash"],
			undefined,
			"the bookkeeping entry is dropped too",
		);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("a reserve the user changed stops being managed", async () => {
	writeConfig({
		threshold: 78,
		alignPiThreshold: true,
		alignedReserveTokens: { "deepseek/deepseek-flash": 220_000 },
	});
	writePiSettings({
		compaction: { modelOverrides: { "deepseek/deepseek-flash": { reserveTokens: 300_000 } } },
	});
	try {
		const pi = install(makePi());
		pi.fireSessionStart(makeCtx({ usage: undefined }).ctx);
		assert.equal(
			readPiSettings().compaction.modelOverrides["deepseek/deepseek-flash"].reserveTokens,
			300_000,
			"the user's value wins",
		);
		assert.deepEqual(
			JSON.parse(readFileSync(CONFIG_FILE, "utf8")).alignedReserveTokens,
			{},
			"and it is no longer ours to remove",
		);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("reset clears the threshold and the managed reserve", async () => {
	writeConfig({
		threshold: 40,
		alignPiThreshold: true,
		alignedReserveTokens: { "deepseek/deepseek-flash": 600_000 },
	});
	writePiSettings({ compaction: { modelOverrides: { "deepseek/deepseek-flash": { reserveTokens: 600_000 } } } });
	const pi = install(makePi());
	const h = makeCtx({ usage: undefined });
	pi.fireSessionStart(h.ctx);
	assert.equal(
		readPiSettings().compaction.modelOverrides["deepseek/deepseek-flash"].reserveTokens,
		600_000,
	);
	await pi.command("compact-threshold").handler("reset", h.ctx);
	assert.ok(!existsSync(CONFIG_FILE), "config file removed");
	assert.equal(readPiSettings().compaction, undefined, "pi's compaction block is cleaned up");
	rmSync(SETTINGS_FILE, { force: true });
});

test("/compact-threshold hot-reloads the config written by another session", async () => {
	writeConfig({ threshold: 78 });
	rmSync(SETTINGS_FILE, { force: true });
	try {
		const pi = install(makePi()); // loads 78%
		writeConfig({ threshold: 50, alignPiThreshold: true }); // another session changed it
		const h = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("", h.ctx);
		const text = h.notifies.at(-1)!.text;
		assert.match(text, /Auto-compaction threshold: 50%/);
		assert.match(text, /Pi threshold alignment: on/);
	} finally {
		writeConfig({ threshold: 78 });
	}
});

test("/compact-threshold without arguments reports both thresholds", async () => {
	writeConfig({ threshold: 78 });
	rmSync(SETTINGS_FILE, { force: true });
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("", h.ctx);
		const text = h.notifies.at(-1)!.text;
		assert.match(text, /Auto-compaction threshold: 78% for deepseek\/deepseek-flash \(before prompts & after tool batches\)/);
		assert.match(text, /Pi built-in compaction triggers at 98% \(reserveTokens 16384, pi default\)/);

		await pi.command("compact-threshold").handler("align", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /Usage: \/compact-threshold align on\|off/);
	} finally {
		writeConfig({ threshold: 78 });
	}
});

// --- mid-run turn_end compaction & review fixes ------------------------------

// --- summarizer model/effort configuration (swarm-rk68) ----------------------
// Pi's compact() summarises with the model + thinking level it is handed, capped
// by that model's maxTokens. The session pair is the default; a configured
// summarizer must reach streamSimple verbatim, and an unknown configured model
// must fail loudly naming the value instead of silently using the session model.

const SUMMARIZER_MODEL = { provider: "flash", id: "flash-big", reasoning: true, contextWindow: 1_000_000, maxTokens: 32768 };
const SESSION_REASONING_MODEL = { ...MODEL, reasoning: true };

function makeSummarizerStream(calls: Array<{ model: any; options: any }>) {
	return (model: any, _context: any, options: any) => {
		calls.push({ model, options });
		const stream = createAssistantMessageEventStream();
		const msg = makeAssistantResponse("Compacted summary");
		stream.push({ type: "start", partial: msg });
		stream.push({ type: "done", reason: "stop", message: msg });
		return stream;
	};
}

function makeSummarizerEntries() {
	return makeBoundaryContextEntries([
		{ id: "e1", role: "user", text: "old prompt " + "a".repeat(20_000) },
		{ id: "e2", role: "assistant", text: "old answer" },
		{ id: "e3", role: "user", text: "keep turn " + "b".repeat(4_000) },
		{ id: "e4", role: "assistant", text: "calling tool", toolCallId: "c1" },
		{ id: "e5", role: "toolResult", text: "tool output", toolCallId: "c1" },
	]);
}

function findSummarizerModel(provider: string, id: string) {
	return provider === SUMMARIZER_MODEL.provider && id === SUMMARIZER_MODEL.id ? SUMMARIZER_MODEL : undefined;
}

function makeSummarizerPreparation() {
	return {
		messagesToSummarize: [
			{ role: "user", content: "old prompt " + "a".repeat(20_000), timestamp: Date.now() },
			makeAssistantResponse("old answer"),
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 100_000,
		firstKeptEntryId: "e3",
		fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
		settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1000 },
	};
}

test("summarizer unset: turn_end summarises with the session model and session thinking exactly as before (swarm-rk68)", async () => {
	writeConfig({ threshold: 78 });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		const pi = install(makePi());
		const calls: Array<{ model: any; options: any }> = [];
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			model: SESSION_REASONING_MODEL,
			thinkingLevel: "high",
			streamSimple: makeSummarizerStream(calls),
			findModel: findSummarizerModel,
		});
		const [result] = await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries: makeSummarizerEntries(), pendingMessages: [] },
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.model.provider, SESSION_REASONING_MODEL.provider);
		assert.equal(calls[0]!.model.id, SESSION_REASONING_MODEL.id);
		assert.equal(calls[0]!.options.reasoning, "high", "session thinking level reaches the summary call untouched");
		assert.equal(result.entries[0].type, "compaction");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("summarizer configured: provider/model + thinking reach the summary call; bare id resolves; invalid thinking drops alone (swarm-rk68)", async () => {
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		// provider/model form with an explicit effort override.
		writeConfig({ threshold: 78, summarizer: { model: "flash/flash-big", thinking: "low" } });
		let pi = install(makePi());
		let calls: Array<{ model: any; options: any }> = [];
		let h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			model: SESSION_REASONING_MODEL,
			thinkingLevel: "high",
			streamSimple: makeSummarizerStream(calls),
			findModel: findSummarizerModel,
		});
		const [configured] = await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries: makeSummarizerEntries(), pendingMessages: [] },
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.model.provider, "flash");
		assert.equal(calls[0]!.model.id, "flash-big");
		assert.equal(calls[0]!.options.reasoning, "low", "configured thinking replaces the session level");
		assert.equal(configured.entries[0].type, "compaction");

		// Bare model id: not under the session provider, resolved by unique id.
		writeConfig({ threshold: 78, summarizer: { model: "flash-big", thinking: "medium" } });
		pi = install(makePi());
		calls = [];
		h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			model: SESSION_REASONING_MODEL,
			thinkingLevel: "high",
			streamSimple: makeSummarizerStream(calls),
			findModel: findSummarizerModel,
			allModels: [SESSION_REASONING_MODEL, SUMMARIZER_MODEL],
		});
		await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries: makeSummarizerEntries(), pendingMessages: [] },
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.model.id, "flash-big");
		assert.equal(calls[0]!.options.reasoning, "medium");

		// An unknown thinking level is dropped alone: the model still applies,
		// and the effort falls back to the session level the user is running at.
		writeConfig({ threshold: 78, summarizer: { model: "flash/flash-big", thinking: "bogus" } });
		pi = install(makePi());
		calls = [];
		h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			model: SESSION_REASONING_MODEL,
			thinkingLevel: "high",
			streamSimple: makeSummarizerStream(calls),
			findModel: findSummarizerModel,
		});
		await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries: makeSummarizerEntries(), pendingMessages: [] },
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.model.id, "flash-big");
		assert.equal(calls[0]!.options.reasoning, "high", "invalid thinking drops to the session level, never a substituted effort");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("summarizer unknown model fails loudly naming the value, never silently falling back (swarm-rk68)", async () => {
	writeConfig({ threshold: 78, summarizer: { model: "nope/missing-model", thinking: "low" } });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		const pi = install(makePi());
		const calls: Array<{ model: any; options: any }> = [];
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			model: SESSION_REASONING_MODEL,
			thinkingLevel: "high",
			streamSimple: makeSummarizerStream(calls),
			findModel: findSummarizerModel,
		});
		const [res] = await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries: makeSummarizerEntries(), pendingMessages: [] },
		});
		assert.equal(res, undefined, "no compaction draft from an unresolvable summarizer");
		assert.equal(calls.length, 0, "the provider is never called for an unknown configured model");
		assert.equal(h.statuses.at(-1), "mid-run compact failed");
		assert.match(h.notifies.at(-1)!.text, /nope\/missing-model/, "the error names the configured value");
		assert.match(h.notifies.at(-1)!.text, /not found/);

		// Pi's own paths cancel instead of falling back to the session model.
		const sbcRes = await pi.fireSessionBeforeCompact({ preparation: makeSummarizerPreparation() }, h.ctx);
		assert.deepEqual(sbcRes, { cancel: true });
		assert.equal(calls.length, 0);
		assert.equal(h.notifies.at(-1)!.kind, "error");
		assert.match(h.notifies.at(-1)!.text, /nope\/missing-model/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("summarizer per-model override resolves exact > wildcard > top-level, and rides session_before_compact with exactness off (swarm-rk68)", async () => {
	writeConfig({
		threshold: 78,
		exactness: { enabled: false },
		summarizer: {
			thinking: "high",
			modelOverrides: {
				"*": { thinking: "max" },
				"deepseek/deepseek-flash": { model: "flash/flash-big", thinking: "minimal" },
			},
		},
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		const pi = install(makePi());
		// Exact session-model override wins over the wildcard and the top level,
		// and applies on Pi's own path even with the exactness layer disabled.
		const calls1: Array<{ model: any; options: any }> = [];
		const h1 = makeCtx({
			model: SESSION_REASONING_MODEL,
			thinkingLevel: "high",
			streamSimple: makeSummarizerStream(calls1),
			findModel: findSummarizerModel,
		});
		const sbcRes = await pi.fireSessionBeforeCompact({ preparation: makeSummarizerPreparation() }, h1.ctx);
		assert.equal(calls1.length, 1);
		assert.equal(calls1[0]!.model.id, "flash-big");
		assert.equal(calls1[0]!.options.reasoning, "minimal");
		assert.ok(String(sbcRes.compaction.summary).startsWith("Compacted summary"));
		assert.doesNotMatch(String(sbcRes.compaction.summary), /Deterministic checkpoint appendix/, "exactness stays off on this path");

		// A different session model takes the wildcard: thinking only, session model kept.
		const other = { provider: "relayfast", id: "gpt-6-sol", contextWindow: 1_050_000, reasoning: true };
		const calls2: Array<{ model: any; options: any }> = [];
		const h2 = makeCtx({
			model: other,
			thinkingLevel: "low",
			streamSimple: makeSummarizerStream(calls2),
			findModel: findSummarizerModel,
		});
		await pi.fireSessionBeforeCompact({ preparation: makeSummarizerPreparation() }, h2.ctx);
		assert.equal(calls2.length, 1);
		assert.equal(calls2[0]!.model.provider, "relayfast");
		assert.equal(calls2[0]!.options.reasoning, "max", "most-specific wildcard beats the top-level thinking");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("/compact-threshold summarizer sets, shows, validates and resets (swarm-rk68)", async () => {
	writeConfig({ threshold: 78 });
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("summarizer", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /session model at session thinking \(unconfigured\)/);

		await pi.command("compact-threshold").handler("summarizer flash/flash-big low", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /Summarizer set to flash\/flash-big at low/);
		assert.deepEqual(JSON.parse(readFileSync(CONFIG_FILE, "utf8")).summarizer, { model: "flash/flash-big", thinking: "low" });

		await pi.command("compact-threshold").handler("summarizer flash/flash-big bogus", h.ctx);
		assert.equal(h.notifies.at(-1)!.kind, "warning");
		assert.match(h.notifies.at(-1)!.text, /Usage: \/compact-threshold summarizer/);

		await pi.command("compact-threshold").handler("", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /Summarizer: flash\/flash-big at low/);

		await pi.command("compact-threshold").handler("summarizer reset", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /Summarizer cleared/);
		assert.deepEqual(JSON.parse(readFileSync(CONFIG_FILE, "utf8")).summarizer, {});
	} finally {
		writeConfig({ threshold: 78 });
	}
});

test("turn_end with toolResults compacts via CompactionEntryDraft without continue: true", async () => {
	writeConfig({ threshold: 78 });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		const pi = install(makePi());
		let summaryCalls = 0;
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				summaryCalls++;
				const stream = createAssistantMessageEventStream();
				const msg = makeAssistantResponse("Compacted summary");
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				return stream;
			},
		});
		const contextEntries = makeBoundaryContextEntries([
			{ id: "e1", role: "user", text: "old prompt " + "a".repeat(20_000) },
			{ id: "e2", role: "assistant", text: "old answer" },
			{ id: "e3", role: "user", text: "keep turn " + "b".repeat(4_000) },
			{ id: "e4", role: "assistant", text: "calling tool", toolCallId: "c1" },
			{ id: "e5", role: "toolResult", text: "tool output", toolCallId: "c1" },
		]);
		const priorDraft = { type: "custom", customType: "note", data: { keep: true } };
		const [result] = await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [priorDraft],
			continue: false,
			context: { contextEntries, pendingMessages: [] },
		});
		assert.equal(summaryCalls, 1);
		assert.equal(result.continue, undefined, "must not force continue: true");
		assert.equal(result.entries.length, 2);
		assert.deepEqual(result.entries[0], priorDraft);
		assert.equal(result.entries[1].type, "compaction");
		assert.ok(
			result.entries[1].summary.startsWith("Compacted summary"),
			"the model's summary is kept as the head of the checkpoint",
		);
		assert.ok(
			result.entries[1].summary.includes("## Deterministic checkpoint appendix"),
			"the exactness layer is appended after it",
		);
		assert.equal(result.entries[1].firstKeptEntryId, "e3");
		assert.equal(h.statuses.at(-1), undefined, "clears status on success");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("turn_end skips mid-run compaction when nothing earlier, aborted, or already compacting", async () => {
	writeConfig({ threshold: 78 });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		const pi = install(makePi());
		let summaryCalls = 0;
		const streamSimple = () => {
			summaryCalls++;
			const stream = createAssistantMessageEventStream();
			const msg = makeAssistantResponse("Unused");
			stream.push({ type: "start", partial: msg });
			stream.push({ type: "done", reason: "stop", message: msg });
			return stream;
		};

		// Single turn within keepRecentTokens: nothing earlier to summarize.
		const single = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple,
		});
		const singleEntries = makeBoundaryContextEntries([
			{ id: "e1", role: "user", text: "short" },
			{ id: "e2", role: "assistant", text: "tool", toolCallId: "c1" },
			{ id: "e3", role: "toolResult", text: "ok", toolCallId: "c1" },
		]);
		const [singleRes] = await pi.fireTurnEnd(single.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries: singleEntries, pendingMessages: [] },
		});
		assert.equal(singleRes, undefined);
		assert.match(single.statuses.at(-1)!, /nothing earlier to compact yet/);

		// Non-completed outcome skips mid-run compaction.
		const aborted = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple,
		});
		const [abortedRes] = await pi.fireTurnEnd(aborted.ctx, {
			outcome: "aborted",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries: singleEntries, pendingMessages: [] },
		});
		assert.equal(abortedRes, undefined);
		assert.equal(aborted.statuses.at(-1), "compact before next prompt");

		// Prior compaction draft from another extension skips duplicate compaction.
		const dup = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple,
		});
		const [dupRes] = await pi.fireTurnEnd(dup.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [{ type: "compaction", summary: "other", firstKeptEntryId: "e2" }],
			context: { contextEntries: singleEntries, pendingMessages: [] },
		});
		assert.equal(dupRes, undefined);
		assert.equal(summaryCalls, 0);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("turn_end failure falls back gracefully without aborting the run", async () => {
	writeConfig({ threshold: 78 });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				throw new Error("summary backend down");
			},
		});
		const contextEntries = makeBoundaryContextEntries([
			{ id: "e1", role: "user", text: "old prompt " + "a".repeat(20_000) },
			{ id: "e2", role: "assistant", text: "calling tool", toolCallId: "c1" },
			{ id: "e3", role: "toolResult", text: "b".repeat(8_000), toolCallId: "c1" },
		]);
		const [res] = await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries, pendingMessages: [] },
		});
		assert.equal(res, undefined);
		assert.equal(h.statuses.at(-1), "mid-run compact failed");
		assert.equal(h.notifies.at(-1)?.kind, "warning");
		assert.match(h.notifies.at(-1)!.text, /Continuing without compaction/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("session_compact clears stale compact-before-next-prompt status", async () => {
	const pi = install(makePi());
	const h = makeCtx({ usage: { tokens: 90, contextWindow: 100 } });
	await pi.fireTurnEnd(h.ctx);
	assert.equal(h.statuses.at(-1), "compact before next prompt");
	pi.fireSessionCompact(h.ctx);
	assert.equal(h.statuses.at(-1), undefined);
});

test("align off removes only reserveTokens and keeps user keepRecentTokens", async () => {
	writeConfig({
		threshold: 78,
		alignPiThreshold: true,
		alignedReserveTokens: { "deepseek/deepseek-flash": 220_000 },
	});
	writePiSettings({
		compaction: {
			modelOverrides: {
				"deepseek/deepseek-flash": {
					reserveTokens: 220_000,
					keepRecentTokens: 32_000,
				},
			},
		},
	});
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("align off", h.ctx);
		assert.deepEqual(readPiSettings().compaction, {
			modelOverrides: {
				"deepseek/deepseek-flash": { keepRecentTokens: 32_000 },
			},
		});
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("reset reminds to /reload only when settings.json changed", async () => {
	writeConfig({
		threshold: 40,
		alignPiThreshold: true,
		alignedReserveTokens: { "deepseek/deepseek-flash": 600_000 },
	});
	writePiSettings({
		compaction: { modelOverrides: { "deepseek/deepseek-flash": { reserveTokens: 600_000 } } },
	});
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("reset", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /run \/reload to apply Pi settings/);

		await pi.command("compact-threshold").handler("reset", h.ctx);
		assert.doesNotMatch(h.notifies.at(-1)!.text, /\/reload/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("describePiTrigger handles disabled compaction and virtual models", async () => {
	writePiSettings({ compaction: { enabled: false } });
	try {
		const pi = install(makePi());
		const disabled = makeCtx({ usage: undefined });
		await pi.command("compact-threshold").handler("", disabled.ctx);
		assert.match(disabled.notifies.at(-1)!.text, /Pi built-in auto-compaction: disabled/);

		writePiSettings({ compaction: { enabled: true } });
		const virtual = makeCtx({
			model: { provider: "router", id: "auto", contextWindow: 0 },
			usage: { tokens: 50_000, contextWindow: 200_000 },
		});
		await pi.command("compact-threshold").handler("", virtual.ctx);
		assert.match(
			virtual.notifies.at(-1)!.text,
			/Pi built-in compaction triggers at 92% \(reserveTokens 16384, pi default\)/,
		);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("/compact-threshold getArgumentCompletions filters subcommands", () => {
	const pi = install(makePi());
	const cmd = pi.command("compact-threshold");
	assert.equal(cmd.getArgumentCompletions!("").length, 5);
	assert.deepEqual(
		cmd.getArgumentCompletions!("al").map((c: any) => c.value),
		["align on", "align off"],
	);
	assert.deepEqual(
		cmd.getArgumentCompletions!("align ").map((c: any) => c.value),
		["align on", "align off"],
	);
	assert.deepEqual(
		cmd.getArgumentCompletions!("re").map((c: any) => c.value),
		["reset"],
	);
	assert.deepEqual(
		cmd.getArgumentCompletions!("su").map((c: any) => c.value),
		["summarizer "],
	);
	assert.equal(cmd.getArgumentCompletions!("unknown"), null);
});

test("/compact-summary reports the cache-identical summariser and the prepare-ahead budget", async () => {
	writeConfig({ threshold: 78 });
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: { tokens: 800_000, contextWindow: 1_000_000 } });
		await pi.command("compact-summary").handler("", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /summariser lane/);
		assert.match(h.notifies.at(-1)!.text, /prompt pi-auto-compact\/cache-identical\/v1/);
		assert.match(h.notifies.at(-1)!.text, /prepare-ahead off/);
		assert.match(h.notifies.at(-1)!.text, /discarded cost: none yet/);

		await pi.command("compact-summary").handler("on", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /Prepare-ahead enabled/);
		const config = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
		assert.equal(config.prepareAhead.enabled, true);
	} finally {
		writeConfig({ threshold: 78 });
	}
});

test("turn_end ignores stale ctx.signal getter after session switch during compaction", async () => {
	writeConfig({ threshold: 78 });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		const pi = install(makePi());
		let stale = false;
		let resolveStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			resolveStarted = resolve;
		});
		let finishStream!: () => void;
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				const stream = createAssistantMessageEventStream();
				const msg = makeAssistantResponse("Stale summary");
				stream.push({ type: "start", partial: msg });
				finishStream = () => stream.push({ type: "done", reason: "stop", message: msg });
				resolveStarted();
				return stream;
			},
		});
		Object.defineProperty(h.ctx, "signal", {
			get() {
				if (stale) throw new Error("This extension ctx is stale after session replacement");
				return undefined;
			},
		});
		const contextEntries = makeBoundaryContextEntries([
			{ id: "e1", role: "user", text: "old " + "a".repeat(20_000) },
			{ id: "e2", role: "user", text: "keep " + "b".repeat(5_000) },
			{ id: "e3", role: "assistant", text: "call", toolCallId: "c1" },
			{ id: "e4", role: "toolResult", text: "out", toolCallId: "c1" },
		]);
		const pending = pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries, pendingMessages: [] },
		});
		await started;
		stale = true;
		pi.fireSessionStart(makeCtx({ usage: undefined }).ctx);
		finishStream();
		const [res] = await pending;
		assert.equal(res, undefined);
		assert.equal(h.notifies.length, 0);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("turn_end skips ephemeral preview draft IDs from earlier extensions when picking firstKeptEntryId", async () => {
	writeConfig({ threshold: 78 });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		const pi = install(makePi());
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				const stream = createAssistantMessageEventStream();
				const msg = makeAssistantResponse("Summary without preview id");
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				return stream;
			},
		});
		const persistedIds = new Set(["e1", "e2", "e3"]);
		h.ctx.sessionManager = {
			getEntry: (id: string) => (persistedIds.has(id) ? { id } : undefined),
		};
		const contextEntries = makeBoundaryContextEntries([
			{ id: "e1", role: "user", text: "old " + "a".repeat(20_000) },
			{ id: "e2", role: "assistant", text: "call", toolCallId: "c1" },
			{ id: "e3", role: "toolResult", text: "ok", toolCallId: "c1" },
			{ id: "preview-draft-id", role: "user", text: "ephemeral draft " + "d".repeat(8_000) },
		]);
		const [res] = await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [{ type: "custom_message", customType: "other", content: "ephemeral", display: false }],
			context: { contextEntries, pendingMessages: [] },
		});
		assert.equal(res.entries[1].type, "compaction");
		assert.equal(res.entries[1].firstKeptEntryId, "e2");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("turn_end preserves cumulative readFiles and modifiedFiles across fromHook compactions", async () => {
	writeConfig({ threshold: 78 });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 } });
	try {
		const pi = install(makePi());
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				const stream = createAssistantMessageEventStream();
				const msg = makeAssistantResponse("Second compaction summary");
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				return stream;
			},
		});
		const prevCompaction = {
			type: "compaction",
			id: "cmp-1",
			parentId: null,
			timestamp: new Date().toISOString(),
			summary: "First summary",
			firstKeptEntryId: "cmp-1",
			tokensBefore: 100_000,
			fromHook: true,
			details: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] },
		};
		const contextEntries = [
			{
				sourceEntry: prevCompaction,
				messages: [{ role: "compactionSummary", summary: "First summary", tokensBefore: 100_000, timestamp: Date.now() }],
			},
			...makeBoundaryContextEntries([
				{ id: "e1", role: "user", text: "turn 1 " + "a".repeat(20_000) },
				{ id: "e2", role: "user", text: "turn 2 " + "b".repeat(5_000) },
				{ id: "e3", role: "assistant", text: "call", toolCallId: "c1" },
				{ id: "e4", role: "toolResult", text: "ok", toolCallId: "c1" },
			]),
		];
		const [res] = await pi.fireTurnEnd(h.ctx, {
			outcome: "completed",
			toolResults: [{ role: "toolResult" }],
			entries: [],
			context: { contextEntries, pendingMessages: [] },
		});
		const details = res.entries[0].details as {
			readFiles: string[];
			modifiedFiles: string[];
			exactness?: { anchor_section_digest: string };
		};
		assert.deepEqual(
			{ readFiles: details.readFiles, modifiedFiles: details.modifiedFiles },
			{ readFiles: ["a.ts"], modifiedFiles: ["b.ts"] },
			"file operations survive the exactness appendix",
		);
		assert.match(
			details.exactness?.anchor_section_digest ?? "",
			/^[0-9a-f]{64}$/,
			"the layer records its evidence in the entry's details",
		);
		assert.match(res.entries[0].summary, /<read-files>\na\.ts\n<\/read-files>/);
		assert.match(res.entries[0].summary, /<modified-files>\nb\.ts\n<\/modified-files>/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

// --- Phase 4 (swarm-c6v4.6): forced extension-level arms --------------------
// Pure arms live in test/curator-phase4.ts; these drive the real turn_end and
// /compact-summary wiring with forced windows, caps and provider failures.

function phase4Stream(text: string, calls: { count: number }) {
	return () => {
		calls.count += 1;
		const stream = createAssistantMessageEventStream();
		const msg = makeAssistantResponse(text);
		stream.push({ type: "start", partial: msg });
		stream.push({ type: "done", reason: "stop", message: msg });
		return stream;
	};
}

function phase4Entries() {
	return makeBoundaryContextEntries([
		{ id: "e1", role: "user", text: "old prompt " + "a".repeat(20_000) },
		{ id: "e2", role: "assistant", text: "old answer" },
		{ id: "e3", role: "user", text: "keep turn " + "b".repeat(4_000) },
		{ id: "e4", role: "assistant", text: "calling tool", toolCallId: "c1" },
		{ id: "e5", role: "toolResult", text: "tool output", toolCallId: "c1" },
	]);
}

async function phase4Turn(pi: any, ctx: any, turnIndex: number, contextEntries: any = phase4Entries()) {
	const [res] = await pi.fireTurnEnd(ctx, {
		outcome: "completed",
		turnIndex,
		toolResults: [{ role: "toolResult" }],
		entries: [],
		context: { contextEntries, pendingMessages: [] },
	});
	return res;
}

test("phase4 failure: inflated summary aborts; fallback over cap warns and continues uncompacted (swarm-c6v4.6)", async () => {
	writeConfig({
		threshold: 78,
		failure: { enabled: true, maxAttempts: 1, maxResultTokens: 100, fallbackMaxChars: 8_000, failClosedOnExhaustion: false },
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		const calls = { count: 0 };
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: phase4Stream("x".repeat(12_000), calls),
		});
		const res = await phase4Turn(pi, h.ctx, 1);
		assert.equal(res, undefined, "inflated result is aborted, not checkpointed");
		assert.equal(calls.count, 1, "a shrink verdict does not burn extra summary calls");
		assert.equal(h.statuses.at(-1), "mid-run compact failed");
		assert.match(h.notifies.at(-1)!.text, /inflated result/);
		assert.match(h.notifies.at(-1)!.text, /deterministic fallback also failed/);
		assert.match(h.notifies.at(-1)!.text, /Continuing without compaction/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase4 failure: bounded retry then warn-and-continue-uncompacted; second attempt may recover (swarm-c6v4.6)", async () => {
	writeConfig({
		threshold: 78,
		failure: { enabled: true, maxAttempts: 2, maxNoProgressAttempts: 10, failClosedOnExhaustion: false },
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		let calls = 0;
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				calls += 1;
				throw new Error("summary backend down");
			},
		});
		const res = await phase4Turn(pi, h.ctx, 1);
		assert.equal(res, undefined, "exhausted retries continue uncompacted");
		assert.equal(calls, 2, "exactly maxAttempts summary calls at one boundary");
		assert.match(h.notifies.at(-1)!.text, /Mid-run auto-compact failed: summary backend down\. Continuing without compaction\./);
		const ledgerFile = join(agentDir, "pi-auto-compact-curator-ledger.jsonl");
		assert.ok(existsSync(ledgerFile), "breaker transitions are recorded in the curator ledger");
		const ledger = readFileSync(ledgerFile, "utf8");
		assert.match(ledger, /"failureClass":"provider-error"/);
		assert.match(ledger, /:attempt1/, "the retry rung is observable with its attempt key");
		assert.match(ledger, /:final/, "the exhaustion rung is observable with its attempt key");

		const pi2 = install(makePi());
		let calls2 = 0;
		const h2 = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				calls2 += 1;
				if (calls2 === 1) throw new Error("summary backend down");
				const stream = createAssistantMessageEventStream();
				const msg = makeAssistantResponse("Recovered summary");
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				return stream;
			},
		});
		const recovered = await phase4Turn(pi2, h2.ctx, 9);
		assert.equal(calls2, 2, "one failed attempt, one successful retry");
		assert.equal(recovered.entries[0].type, "compaction", "recovery checkpoints normally");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase4 failure: thrash breaker trips, names dominant consumer, pauses attempts (swarm-c6v4.6)", async () => {
	writeConfig({
		threshold: 78,
		failure: {
			enabled: true,
			maxAttempts: 1,
			maxNoProgressAttempts: 2,
			cooldownMs: 60_000,
			cooldownMsByClass: { "provider-error": 60_000 },
			failClosedOnExhaustion: false,
		},
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		let calls = 0;
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				calls += 1;
				throw new Error("summary backend down");
			},
		});
		const entries = () =>
			makeBoundaryContextEntries([
				{ id: "e1", role: "user", text: "old prompt " + "a".repeat(20_000) },
				{ id: "e2", role: "assistant", text: "calling tool", toolCallId: "c1" },
				{ id: "e3", role: "toolResult", text: "t".repeat(40_000), toolCallId: "c1" },
				{ id: "e4", role: "user", text: "keep turn " + "b".repeat(4_000) },
				{ id: "e5", role: "assistant", text: "next call", toolCallId: "c2" },
				{ id: "e6", role: "toolResult", text: "ok", toolCallId: "c2" },
			]);
		assert.equal(await phase4Turn(pi, h.ctx, 1, entries()), undefined);
		assert.equal(calls, 1);
		assert.equal(await phase4Turn(pi, h.ctx, 2, entries()), undefined);
		assert.equal(calls, 2, "the provider-error streak reaches maxNoProgressAttempts and trips");
		assert.equal(await phase4Turn(pi, h.ctx, 3, entries()), undefined);
		assert.equal(calls, 2, "no third summary call while the breaker is open");
		assert.equal(h.statuses.at(-1), "thrash breaker open");
		assert.match(h.notifies.at(-1)!.text, /Auto-compact paused: thrash breaker open \(provider-error/);
		assert.match(h.notifies.at(-1)!.text, /dominant consumer toolResult:bash/);
		assert.match(h.notifies.at(-1)!.text, /Continuing uncompacted/);

		await pi.command("compact-summary").handler("", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /phase4 reinject off · trigger off · failure ON/);
		assert.match(h.notifies.at(-1)!.text, /TRIPPED \(provider-error\)/);
		assert.match(h.notifies.at(-1)!.text, /dominant consumer toolResult:bash/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase4 reinject: bounded live block appended at compaction; mutated live file wins (swarm-c6v4.6)", async () => {
	const smallFile = join(agentDir, "small.txt");
	const bigFile = join(agentDir, "big.txt");
	writeFileSync(smallFile, "hello small file", "utf8");
	writeFileSync(bigFile, "BIG-FILE-SECRET " + "y".repeat(5_000), "utf8");
	writeConfig({
		threshold: 78,
		reinject: {
			enabled: true,
			standingInstructions: ["STAND-MARKER keep tests deterministic"],
			beadId: null,
			perItemCapTokens: 2_000,
			totalCapTokens: 8_000,
			fileSizeCapBytes: 1_000,
			maxRecentFiles: 20,
			maxSkills: 10,
			maxNegativeItems: 50,
		},
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		let calls = 0;
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: () => {
				calls += 1;
				// The live file store moves after the summary call starts; the
				// snapshot is gathered afterwards, so the new value must win.
				writeFileSync(smallFile, "CHANGED-AFTER-PREPARE", "utf8");
				const stream = createAssistantMessageEventStream();
				const msg = makeAssistantResponse("Compacted summary");
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
				return stream;
			},
		});
		const entry = (id: string, message: any) => ({
			sourceEntry: { type: "message", id, parentId: null, message },
			messages: [message],
		});
		const readCall = (callId: string, path: string) => ({
			...makeAssistantResponse("reading"),
			content: [
				{ type: "text", text: "reading" },
				{ type: "toolCall", id: callId, name: "read", arguments: { path, offset: 0, limit: 10 } },
			],
		});
		const readResult = (callId: string, text: string) => ({
			role: "toolResult",
			toolCallId: callId,
			toolName: "read",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: Date.now(),
		});
		const bashCall = {
			...makeAssistantResponse("calling tool"),
			content: [
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "c9", name: "bash", arguments: {} },
			],
		};
		const contextEntries = [
			entry("e1", { role: "user", content: "[skill:beads] start\nconsider ruled out: retrying the migration\nold prompt " + "a".repeat(20_000), timestamp: Date.now() }),
			entry("e2", readCall("c1", smallFile)),
			entry("e3", readResult("c1", "small output")),
			entry("e4", readCall("c2", bigFile)),
			entry("e5", readResult("c2", "big output")),
			entry("e6", { role: "user", content: "keep turn " + "b".repeat(4_000), timestamp: Date.now() }),
			entry("e7", bashCall),
			entry("e8", readResult("c9", "ok")),
		];
		const res = await phase4Turn(pi, h.ctx, 1, contextEntries);
		assert.equal(calls, 1);
		assert.equal(res.entries[0].type, "compaction");
		const summary = res.entries[0].summary as string;
		assert.match(summary, /Live re-injection/, "the bounded block is appended to the checkpoint");
		assert.match(summary, /STAND-MARKER keep tests deterministic/, "standing instructions ride live config");
		assert.match(summary, /CHANGED-AFTER-PREPARE/, "live file store re-derived at snapshot time, not summarised");
		assert.doesNotMatch(summary, /hello small file/, "the pre-summary file content is gone");
		assert.match(summary, /big\.txt — path-only/, "file above the size cap is path-only");
		assert.doesNotMatch(summary, /BIG-FILE-SECRET/, "oversized file content never enters the block");
		assert.match(summary, /already-read/, "negative state: already-read present");
		assert.match(summary, /already-tried/, "negative state: already-tried present");
		assert.match(summary, /already-ruled-out/, "negative state: already-ruled-out present");
		assert.match(summary, /ruled out: retrying the migration/);
		assert.match(summary, /### skill\nbeads/, "invoked skill re-derived from live messages");
		const details = res.entries[0].details as any;
		assert.equal(details.reinject.enabled, true);
		assert.ok(details.reinject.totalEstimatedTokens <= 8_000, "total cap asserted in details");
		assert.ok(details.reinject.items.every((item: any) => item.estimatedTokens <= 2_000), "per-item cap asserted in details");
		assert.ok(
			details.reinject.items.some((item: any) => item.kind === "recent-file" && item.pathOnly),
			"path-only recent file recorded in details",
		);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase4 trigger: absolute cap fires below percentage at ~1M; overhead floor holds small window (swarm-c6v4.6)", async () => {
	writeConfig({
		threshold: 78,
		trigger: { enabled: true, absoluteCapTokens: 200_000, overheadTokens: 10_000, minBodyTokens: 8_000 },
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		const underCalls = { count: 0 };
		const under = makeCtx({
			usage: { tokens: 150_000, contextWindow: 1_000_000 },
			streamSimple: phase4Stream("Compacted summary", underCalls),
		});
		assert.equal(await phase4Turn(pi, under.ctx, 1), undefined, "below the 200k absolute cap nothing fires");
		assert.equal(underCalls.count, 0);
		const overCalls = { count: 0 };
		const over = makeCtx({
			usage: { tokens: 250_000, contextWindow: 1_000_000 },
			streamSimple: phase4Stream("Compacted summary", overCalls),
		});
		const overRes = await phase4Turn(pi, over.ctx, 2);
		assert.equal(overCalls.count, 1, "250k crosses the absolute cap long before 78 percent");
		assert.equal(overRes.entries[0].type, "compaction");

		// Small window: 40 percent of 50k is 20k, but the overhead floor
		// (25k fixed + 8k minimum body) raises the trigger to 33k so a
		// compaction cannot refill inevitably.
		writeConfig({
			threshold: 40,
			trigger: { enabled: true, absoluteCapTokens: 200_000, overheadTokens: 25_000, minBodyTokens: 8_000 },
		});
		const pi2 = install(makePi());
		const smallCalls = { count: 0 };
		const small = makeCtx({
			usage: { tokens: 25_000, contextWindow: 50_000 },
			streamSimple: phase4Stream("Compacted summary", smallCalls),
		});
		assert.equal(
			await phase4Turn(pi2, small.ctx, 1),
			undefined,
			"25k is past 40 percent of 50k but below the 33k overhead floor",
		);
		assert.equal(smallCalls.count, 0);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase4 /compact-summary reports reinject/trigger/failure switches and the breaker (swarm-c6v4.6)", async () => {
	writeConfig({
		threshold: 78,
		reinject: { enabled: true },
		trigger: { enabled: true },
		failure: { enabled: true },
	});
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: { tokens: 800_000, contextWindow: 1_000_000 } });
		await pi.command("compact-summary").handler("", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /phase4 reinject ON · trigger ON · failure ON/);
		assert.match(h.notifies.at(-1)!.text, /curator breaker attempts 0/);
	} finally {
		writeConfig({ threshold: 78 });
	}
});


// --- Phase 5 (swarm-c6v4.7): forced extension-level arms --------------------
// Pure arms live in test/curator-phase5.ts; these drive the real turn_end,
// session_before_compact, session_before_tree and session_compact wiring.

function phase5Stream(texts: string[], calls: { count: number }, captured?: Array<{ context: any; options: any }>) {
	return (_model: any, context: any, options: any) => {
		captured?.push({ context, options });
		const text = texts[Math.min(calls.count, texts.length - 1)]!;
		calls.count += 1;
		const stream = createAssistantMessageEventStream();
		const msg = makeAssistantResponse(text);
		stream.push({ type: "start", partial: msg });
		stream.push({ type: "done", reason: "stop", message: msg });
		return stream;
	};
}

function phase5PinEntries() {
	return makeBoundaryContextEntries([
		{ id: "e1", role: "user", text: "\"pin\": \"v1.4.0-apothic.1\"\nold prompt " + "a".repeat(20_000) },
		{ id: "e2", role: "assistant", text: "\"pin\": \"v1.4.0-apothic.2\" updated", toolCallId: "c1" },
		{ id: "e3", role: "toolResult", text: "t".repeat(40_000), toolCallId: "c1" },
		{ id: "e4", role: "user", text: "keep turn " + "b".repeat(4_000) },
		{ id: "e5", role: "assistant", text: "calling tool", toolCallId: "c2" },
		{ id: "e6", role: "toolResult", text: "tool output", toolCallId: "c2" },
	]);
}

async function phase5Turn(pi: any, ctx: any, turnIndex: number, contextEntries: any = phase5PinEntries()) {
	const [res] = await pi.fireTurnEnd(ctx, {
		outcome: "completed",
		turnIndex,
		toolResults: [{ role: "toolResult" }],
		entries: [],
		context: { contextEntries, pendingMessages: [] },
	});
	return res;
}

test("phase5 gate: superseded-as-active rejected, bounded retry recovers, ledger records verdicts (swarm-c6v4.7)", async () => {
	writeConfig({
		threshold: 78,
		exactness: { enabled: true },
		gate: { enabled: true, maxAttempts: 2, failClosedOnExhaustion: false },
		editLedger: { enabled: true },
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		const calls = { count: 0 };
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: phase5Stream(["The pin is v1.4.0-apothic.1.", "The pin is v1.4.0-apothic.2. Work continues."], calls),
		});
		const res = await phase5Turn(pi, h.ctx, 1);
		assert.equal(calls.count, 2, "gate rejection burns exactly one bounded retry");
		assert.equal(res.entries[0].type, "compaction", "recovered candidate checkpoints");
		const ledgerFile = join(agentDir, "pi-auto-compact-edit-ledger.jsonl");
		assert.ok(existsSync(ledgerFile), "edit ledger file written");
		const ledger = readFileSync(ledgerFile, "utf8");
		assert.match(ledger, /"kind":"acceptance-gate"/);
		assert.match(ledger, /superseded-as-active/, "rejection names the failed check");
		assert.match(ledger, /gate accepted/, "recovery verdict recorded");
		assert.match(ledger, /The pin is v1\.4\.0-apothic\.1\./, "ledger carries the rejected before-text");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase5 gate: fail-closed exhaustion applies nothing and names the failure (swarm-c6v4.7)", async () => {
	writeConfig({
		threshold: 78,
		exactness: { enabled: true },
		gate: { enabled: true, maxAttempts: 1, failClosedOnExhaustion: true },
		standard: { enabled: true },
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		const calls = { count: 0 };
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: phase5Stream(["The pin is v1.4.0-apothic.1."], calls),
		});
		const res = await phase5Turn(pi, h.ctx, 1);
		assert.equal(res, undefined, "fail-closed applies no checkpoint");
		assert.equal(calls.count, 1);
		assert.equal(h.statuses.at(-1), "mid-run compact failed");
		assert.match(h.notifies.at(-1)!.text, /acceptance gate and fail-closed/);
		assert.match(h.notifies.at(-1)!.text, /superseded-as-active/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase5 agency: stuck lane is suppressed before any summary call (swarm-c6v4.7)", async () => {
	writeConfig({ threshold: 78, agency: { enabled: true } });
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		const calls = { count: 0 };
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: phase5Stream(["should never be produced"], calls),
		});
		const entries = makeBoundaryContextEntries([
			{ id: "e1", role: "user", text: "Error: first failure\nError: second failure\nException: third failure\nold prompt " + "a".repeat(20_000) },
			{ id: "e2", role: "assistant", text: "calling tool", toolCallId: "c1" },
			{ id: "e3", role: "toolResult", text: "t".repeat(40_000), toolCallId: "c1" },
			{ id: "e4", role: "user", text: "keep turn " + "b".repeat(4_000) },
			{ id: "e5", role: "assistant", text: "calling tool", toolCallId: "c2" },
			{ id: "e6", role: "toolResult", text: "tool output", toolCallId: "c2" },
		]);
		const res = await phase5Turn(pi, h.ctx, 1, entries);
		assert.equal(res, undefined, "suppressed: no compaction draft");
		assert.equal(calls.count, 0, "suppression happens before any summary call");
		assert.equal(h.statuses.at(-1), "compact deferred by agency rubric");
		assert.match(h.notifies.at(-1)!.text, /suppressed by tiered agency.*mid-stuck-state/);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase5 hooks+standard: archive written, preservation and standard clauses reach the summariser (swarm-c6v4.7)", async () => {
	const summary = ["## Original Request", "- do the work", "", "## Errors and Fixes", "- none", "", "## Completed Actions", "1. 2026-12-11 edited curator/gate.ts:124", "", "## Active State", "- cwd: unknown", "", "## Decisions and Constraints", "- none", "", "## UNVERIFIED", "- none", "", "## Current Work", "- working", "", "## Open Work and Next Step", "- \"continue\""].join("\n");
	writeConfig({
		threshold: 78,
		standard: { enabled: true },
		hooks: { enabled: true, archiveDir: "phase5-archive", summariseMaxOutputTokens: 12345, summariseDeadlineMs: 60000 },
	});
	writePiSettings({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } });
	try {
		const pi = install(makePi());
		const calls = { count: 0 };
		const captured: Array<{ context: any; options: any }> = [];
		const h = makeCtx({
			usage: { tokens: 800_000, contextWindow: 1_000_000 },
			streamSimple: phase5Stream([summary], calls, captured),
		});
		const res = await phase5Turn(pi, h.ctx, 1);
		assert.equal(res.entries[0].type, "compaction");
		const promptJson = JSON.stringify(captured[0]!.context);
		assert.match(promptJson, /Preservation instruction/, "deterministic preservation instruction injected");
		assert.match(promptJson, /CONTENT STANDARD/, "summary standard addendum injected");
		assert.match(promptJson, /EPISTEMIC STANCE/, "epistemic stance clause injected");
		const archiveDir = join(agentDir, "phase5-archive");
		assert.ok(existsSync(archiveDir), "pre-compact archive dir created");
		const files = (await import("node:fs")).readdirSync(archiveDir).filter((f: string) => f.endsWith(".jsonl"));
		assert.equal(files.length, 1, "exactly one archive file");
		const archive = JSON.parse(readFileSync(join(archiveDir, files[0]!), "utf8"));
		assert.equal(archive.boundary, "turn_end");
		assert.match(archive.archiveText, /v1\.4\.0-apothic\.1/, "archive carries the region verbatim");
		assert.match(archive.instruction, /ACTIVE pin: v1\.4\.0-apothic\.2/, "archive instruction names the active value");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("phase5 hooks: post-compact reinjects standing state, tree plan appends only, status reports switches (swarm-c6v4.7)", async () => {
	writeConfig({
		threshold: 78,
		hooks: { enabled: true, postCompact: true, planAugment: true },
		reinject: { enabled: true, standingInstructions: ["Run tests before landing."] },
		agency: { enabled: true },
	});
	try {
		const pi = install(makePi());
		const h = makeCtx({ usage: { tokens: 800_000, contextWindow: 1_000_000 } });
		pi.fireSessionCompact(h.ctx);
		const sent = pi.sentMessages();
		assert.equal(sent.length, 1, "authoritative state re-injected exactly once");
		assert.equal(sent[0]!.message.customType, "pi-auto-compact/authoritative-state");
		assert.match(sent[0]!.message.content, /Run tests before landing\./);
		const tree = await pi.fireSessionBeforeTree({ preparation: { customInstructions: "caller plan" } }, h.ctx);
		assert.ok(tree, "tree hook returns an override");
		assert.equal(tree.replaceInstructions, undefined, "scheme never replaced");
		assert.match(tree.customInstructions, /^caller plan/, "caller instructions stay first");
		assert.match(tree.customInstructions, /Preservation \(hook\)/, "preservation clauses appended");
		await pi.command("compact-summary").handler("", h.ctx);
		assert.match(h.notifies.at(-1)!.text, /phase5 gate off · standard off · hooks ON · agency ON · edits off/);
		assert.match(h.notifies.at(-1)!.text, /agency fires 0 · suppressions 0/);
	} finally {
		writeConfig({ threshold: 78 });
	}
});

test("package.json pi.extensions names only factory entry points; masking.ts is not an entry (swarm-pnjv)", () => {
	const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
	const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
		pi?: { extensions?: unknown };
	};
	const entries = pkg.pi?.extensions;
	assert.ok(Array.isArray(entries) && entries.length > 0, "package.json pi.extensions must be a non-empty array");
	const matched: string[] = [];
	for (const entry of entries as unknown[]) {
		assert.equal(typeof entry, "string", "every pi.extensions entry must be a string path");
		const star = (entry as string).indexOf("*");
		if (star === -1) {
			matched.push(entry as string);
			continue;
		}
		assert.equal((entry as string).indexOf("*", star + 1), -1, `only simple single-* globs are expanded by this arm: ${entry}`);
		const prefix = (entry as string).slice(0, star);
		const suffix = (entry as string).slice(star + 1);
		const lastSlash = prefix.lastIndexOf("/");
		const dirPart = lastSlash >= 0 ? prefix.slice(0, lastSlash + 1) : "./";
		const basePrefix = lastSlash >= 0 ? prefix.slice(lastSlash + 1) : prefix;
		const dirAbs = join(repoRoot, dirPart);
		const hits = readdirSync(dirAbs)
			.filter((name) => name.startsWith(basePrefix) && name.endsWith(suffix))
			.sort();
		assert.ok(hits.length > 0, `pi.extensions glob matched no files: ${entry}`);
		for (const name of hits) matched.push(join(dirPart, name));
	}
	const normalized = matched.map((p) => p.replace(/^\.\//, ""));
	assert.ok(
		normalized.includes("extensions/auto-compact.ts"),
		`expansion must reach the real entry point; matched: ${normalized.join(", ")}`,
	);
	assert.ok(
		!normalized.includes("extensions/masking.ts"),
		`extensions/masking.ts is a library with no default factory and must not be a pi.extensions entry; pi.extensions=${JSON.stringify(entries)} matched: ${normalized.join(", ")}`,
	);
	for (const rel of normalized) {
		const abs = join(repoRoot, rel);
		assert.ok(existsSync(abs), `pi.extensions entry exists on disk: ${rel}`);
		assert.match(
			readFileSync(abs, "utf8"),
			/^\s*export\s+default\b/m,
			`pi.extensions entry must export a default factory (Pi fails to load it otherwise): ${rel}`,
		);
	}
});
