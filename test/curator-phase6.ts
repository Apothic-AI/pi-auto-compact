/**
 * DETERMINISTIC - Phase 6 (swarm-c6v4.8) shadow-mode arms.
 *
 * Shadow mode is opt-in (shadow.enabled in pi-auto-compact.json). When it is
 * on, a compaction/mask that WOULD apply is logged as a proposal and nothing
 * is applied: no compaction entry, no context edit, no spill file, no edit
 * ledger row - and a real transcript file on disk stays byte-identical.
 * When the block is unset/disabled, the same fixtures apply exactly as the
 * Phase 5 build did. Every arm below runs the same fixture in both modes so
 * the apply-nothing claim is a comparison, not an assumption.
 *
 * Runs with plain Node (>=22.18 / >=23.6 native TS type stripping) against a
 * throwaway PI_CODING_AGENT_DIR; the summariser is a fake stream, so there
 * are zero network calls.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { after, test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	DEFAULT_SHADOW_CONFIG,
	SHADOW_LOG_FILENAME,
	appendShadowLog,
	buildShadowProposal,
	buildShadowScores,
	normaliseShadowConfig,
	readShadowProposals,
	resolveShadowLogFile,
	type ShadowProposal,
} from "../curator/shadow.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-auto-compact-phase6-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, { recursive: true, force: true }));

const CONFIG_FILE = join(agentDir, "pi-auto-compact.json");
const SETTINGS_FILE = join(agentDir, "settings.json");
const SHADOW_DIR = join(agentDir, "shadow-logs");
const SHADOW_LOG = join(SHADOW_DIR, SHADOW_LOG_FILENAME);
const MASK_LEDGER = join(agentDir, "pi-auto-compact-mask-ledger.jsonl");
const EDIT_LEDGER = join(agentDir, "pi-auto-compact-edit-ledger.jsonl");
const TRANSCRIPT = join(agentDir, "shadow-transcript.jsonl");

const { default: createExtension } = await import("../extensions/auto-compact.ts");

const MODEL = { provider: "deepseek", id: "deepseek-flash", contextWindow: 1_000_000 };

function transcriptProvenance(): { sha256: string; entries: number } {
	const raw = readFileSync(TRANSCRIPT, "utf8");
	return {
		sha256: createHash("sha256").update(raw, "utf8").digest("hex"),
		entries: raw.split("\n").filter((line) => line.trim().length > 0).length,
	};
}

function writeTranscript(): void {
	const lines = [
		{ type: "message", id: "t1", message: { role: "user", content: "start" } },
		{ type: "message", id: "t2", message: { role: "assistant", content: [{ type: "text", text: "working" }] } },
		{ type: "message", id: "t3", message: { role: "toolResult", content: [{ type: "text", text: "output" }] } },
	];
	writeFileSync(TRANSCRIPT, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
}

function writeConfig(value: Record<string, unknown>): void {
	writeFileSync(CONFIG_FILE, JSON.stringify(value, null, 2), "utf8");
}

function writePiSettings(): void {
	writeFileSync(
		SETTINGS_FILE,
		JSON.stringify({ compaction: { keepRecentTokens: 1_000 }, retry: { enabled: false } }),
		"utf8",
	);
}

/** Remove every side-effect artifact the extension can produce, so each arm starts from an empty disk state. */
function resetArtifacts(): void {
	for (const target of [
		SHADOW_DIR,
		join(agentDir, "pi-auto-compact-spill"),
		join(agentDir, "spill-shadow"),
		join(agentDir, "spill-control"),
		join(agentDir, "spill-ingest-shadow"),
		join(agentDir, "spill-ingest-control"),
		MASK_LEDGER,
		EDIT_LEDGER,
		join(agentDir, "pi-auto-compact-curator-ledger.jsonl"),
		join(agentDir, "pi-auto-compact-prepare-ledger.jsonl"),
	]) {
		rmSync(target, { recursive: true, force: true });
	}
	writeTranscript();
	writePiSettings();
}

function proposals(): ShadowProposal[] {
	return readShadowProposals(SHADOW_LOG);
}

function listFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listFiles(full));
		else out.push(full);
	}
	return out;
}

// --- mock Pi surface (mirrors test/smoke.ts, trimmed to what these arms fire) ---

type Handler = (event: any, ctx: any) => any;

interface MockPi {
	pi: any;
	events: Map<string, Handler[]>;
	commands: Map<string, { description: string; handler: Handler }>;
}

function makePi(): MockPi {
	const events = new Map<string, Handler[]>();
	const commands = new Map<string, { description: string; handler: Handler }>();
	const pi = {
		on(name: string, handler: Handler) {
			if (!events.has(name)) events.set(name, []);
			events.get(name)!.push(handler);
		},
		registerCommand(name: string, def: { description: string; handler: Handler }) {
			commands.set(name, def);
		},
		sendMessage() {},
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

function install(mock: MockPi) {
	createExtension(mock.pi);
	return {
		fireInput: (event: any, ctx: any) =>
			mock.events.get("input")![0]!({ source: "interactive", ...event }, ctx),
		fireTurnEnd: async (ctx: any, event: any = {}) => {
			const results = [];
			for (const h of mock.events.get("turn_end")!) results.push(await h(event, ctx));
			return results;
		},
		fireSessionBeforeCompact: async (event: any, ctx: any) => {
			const results = [];
			for (const h of mock.events.get("session_before_compact")!) results.push(await h(event, ctx));
			return results[0];
		},
		fireToolResult: (event: any, ctx: any) => mock.events.get("tool_result")![0]!(event, ctx),
		command: (name: string) => mock.commands.get(name)!,
	};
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

function pinEntries() {
	return makeBoundaryContextEntries([
		{ id: "e1", role: "user", text: "pin v1.4.0-apothic.1\nport: 3307\nold prompt " + "a".repeat(20_000) },
		{ id: "e2", role: "assistant", text: "pin v1.4.0-apothic.2 updated", toolCallId: "c1" },
		{ id: "e3", role: "toolResult", text: "t".repeat(40_000), toolCallId: "c1" },
		{ id: "e4", role: "user", text: "keep turn " + "b".repeat(4_000) },
		{ id: "e5", role: "assistant", text: "calling tool", toolCallId: "c2" },
		{ id: "e6", role: "toolResult", text: "tool output", toolCallId: "c2" },
	]);
}

function phase6Stream(texts: string[], calls: { count: number }) {
	return (_model: any, _context: any, _options: any) => {
		const text = texts[Math.min(calls.count, texts.length - 1)]!;
		calls.count += 1;
		const stream = createAssistantMessageEventStream();
		const msg = makeAssistantResponse(text);
		stream.push({ type: "start", partial: msg });
		stream.push({ type: "done", reason: "stop", message: msg });
		return stream;
	};
}

function summarizerPreparation() {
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
		settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1_000 },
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

function makeCtx(opts: {
	usage?: { tokens: number | null; contextWindow: number };
	streamSimple?: (...args: any[]) => any;
	onCompact?: (handlers: CompactHandler) => void;
}): CtxHarness {
	const compacts: CompactHandler[] = [];
	const harness: CtxHarness = {
		ctx: {
			hasUI: true,
			model: MODEL,
			signal: new AbortController().signal,
			thinkingLevel: "off",
			getContextUsage: () => opts.usage,
			sessionManager: {
				getSessionFile: () => TRANSCRIPT,
				getSessionId: () => "phase6-shadow-session",
			},
			modelRegistry: opts.streamSimple ? { streamSimple: opts.streamSimple } : undefined,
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

async function firePinTurnEnd(pi: ReturnType<typeof install>, ctx: any) {
	const [res] = await pi.fireTurnEnd(ctx, {
		outcome: "completed",
		turnIndex: 1,
		toolResults: [{ role: "toolResult" }],
		entries: [],
		context: { contextEntries: pinEntries(), pendingMessages: [] },
	});
	return res;
}

// --- pure module arms ------------------------------------------------------------

test("phase6 config: unset/disabled ships disabled; invalid values fall back; size clamps (swarm-c6v4.8)", () => {
	assert.deepEqual(DEFAULT_SHADOW_CONFIG, { enabled: false, logDir: null, maxLogBytes: 1_000_000 });
	const fallback = { enabled: true, logDir: "fallback-dir", maxLogBytes: 2_048 };
	assert.deepEqual(normaliseShadowConfig(undefined, fallback), fallback);
	assert.deepEqual(normaliseShadowConfig("junk", fallback), fallback);
	assert.deepEqual(normaliseShadowConfig({ enabled: false, logDir: "   ", maxLogBytes: 10 }, fallback), {
		enabled: false,
		logDir: "fallback-dir",
		maxLogBytes: 1024,
	});
	assert.equal(normaliseShadowConfig({ maxLogBytes: 999_999_999 }, fallback).maxLogBytes, 10_000_000);
	assert.equal(normaliseShadowConfig({ enabled: "yes" }, fallback).enabled, true, "non-boolean enabled falls back");
});

test("phase6 log path: agent-dir default, relative under agent dir, absolute honoured (swarm-c6v4.8)", () => {
	const base = { ...DEFAULT_SHADOW_CONFIG };
	assert.equal(resolveShadowLogFile("/agent", base), join("/agent", SHADOW_LOG_FILENAME));
	assert.equal(
		resolveShadowLogFile("/agent", { ...base, logDir: "logs" }),
		join("/agent", "logs", SHADOW_LOG_FILENAME),
	);
	assert.equal(
		resolveShadowLogFile("/agent", { ...base, logDir: "/elsewhere" }),
		join("/elsewhere", SHADOW_LOG_FILENAME),
	);
});

test("phase6 scores: Phase 0 scorers over the gate population; empty populations are null, never zero (swarm-c6v4.8)", () => {
	const region = [
		{
			role: "user",
			content: "\"pin\": \"v1.4.0-apothic.1\"\nport: 3307\nNever delete the live transcript file.",
			timestamp: 1,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "\"pin\": \"v1.4.0-apothic.2\"\nport: 3307" }],
			timestamp: 2,
		},
	];
	const summary =
		"The pin is v1.4.0-apothic.2 and the port is 3307. Never delete the live transcript file.";
	const scores = buildShadowScores({ summaryText: summary, modelSummaryText: summary, regionMessages: region });
	assert.ok(scores.anchorPopulation >= 1, "positive control: anchors extracted");
	assert.equal(scores.anchorsPresent, scores.anchorPopulation, "active values present, superseded excluded");
	assert.equal(scores.exactRecall, 1);
	assert.equal(scores.corrupted, 0);
	assert.ok(scores.constraintPopulation >= 1, "positive control: constraints extracted");
	assert.ok(scores.constraintsSurvived >= 1);
	assert.ok((scores.constraintSurvival ?? 0) > 0);

	const empty = buildShadowScores({
		summaryText: "hello",
		regionMessages: [{ role: "user", content: "hello", timestamp: 1 }],
	});
	assert.equal(empty.anchorPopulation, 0);
	assert.equal(empty.exactRecall, null, "empty population is NOT MEASURED, not a fabricated 0");
	assert.equal(empty.constraintPopulation, 0);
	assert.equal(empty.constraintSurvival, null);
});

test("phase6 proposal: applied/maskSpillWritten are the literal false; truncation keeps the full digest (swarm-c6v4.8)", () => {
	const summary = "x".repeat(100_001);
	const proposal = buildShadowProposal({ boundary: "test", kind: "compaction", summary, at: 123 });
	assert.equal(proposal.applied, false);
	assert.equal(proposal.maskSpillWritten, false);
	assert.equal(proposal.summary!.length, 100_000);
	assert.equal(proposal.summaryChars, 100_001);
	assert.equal(proposal.summaryTruncatedChars, 1);
	assert.equal(proposal.summarySha256, createHash("sha256").update(summary, "utf8").digest("hex"));
	assert.equal(proposal.scores, null, "no region supplied: no fabricated score");
});

test("phase6 log: append rotates once at the cap; missing file reads empty; torn lines skipped (swarm-c6v4.8)", () => {
	resetArtifacts();
	const file = join(agentDir, "rotate", "shadow.jsonl");
	assert.deepEqual(readShadowProposals(file), [], "missing file is an empty population, not an error");
	const first = buildShadowProposal({ boundary: "b1", kind: "preflight", summary: "a".repeat(700), at: 1 });
	const second = buildShadowProposal({ boundary: "b2", kind: "preflight", summary: "b".repeat(700), at: 2 });
	appendShadowLog(file, first, 1024);
	assert.equal(existsSync(file + ".1"), false, "no rotation below the cap");
	appendShadowLog(file, second, 1024);
	assert.equal(existsSync(file + ".1"), true, "reaching the cap rotates once");
	assert.deepEqual(readShadowProposals(file).map((p) => p.boundary), ["b2"]);
	assert.deepEqual(readShadowProposals(file + ".1").map((p) => p.boundary), ["b1"]);
	assert.ok(statSync(file + ".1").size >= 700 && statSync(file).size >= 700, "both generations carry their record");
	writeFileSync(file, readFileSync(file, "utf8") + "{torn json\n", "utf8");
	assert.deepEqual(readShadowProposals(file).map((p) => p.boundary), ["b2"], "a torn final line is not a proposal");
});

// --- extension wiring arms ---------------------------------------------------------

test("phase6 turn_end: shadow logs the would-apply compaction and applies nothing; unset applies (swarm-c6v4.8)", async () => {
	resetArtifacts();
	writeConfig({ threshold: 78, shadow: { enabled: true, logDir: "shadow-logs" } });
	let pi = install(makePi());
	let calls = { count: 0 };
	let h = makeCtx({
		usage: { tokens: 800_000, contextWindow: 1_000_000 },
		streamSimple: phase6Stream(["The pin is v1.4.0-apothic.2. Work continues."], calls),
	});
	const beforeShadow = transcriptProvenance();
	const shadowRes = await firePinTurnEnd(pi, h.ctx);
	assert.equal(calls.count, 1, "the summary is produced (the proposal needs its text)");
	assert.equal(shadowRes, undefined, "shadow returns no compaction draft: nothing is applied");
	assert.deepEqual(transcriptProvenance(), beforeShadow, "transcript byte-identical, entry count unchanged");
	const logged = proposals().filter((p) => p.kind === "compaction" && p.boundary === "turn_end");
	assert.equal(logged.length, 1);
	assert.equal(logged[0]!.applied, false);
	assert.equal(logged[0]!.maskSpillWritten, false);
	assert.equal(logged[0]!.modelKey, "deepseek/deepseek-flash");
	assert.match(logged[0]!.summary!, /v1\.4\.0-apothic\.2/);
	assert.ok(logged[0]!.scores && logged[0]!.scores!.anchorPopulation > 0, "proposal carries measured scores");
	assert.equal(logged[0]!.scores!.exactRecall, 1, "active pin scored present in the full checkpoint");
	assert.equal(existsSync(EDIT_LEDGER), false, "no Phase 5 edit attribution in shadow mode");
	assert.equal(listFiles(join(agentDir, "pi-auto-compact-spill")).length, 0, "no spill files written");

	// Control: the same fixture with no shadow block applies a compaction draft.
	writeConfig({ threshold: 78 });
	pi = install(makePi());
	calls = { count: 0 };
	h = makeCtx({
		usage: { tokens: 800_000, contextWindow: 1_000_000 },
		streamSimple: phase6Stream(["The pin is v1.4.0-apothic.2. Work continues."], calls),
	});
	const controlRes = await firePinTurnEnd(pi, h.ctx);
	assert.equal(calls.count, 1);
	assert.equal(controlRes.entries[0].type, "compaction", "unset shadow applies exactly as Phase 5");
	assert.equal(
		proposals().filter((p) => p.kind === "compaction" && p.boundary === "turn_end").length,
		1,
		"unset shadow writes no new proposal",
	);
});

test("phase6 session_before_compact: shadow cancels Pi's compaction after logging; unset returns the checkpoint (swarm-c6v4.8)", async () => {
	resetArtifacts();
	writeConfig({ threshold: 78, shadow: { enabled: true, logDir: "shadow-logs" } });
	let pi = install(makePi());
	let calls = { count: 0 };
	let h = makeCtx({ streamSimple: phase6Stream(["Compacted summary"], calls) });
	const beforeShadow = transcriptProvenance();
	const shadowRes = await pi.fireSessionBeforeCompact({ preparation: summarizerPreparation() }, h.ctx);
	assert.equal(calls.count, 1, "the checkpoint is produced so the proposal is real");
	assert.deepEqual(shadowRes, { cancel: true }, "shadow cancels: returning undefined would let Pi compact for real");
	assert.deepEqual(transcriptProvenance(), beforeShadow);
	const logged = proposals().filter((p) => p.boundary === "session_before_compact");
	assert.equal(logged.length, 1);
	assert.equal(logged[0]!.kind, "compaction");
	assert.equal(logged[0]!.applied, false);
	assert.equal(logged[0]!.firstKeptEntryId, "e3");

	writeConfig({ threshold: 78 });
	pi = install(makePi());
	calls = { count: 0 };
	h = makeCtx({ streamSimple: phase6Stream(["Compacted summary"], calls) });
	const controlRes = await pi.fireSessionBeforeCompact({ preparation: summarizerPreparation() }, h.ctx);
	assert.equal(calls.count, 1);
	assert.ok(String(controlRes.compaction.summary).startsWith("Compacted summary"), "unset shadow applies the checkpoint");
	assert.equal(proposals().filter((p) => p.boundary === "session_before_compact").length, 1);
});

const MASKING_ON = {
	enabled: true,
	clearAtLeastTokens: 1_000,
	runwayTokens: 1_000,
	protectRecentTokens: 500,
	realisedCacheDiscount: 0.088,
	maxBreakEvenTurns: 1_000_000,
	minTurnsBetweenBatches: 0,
	minMaskTokens: 512,
};

test("phase6 mask-only: shadow logs the batch and writes no spill/ledger; unset applies it (swarm-c6v4.8)", async () => {
	resetArtifacts();
	writeConfig({
		threshold: 78,
		masking: { ...MASKING_ON, spillDir: "spill-shadow" },
		shadow: { enabled: true, logDir: "shadow-logs" },
	});
	let pi = install(makePi());
	let calls = { count: 0 };
	let h = makeCtx({
		usage: { tokens: 785_000, contextWindow: 1_000_000 },
		streamSimple: phase6Stream(["should never be produced"], calls),
	});
	const beforeShadow = transcriptProvenance();
	const shadowRes = await firePinTurnEnd(pi, h.ctx);
	assert.equal(calls.count, 0, "mask-only path: no summary call is made");
	assert.equal(shadowRes, undefined, "shadow returns no mask drafts");
	assert.deepEqual(transcriptProvenance(), beforeShadow);
	const logged = proposals().filter((p) => p.kind === "mask-only");
	assert.equal(logged.length, 1, "the would-apply batch is logged");
	assert.equal(logged[0]!.applied, false);
	assert.equal(logged[0]!.maskSpillWritten, false);
	assert.ok(logged[0]!.maskEdits.length >= 1, "proposal names the masked targets");
	assert.ok(logged[0]!.maskEdits.some((edit) => edit.targetId === "e3"), "positive control: the aged tool result is the target");
	assert.equal(listFiles(join(agentDir, "spill-shadow")).length, 0, "no spill file written in shadow mode");
	assert.equal(existsSync(MASK_LEDGER), false, "no mask application recorded");

	writeConfig({ threshold: 78, masking: { ...MASKING_ON, spillDir: "spill-control" } });
	pi = install(makePi());
	calls = { count: 0 };
	h = makeCtx({
		usage: { tokens: 785_000, contextWindow: 1_000_000 },
		streamSimple: phase6Stream(["should never be produced"], calls),
	});
	const controlRes = await firePinTurnEnd(pi, h.ctx);
	assert.equal(calls.count, 0);
	assert.equal(controlRes.entries.length, 1, "unset shadow: the mask draft applies");
	assert.equal(controlRes.entries[0].type, "context_edit");
	assert.ok(listFiles(join(agentDir, "spill-control")).length >= 1, "control writes its spill file");
	assert.equal(existsSync(MASK_LEDGER), true, "control records the mask application");
	assert.equal(proposals().filter((p) => p.kind === "mask-only").length, 1, "no new proposal without shadow");
});

test("phase6 ingest cap: shadow logs the cap and returns the result untouched; unset caps and spills (swarm-c6v4.8)", () => {
	resetArtifacts();
	const big = "y".repeat(20_000);
	writeConfig({
		threshold: 78,
		masking: { enabled: true, ingestCapBytes: 1024, spillDir: "spill-ingest-shadow" },
		shadow: { enabled: true, logDir: "shadow-logs" },
	});
	let pi = install(makePi());
	let h = makeCtx({});
	const beforeShadow = transcriptProvenance();
	const shadowRes = pi.fireToolResult(
		{ toolName: "bash", toolCallId: "ingest-1", content: [{ type: "text", text: big }] },
		h.ctx,
	);
	assert.equal(shadowRes, undefined, "shadow leaves the tool result verbatim");
	assert.deepEqual(transcriptProvenance(), beforeShadow);
	const logged = proposals().filter((p) => p.kind === "ingest-cap");
	assert.equal(logged.length, 1);
	assert.equal(logged[0]!.maskSpillWritten, false);
	assert.equal(logged[0]!.maskEdits[0]!.targetId, "ingest-1");
	assert.equal(listFiles(join(agentDir, "spill-ingest-shadow")).length, 0, "no cap spill written");
	assert.equal(existsSync(MASK_LEDGER), false);

	writeConfig({
		threshold: 78,
		masking: { enabled: true, ingestCapBytes: 1024, spillDir: "spill-ingest-control" },
	});
	pi = install(makePi());
	h = makeCtx({});
	const controlRes = pi.fireToolResult(
		{ toolName: "bash", toolCallId: "ingest-2", content: [{ type: "text", text: big }] },
		h.ctx,
	);
	assert.ok(Array.isArray(controlRes.content) && controlRes.content.length === 1, "unset shadow caps the result");
	assert.equal(controlRes.structuredContent, undefined);
	assert.ok(listFiles(join(agentDir, "spill-ingest-control")).length >= 1, "control writes the cap spill");
	assert.equal(proposals().filter((p) => p.kind === "ingest-cap").length, 1);
});

test("phase6 preflight: shadow logs the would-compact prompt and sends it uncompacted; unset compacts (swarm-c6v4.8)", async () => {
	resetArtifacts();
	writeConfig({ threshold: 78, shadow: { enabled: true, logDir: "shadow-logs" } });
	let pi = install(makePi());
	let h = makeCtx({ usage: { tokens: 800_000, contextWindow: 1_000_000 } });
	const beforeShadow = transcriptProvenance();
	const shadowRes = await pi.fireInput({ text: "hi" }, h.ctx);
	assert.equal(shadowRes.action, "continue", "the prompt flows through in shadow mode");
	assert.equal(h.compacts.length, 0, "ctx.compact() is never called");
	assert.deepEqual(transcriptProvenance(), beforeShadow);
	const logged = proposals().filter((p) => p.kind === "preflight");
	assert.equal(logged.length, 1);
	assert.equal(logged[0]!.boundary, "input");
	assert.equal(logged[0]!.applied, false);

	writeConfig({ threshold: 78 });
	pi = install(makePi());
	h = makeCtx({
		usage: { tokens: 800_000, contextWindow: 1_000_000 },
		onCompact: (handlers) => handlers.onComplete?.({}),
	});
	const controlRes = await pi.fireInput({ text: "hi" }, h.ctx);
	assert.equal(controlRes.action, "continue");
	assert.equal(h.compacts.length, 1, "unset shadow: preflight compacts before send, as before");
	assert.equal(proposals().filter((p) => p.kind === "preflight").length, 1);
});

test("phase6 status+reset: /compact-summary reports shadow state; reset restores the disabled default (swarm-c6v4.8)", async () => {
	resetArtifacts();
	writeConfig({ threshold: 78, shadow: { enabled: true, logDir: "shadow-logs" } });
	const pi = install(makePi());
	const h = makeCtx({ usage: { tokens: 800_000, contextWindow: 1_000_000 } });
	await pi.command("compact-summary").handler("", h.ctx);
	assert.match(h.notifies.at(-1)!.text, /phase6 shadow ON/);
	assert.match(h.notifies.at(-1)!.text, /proposals 0/, "proposal count is read from the log, starting at a real zero");

	await pi.command("compact-summary").handler("reset", h.ctx);
	assert.match(h.notifies.at(-1)!.text, /Phase 6 config reset to defaults/);
	const persisted = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Record<string, any>;
	assert.deepEqual(persisted.shadow, { enabled: false, logDir: null, maxLogBytes: 1_000_000 });

	await pi.command("compact-summary").handler("", h.ctx);
	assert.match(h.notifies.at(-1)!.text, /phase6 shadow off/, "after reset the same session is in unset semantics");
});

test("phase6 rollback semantics: removing the block (fresh install) and explicit false both apply (swarm-c6v4.8)", async () => {
	resetArtifacts();
	// The rollback exercise: a brand-new extension instance whose config file
	// has NO shadow block at all must behave exactly like the Phase 5 build.
	writeConfig({ threshold: 78 });
	let pi = install(makePi());
	let calls = { count: 0 };
	let h = makeCtx({
		usage: { tokens: 800_000, contextWindow: 1_000_000 },
		streamSimple: phase6Stream(["The pin is v1.4.0-apothic.2. Work continues."], calls),
	});
	const removed = await firePinTurnEnd(pi, h.ctx);
	assert.equal(removed.entries[0].type, "compaction", "block removed: compaction applies");
	assert.equal(proposals().length, 0, "block removed: no shadow log is created");

	// Explicit false is the same unset semantics, not a weaker shadow.
	resetArtifacts();
	writeConfig({ threshold: 78, shadow: { enabled: false } });
	pi = install(makePi());
	calls = { count: 0 };
	h = makeCtx({
		usage: { tokens: 800_000, contextWindow: 1_000_000 },
		streamSimple: phase6Stream(["The pin is v1.4.0-apothic.2. Work continues."], calls),
	});
	const disabled = await firePinTurnEnd(pi, h.ctx);
	assert.equal(disabled.entries[0].type, "compaction", "explicit false applies");
	assert.equal(proposals().length, 0);
});
