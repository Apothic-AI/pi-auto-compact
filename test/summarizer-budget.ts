/**
 * swarm-4sto8 (COMPCAP-20261213): the OUTPUT budget of a summary call must
 * follow the SUMMARIZER model's own maxTokens, per model, like modelThresholds.
 *
 * Object truth at the seam:
 * - With a summarizer configured (live: `summarizer.model =
 *   muse-code/muse-ember-1.1`, no thinking => session `max`), the extension
 *   routes through Pi's `compact()` (extensions/auto-compact.ts, both the
 *   mid-run turn_end site and the session_before_compact site). Pi's
 *   `createSummarizationOptions` never sets `maxTokens`, so NOTHING in the
 *   extension pins the call's output budget: `streamSimple` receives no
 *   `maxTokens` at all, and the effective ceiling is whatever the provider /
 *   pi-ai layer defaults to when the option is absent (pi-ai
 *   `buildBaseOptions`: `options?.maxTokens ?? model.maxTokens`, then clamped
 *   to the context window). The extension cannot see, assert, or bound it.
 * - The same configured call carries the session's thinking level (`max`)
 *   as the summarizer's reasoning effort, so reasoning tokens are charged
 *   against that unpinned ceiling before any summary text is emitted.
 *
 * These arms pin the contract at the streamSimple boundary with a fake
 * completion that enforces a provider-style wall: it stops with
 * `stopReason: "length"` when the reply would exceed the effective ceiling
 * (`options.maxTokens` when the caller set one, else the provider default),
 * exactly the failure classification Pi turns into "generation hit the token
 * cap and the summary is incomplete".
 *
 * RED (pre-fix): the configured Ember-shaped summarizer (own maxTokens 131072,
 * provider default 8192 when uncapped, summary needs 20000) is called with NO
 * maxTokens, so the fake provider stops at 8192 and the compaction fails
 * incomplete. Arm 1 asserts that shape (it fails pre-fix on the recorded
 * maxTokens AND on the missing compaction).
 * GREEN (post-fix): the call carries the summarizer model's own maxTokens
 * (131072), never above it, and the summary lands.
 *
 * Preserved when unconfigured: with no summarizer configured the call must
 * stay byte-identical to legacy behaviour — the extension passes no maxTokens
 * and Pi's own default applies (arm 2). A per-model override may pin a
 * SMALLER budget, clamped to the summarizer's own cap (arm 3); a budget
 * above the summarizer's cap clamps down to it (arm 4). Failure
 * classification is untouched: a length stop still fails loudly, never
 * becomes a checkpoint (arm 5).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { after, test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";

const agentDir = mkdtempSync(join(tmpdir(), "pi-auto-compact-budget-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, { recursive: true, force: true }));
const CONFIG_FILE = join(agentDir, "pi-auto-compact.json");
const SETTINGS_FILE = join(agentDir, "settings.json");

/** Session lane: an Ember-shaped lane (1M window, 131072 output cap). */
const SESSION_MODEL = {
	provider: "muse-code",
	id: "muse-ember-1.1",
	reasoning: true,
	contextWindow: 1_000_000,
	maxTokens: 131072,
};
/** A second summarizer target with a SMALLER own cap, for clamp arms. */
const SMALL_SUMMARIZER = {
	provider: "acme",
	id: "small-summarizer",
	reasoning: true,
	contextWindow: 1_000_000,
	maxTokens: 16384,
};

/** Summary this fake provider emits when the ceiling allows it. */
const SUMMARY_TEXT = "checkpoint summary " + "x".repeat(20_000);
/** Provider-side default applied by the fake when the caller sets no cap. */
const PROVIDER_DEFAULT_TOKENS = 8192;

const { default: createExtension } = await import("../extensions/auto-compact.ts");

type Handler = (event: any, ctx: any) => any;

function makePi() {
	const events = new Map<string, Handler[]>();
	const commands = new Map<string, Handler>();
	const pi = {
		on(name: string, handler: Handler) {
			if (!events.has(name)) events.set(name, []);
			events.get(name)!.push(handler);
		},
		registerCommand(name: string, def: { handler: Handler }) {
			commands.set(name, def.handler);
		},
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

function install(pi: ReturnType<typeof makePi>) {
	createExtension(pi.pi as any);
	return {
		fireTurnEnd: async (ctx: any, event: any = {}) => {
			const results = [];
			for (const h of pi.events.get("turn_end")!) results.push(await h(event, ctx));
			return results;
		},
		fireSessionBeforeCompact: async (event: any, ctx: any) => {
			const results = [];
			for (const handler of pi.events.get("session_before_compact")!) {
				results.push(await handler(event, ctx));
			}
			return results[0];
		},
	};
}

function makeAssistantResponse(text: string, stopReason: string = "stop"): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: SESSION_MODEL.provider,
		model: SESSION_MODEL.id,
		content: [{ type: "text", text }],
		stopReason: stopReason as AssistantMessage["stopReason"],
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	} as AssistantMessage;
}

interface RecordedCall {
	model: any;
	options: any;
}

/**
 * Fake provider completion. Enforces the effective output ceiling the way a
 * provider does: `options.maxTokens` when the caller set one, else the
 * provider default. A reply that needs more than the ceiling stops with
 * `length` (partial text) — Pi maps that to "generation hit the token cap".
 */
function makeCappedStream(calls: RecordedCall[]) {
	return (model: any, _context: any, options: any) => {
		calls.push({ model, options });
		const ceiling =
			typeof options?.maxTokens === "number" && Number.isFinite(options.maxTokens)
				? options.maxTokens
				: PROVIDER_DEFAULT_TOKENS;
		const needed = 20_000;
		const truncated = needed > ceiling;
		const stream = createAssistantMessageEventStream();
		const msg = makeAssistantResponse(truncated ? SUMMARY_TEXT.slice(0, 4000) : SUMMARY_TEXT, truncated ? "length" : "stop");
		msg.provider = model.provider;
		msg.model = model.id;
		stream.push({ type: "start", partial: msg });
		stream.push({ type: "done", reason: truncated ? "length" : "stop", message: msg });
		return stream;
	};
}

function findModel(provider: string, id: string) {
	if (provider === SESSION_MODEL.provider && id === SESSION_MODEL.id) return SESSION_MODEL;
	if (provider === SMALL_SUMMARIZER.provider && id === SMALL_SUMMARIZER.id) return SMALL_SUMMARIZER;
	return undefined;
}

function writeConfig(value: Record<string, unknown>) {
	writeFileSync(CONFIG_FILE, JSON.stringify(value, null, 2), "utf8");
}

function makeCtx(calls: RecordedCall[], opts: { model?: any; thinkingLevel?: string } = {}) {
	const harness: any = {
		statuses: [] as (string | undefined)[],
		notifies: [] as { text: string; kind: string }[],
	};
	harness.ctx = {
		hasUI: true,
		model: opts.model ?? SESSION_MODEL,
		thinkingLevel: opts.thinkingLevel ?? "max",
		modelRegistry: {
			streamSimple: makeCappedStream(calls),
			find: findModel,
			getAll: () => [SESSION_MODEL, SMALL_SUMMARIZER],
		},
		getContextUsage: () => ({ tokens: 800_000, contextWindow: 1_000_000 }),
		compact(_handlers: unknown) {},
		ui: {
			setStatus: (_key: string, text: string | undefined) => {
				harness.statuses.push(text);
			},
			notify: (text: string, kind: string) => {
				harness.notifies.push({ text, kind });
			},
			theme: { fg: (_kind: string, text: string) => text },
		},
	};
	return harness;
}

function makeEntries() {
	const boundary = (
		id: string,
		message: any,
	) => ({
			sourceEntry: {
				type: "message",
				id,
				parentId: null,
				timestamp: new Date().toISOString(),
				message,
			},
			messages: [message],
		});
	const user = (text: string) => ({ role: "user", content: text, timestamp: Date.now() });
	return [
		boundary("e1", user("old prompt " + "a".repeat(20_000))),
		boundary("e2", makeAssistantResponse("old answer")),
		boundary("e3", user("keep turn " + "b".repeat(4_000))),
		boundary("e4", {
			...makeAssistantResponse("calling tool"),
			content: [
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
			],
		}),
		boundary("e5", {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "bash",
			content: [{ type: "text", text: "tool output" }],
			isError: false,
			timestamp: Date.now(),
		}),
	];
}

function makePreparation() {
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

function turnEndEvent() {
	return {
		outcome: "completed",
		toolResults: [{ role: "toolResult" }],
		entries: [],
		context: { contextEntries: makeEntries(), pendingMessages: [] },
	};
}

test("configured summarizer: OUTPUT budget follows the SUMMARIZER model's own maxTokens (swarm-4sto8)", async () => {
	// Live shape: summarizer.model set, no thinking => session thinking (`max`).
	writeConfig({ threshold: 78, summarizer: { model: "muse-code/muse-ember-1.1" } });
	writeFileSync(SETTINGS_FILE, JSON.stringify({ compaction: { keepRecentTokens: 1_000 } }), "utf8");
	try {
		const pi = install(makePi());
		const calls: RecordedCall[] = [];
		const h = makeCtx(calls);
		const [result] = await pi.fireTurnEnd(h.ctx, turnEndEvent());
		assert.equal(calls.length, 1, "one summary call");
		assert.equal(calls[0]!.model.id, "muse-ember-1.1", "the configured summarizer model summarises");
		assert.equal(
			calls[0]!.options.maxTokens,
			SESSION_MODEL.maxTokens,
			"the summary call carries the SUMMARIZER model's own maxTokens, not an absent/provider-default cap",
		);
		assert.equal(result.entries[0].type, "compaction", "compaction lands instead of failing incomplete at the cap");

		// Pi's own trigger path (session_before_compact) carries the same budget.
		const calls2: RecordedCall[] = [];
		const h2 = makeCtx(calls2);
		const sbc = await pi.fireSessionBeforeCompact({ preparation: makePreparation() }, h2.ctx);
		assert.equal(calls2.length, 1);
		assert.equal(calls2[0]!.options.maxTokens, SESSION_MODEL.maxTokens, "session_before_compact path pins the same budget");
		assert.ok(String(sbc.compaction.summary).startsWith("checkpoint summary"), "summary lands on the Pi-triggered path");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("unconfigured summarizer: legacy behaviour byte-identical — no maxTokens imposed (swarm-4sto8)", async () => {
	writeConfig({ threshold: 78 });
	writeFileSync(SETTINGS_FILE, JSON.stringify({ compaction: { keepRecentTokens: 1_000 } }), "utf8");
	try {
		const pi = install(makePi());
		const calls: RecordedCall[] = [];
		const h = makeCtx(calls);
		await pi.fireTurnEnd(h.ctx, turnEndEvent());
		assert.equal(calls.length, 1);
		assert.equal(
			calls[0]!.options.maxTokens,
			undefined,
			"unconfigured keeps Pi's own legacy path exactly: the extension sets no output budget",
		);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("per-model override pins a SMALLER budget for its session model, clamped by the summarizer cap (swarm-4sto8)", async () => {
	writeConfig({
		threshold: 78,
		summarizer: {
			model: "muse-code/muse-ember-1.1",
			maxTokens: 32_768,
			modelOverrides: {
				"acme/small-summarizer": { model: "acme/small-summarizer", maxTokens: 999_999 },
			},
		},
	});
	writeFileSync(SETTINGS_FILE, JSON.stringify({ compaction: { keepRecentTokens: 1_000 } }), "utf8");
	try {
		const pi = install(makePi());
		// Session model = the Ember lane: top-level budget applies.
		const calls: RecordedCall[] = [];
		const h = makeCtx(calls);
		await pi.fireTurnEnd(h.ctx, turnEndEvent());
		assert.equal(calls[0]!.options.maxTokens, 32_768, "configured smaller budget is honoured");

		// Session model = the small summarizer's own lane: its override asks for
		// more than its cap; the budget clamps DOWN to the summarizer's own cap.
		const calls2: RecordedCall[] = [];
		const h2 = makeCtx(calls2, { model: SMALL_SUMMARIZER });
		await pi.fireTurnEnd(h2.ctx, turnEndEvent());
		assert.equal(calls2[0]!.model.id, "small-summarizer");
		assert.equal(
			calls2[0]!.options.maxTokens,
			SMALL_SUMMARIZER.maxTokens,
			"a budget above the summarizer's own cap clamps to that cap, never above it",
		);
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});

test("length stop still fails loudly — failure classification preserved (swarm-4sto8)", async () => {
	// Configured budget deliberately below what the summary needs: the call
	// must fail incomplete exactly as before, never land a partial checkpoint.
	writeConfig({ threshold: 78, summarizer: { model: "muse-code/muse-ember-1.1", maxTokens: 1024 } });
	writeFileSync(SETTINGS_FILE, JSON.stringify({ compaction: { keepRecentTokens: 1_000 } }), "utf8");
	try {
		const pi = install(makePi());
		const calls: RecordedCall[] = [];
		const h = makeCtx(calls);
		const [result] = await pi.fireTurnEnd(h.ctx, turnEndEvent());
		assert.equal(calls[0]!.options.maxTokens, 1024);
		assert.equal(result, undefined, "no compaction draft from a truncated summary");
		assert.match(h.notifies.at(-1)!.text, /Continuing without compaction/, "mid-run path fails open with the same notice");

		const sbc = await pi.fireSessionBeforeCompact({ preparation: makePreparation() }, h.ctx);
		assert.deepEqual(sbc, { cancel: true }, "configured-summarizer path still cancels loudly instead of persisting a partial summary");
	} finally {
		writeConfig({ threshold: 78 });
		rmSync(SETTINGS_FILE, { force: true });
	}
});
