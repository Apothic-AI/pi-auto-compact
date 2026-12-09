/**
 * Batched masking at REAL Pi boundaries.
 *
 * Only the model responses are substituted: tool execution, the turn_end boundary
 * dispatch, context_edit persistence, request rebuilding and the idle settle boundary
 * all run through Pi. No network, no user state.
 *
 * What each arm proves, and why it is here rather than in the unit file:
 *   - masking fires at a boundary and the NEXT REQUEST carries the stub, so the gain is
 *     in a request the provider would have received, not in a plan object;
 *   - the request that carries stubs is still a VALID request (pairing), checked on the
 *     exact message list the model would have been sent;
 *   - the batch is idempotent across turns: a second boundary over the same history
 *     plans nothing, which is what stops masking from becoming a per-turn tax;
 *   - the ledger the extension writes, run through detectPerTurnFiring, catches a
 *     PER-TURN run end-to-end. That arm deliberately configures per-turn firing and
 *     asserts the detector flags it: a detector that cannot go red is decoration.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { detectPerTurnFiring, type MaskApplication, validatePairing } from "../extensions/masking.ts";

const root = mkdtempSync(join(tmpdir(), "pi-auto-compact-masking-boundary-"));
const agentDir = join(root, "agent");
mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(root, { recursive: true, force: true }));

const { default: createExtension } = await import("../extensions/auto-compact.ts");
const CONFIG_FILE = join(agentDir, "pi-auto-compact.json");
const SETTINGS_FILE = join(agentDir, "settings.json");
const LEDGER_FILE = join(agentDir, "pi-auto-compact-mask-ledger.jsonl");
const SPILL_DIR = join(agentDir, "pi-auto-compact-spill");
const CONTEXT_WINDOW = 200_000;
const SUMMARY = "Goal: run tools then finish.";
const OLD_OUTPUT_MARKER = "OLDOUTPUT";
const TOOL_OUTPUT_MARKER = "TOOLOUTPUT";

/** A tool result large enough to be worth masking: ~300k chars ≈ 75k tokens. */
function bigOutput(marker: string): string {
	return `${marker}\n${Array.from({ length: 3000 }, (_, i) => `line ${i}: ${"z".repeat(90)}`).join("\n")}`;
}

interface RequestCapture {
	index: number;
	/** The exact message list the provider would have received. */
	messages: unknown[];
	/** True when the request carried an old tool result as a stub. */
	hasStub: boolean;
	/** True when the request still carried the original old output verbatim. */
	hasOldVerbatim: boolean;
	/** True when the request's system prompt marks it as the summarisation call. */
	isSummary: boolean;
}

type Scenario = {
	/** Turns of tool use before the final text answer. */
	turns: number;
	/** Masking config overlay written to the extension config file. */
	masking?: Record<string, unknown>;
	/** Pre-populate an OLD tool round in the session so it is maskable from turn 1. */
	seedOldRound?: boolean;
};

async function runScenario(scenario: Scenario): Promise<{
	requests: RequestCapture[];
	ledger: MaskApplication[];
	entries: { type: string }[];
	maskingEntries: number;
}> {
	const cwd = mkdtempSync(join(root, "workspace-"));
	writeFileSync(
		CONFIG_FILE,
		JSON.stringify({
			threshold: 30,
			modelThresholds: {},
			masking: {
				enabled: true,
				clearAtLeastTokens: 0,
				runwayTokens: 0,
				// PROTECTS THE FRESH RESULT ONLY. Each tool output is ~75k tokens, so a 60k
				// window is consumed by the newest result alone and stops there - the old
				// round stays eligible. (A window SMALLER than the newest result does not
				// stop early: the walk accumulates until it passes the window, so it would
				// protect the old round too.)
				protectRecentTokens: 60_000,
				protectedTools: [],
				keepNewestImages: 0,
				minMaskTokens: 0,
				dedupIdentical: true,
				supersedeReads: true,
				maskSummariserInput: true,
				ingestCapBytes: 0,
				realisedCacheDiscount: 0.088,
				maxBreakEvenTurns: 1_000_000,
				...(scenario.masking ?? {}),
			},
		}),
	);
	// keepRecentTokens is huge ON PURPOSE: these arms measure MASKING, so Pi's own
	// compaction must find nothing to cut and stay out of the way. A small keep window
	// made the compaction summarise the very round the mask was about, which is a
	// different (and also valid) behaviour but not the one under test here.
	writeFileSync(
		SETTINGS_FILE,
		JSON.stringify({
			compaction: { enabled: true, keepRecentTokens: 500_000 },
			retry: { enabled: false },
		}),
	);
	rmSync(LEDGER_FILE, { force: true });

	const settingsManager = SettingsManager.create(cwd, agentDir);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	await modelRuntime.setRuntimeApiKey("anthropic", "test-only-not-a-real-key");
	const baseModel = modelRuntime.getModel("anthropic", "claude-sonnet-4-5");
	assert.ok(baseModel, "fixture model is in Pi's static catalog");
	const model = { ...baseModel, contextWindow: CONTEXT_WINDOW };

	const requests: RequestCapture[] = [];
	let turn = 0;
	let summaryCount = 0;

	function response(content: AssistantMessage["content"], tokens: number, stopReason: "stop" | "toolUse"): AssistantMessage {
		return {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content,
			stopReason,
			usage: {
				input: tokens,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: tokens + 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
	}

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPrompt: "Run the tool, then finish.",
		extensionFactories: [
			createExtension,
			(pi) => {
				for (const name of ["grow", "finish"]) {
					pi.registerTool({
						name,
						label: name,
						description: `Execute ${name}`,
						parameters: { type: "object", properties: {} } as ToolDefinition["parameters"],
						execute: async () => ({
							content: [
								{
									type: "text",
									text: name === "grow" ? bigOutput(`${TOOL_OUTPUT_MARKER}-${turn}`) : "finished",
								},
							],
							details: undefined,
						}),
					});
				}
			},
		],
	});
	await resourceLoader.reload();

	const sessionManager = SessionManager.inMemory(cwd);
	if (scenario.seedOldRound) {
		// An OLD, completed tool round: a call and its result, both persisted, so masking
		// has something to reclaim from the very first boundary.
		sessionManager.appendMessage({ role: "user", content: "old task", timestamp: Date.now() });
		sessionManager.appendMessage(
			response([{ type: "toolCall", id: "old-call", name: "grow", arguments: {} }], 1000, "toolUse"),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "old-call",
			toolName: "grow",
			content: [{ type: "text", text: bigOutput(OLD_OUTPUT_MARKER) }],
			isError: false,
			timestamp: Date.now(),
		} as never);
		// A LOW seeded usage on purpose: Pi's getContextUsage takes the LAST assistant
		// usage, and a high one would make the idle preflight compact the old round before
		// the first request - masking would never get the chance to act on it.
		sessionManager.appendMessage(response([{ type: "text", text: "old task done" }], 20_000, "stop"));
	}

	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		model,
		thinkingLevel: "off",
		resourceLoader,
		sessionManager,
		settingsManager,
		noTools: "builtin",
	});

	try {
		assert.deepEqual(extensionsResult.errors, []);
		await session.bindExtensions({});
		session.agent.streamFunction = (_model, context) => {
			const head = context.messages[0];
			const isSummary =
				head?.role === "system" &&
				typeof head.content === "string" &&
				head.content.includes("context summarization assistant");
			if (isSummary) {
				summaryCount += 1;
				const message = response([{ type: "text", text: SUMMARY }], 500, "stop");
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			}

			const serialised = JSON.stringify(context.messages);
			requests.push({
				index: requests.length + 1,
				messages: context.messages,
				hasStub: serialised.includes("[masked tool_result"),
				hasOldVerbatim: serialised.includes(OLD_OUTPUT_MARKER),
				isSummary: false,
			});

			turn += 1;
			const shouldCallTool = turn <= scenario.turns;
			const message = response(
				shouldCallTool
					? [{ type: "toolCall", id: `call-${turn}`, name: "grow", arguments: {} }]
					: [{ type: "text", text: "DONE" }],
				// 50k tokens + the ~75k-token tool output that follows crosses the 30%
				// trigger (60k of 200k) at turn_end, while leaving the mask-only gate a
				// post-mask projection that clears the trigger with runway.
				50_000,
				shouldCallTool ? "toolUse" : "stop",
			);
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
			return stream;
		};

		await session.prompt("Do the work, then say DONE.");
		assert.equal(session.getLastAssistantText(), "DONE", "the run reaches completion");

		const entries = sessionManager.getBranch() as { type: string }[];
		let ledger: MaskApplication[] = [];
		try {
			ledger = readFileSync(LEDGER_FILE, "utf8")
				.split("\n")
				.filter((line) => line.trim().length > 0)
				.map((line) => JSON.parse(line) as MaskApplication);
		} catch {
			ledger = [];
		}
		if (process.env.MASK_DEBUG) {
			console.error(
				"MASK_DEBUG",
				JSON.stringify(
					{
						requests: requests.map((request) => ({
							index: request.index,
							hasStub: request.hasStub,
							hasOldVerbatim: request.hasOldVerbatim,
						})),
						ledger,
						entryTypes: entries.map((entry) => entry.type),
					},
					null,
					2,
				),
			);
		}
		return {
			requests,
			ledger,
			entries,
			maskingEntries: entries.filter((entry) => entry.type === "context_edit").length,
		};
	} finally {
		session.dispose();
		await settingsManager.flush();
	}
}

test("boundary: a mask batch at turn_end reaches the NEXT request as a stub", async () => {
	const { requests, maskingEntries } = await runScenario({ turns: 1, seedOldRound: true });
	assert.equal(maskingEntries, 1, "exactly one context_edit entry was committed");
	assert.ok(requests.length >= 2, "the run made more than one model request");

	const first = requests[0]!;
	const second = requests[1]!;
	assert.equal(first.hasOldVerbatim, true, "precondition: the old tool output is in the first request");
	assert.equal(first.hasStub, false, "precondition: nothing masked yet");
	assert.equal(second.hasOldVerbatim, false, "the next request no longer carries the old output verbatim");
	assert.equal(second.hasStub, true, "the next request carries the typed stub instead");
});

test("boundary: the request that carries stubs is a VALID request (pairing holds)", async () => {
	const { requests } = await runScenario({ turns: 1, seedOldRound: true });
	assert.ok(requests.length >= 2);
	for (const request of requests) {
		const report = validatePairing(request.messages as never);
		assert.ok(
			report.ok,
			`request ${request.index} must be well-formed, got: ${report.problems.join("; ")}`,
		);
		assert.ok(report.calls > 0, `request ${request.index} actually carried tool calls`);
		assert.equal(report.calls, report.results, "every call kept exactly one result");
	}
	const masked = requests.find((request) => request.hasStub);
	assert.ok(masked, "at least one request carried a stub");
});

test("boundary: masking is IDEMPOTENT across boundaries - one commit, not one per turn", async () => {
	// Turn 1 masks the seeded old round. The final text turn crosses the SAME boundary
	// again over the SAME history. If the planner were not idempotent, that second
	// boundary would append a second context_edit for the same entry and the run would pay
	// a prefix move per turn; instead it plans nothing because it recognises its own stub.
	const { maskingEntries, ledger, requests } = await runScenario({ turns: 1, seedOldRound: true });
	assert.equal(maskingEntries, 1, "the same entry is never edited twice");
	assert.equal(ledger.length, 1, "exactly one mask batch was recorded across two boundaries");
	assert.ok(requests.length >= 2, "precondition: more than one model request happened");
	const verdict = detectPerTurnFiring(ledger);
	assert.equal(verdict.perTurn, false, `a normal run must not look per-turn: ${verdict.violations.join("; ")}`);
});

test("boundary: the spill the stub names exists and hashes to the original bytes", async () => {
	await runScenario({ turns: 1, seedOldRound: true });
	const files = readdirSync(SPILL_DIR);
	assert.ok(files.length >= 1, "at least one spill file was written");
	const spill = files.find((name) => name.endsWith(".txt"));
	assert.ok(spill, "a text result spills as .txt");
	const bytes = readFileSync(join(SPILL_DIR, spill!));
	assert.equal(
		createHash("sha256").update(bytes).digest("hex"),
		spill!.replace(/\.txt$/, ""),
		"the file name IS the digest of its content, so the stub's claim is checkable",
	);
	assert.match(bytes.toString("utf8"), new RegExp(OLD_OUTPUT_MARKER), "the spilled bytes are the original result");
});

test("FAILURE ARM: a per-turn configuration is DETECTED, not tolerated", async () => {
	// The failure the brief names: masking fires on every turn. Configure it so it can -
	// nothing protected, no gate, AND the spacing guard disabled - with fresh large tool
	// output every turn. The shipped default sets minTurnsBetweenBatches=2 precisely so
	// this shape cannot occur, which is why the guard has to be switched off here: this arm
	// proves the DETECTOR still goes red if prevention is ever lost. If it passes silently,
	// the detector is decoration and a per-turn regression would ship unnoticed.
	const { ledger } = await runScenario({
		turns: 3,
		seedOldRound: true,
		masking: {
			protectRecentTokens: 0,
			clearAtLeastTokens: 0,
			runwayTokens: 0,
			minTurnsBetweenBatches: 0,
		},
	});
	const verdict = detectPerTurnFiring(ledger);
	assert.ok(ledger.length >= 2, `precondition: several mask batches happened (got ${ledger.length})`);
	assert.equal(verdict.perTurn, true, "per-turn masking must be reported as a failure");
	assert.ok(verdict.violations.length > 0, "the verdict names the violation");
});

test("GUARD ARM: the spacing guard PREVENTS per-turn firing even when the gate allows it", async () => {
	// Same permissive configuration as the failure arm, but with the shipped spacing guard
	// left on. The gate would allow every batch; the guard refuses all but the first, so a
	// heavy lane cannot turn masking into a per-turn tax. Prevention is the mechanism that
	// makes the failure arm's shape unreachable in production.
	const { ledger, maskingEntries } = await runScenario({
		turns: 3,
		seedOldRound: true,
		masking: {
			protectRecentTokens: 0,
			clearAtLeastTokens: 0,
			runwayTokens: 0,
			minTurnsBetweenBatches: 2,
		},
	});
	const verdict = detectPerTurnFiring(ledger);
	assert.equal(verdict.perTurn, false, `guard must prevent the shape: ${verdict.violations.join("; ")}`);
	assert.ok(maskingEntries >= 1, "precondition: at least one batch did fire");
	// The unit is BATCHES, not context_edit entries: one batch emits several edits, so
	// counting entries would compare the wrong quantity. The boundaries are turns 0-3;
	// with minTurnsBetweenBatches=2 the guard must refuse the neighbours of each batch.
	const batches = ledger.filter((entry) => entry.boundary === "turn_end" && entry.edits > 0);
	assert.ok(
		batches.length < 4,
		`four turn boundaries must not produce four batches (got ${batches.length})`,
	);
	for (let index = 1; index < batches.length; index += 1) {
		const gap = (batches[index]!.turnIndex ?? 0) - (batches[index - 1]!.turnIndex ?? 0);
		assert.ok(gap >= 2, `batches must be >= 2 turns apart, got ${gap}`);
	}
});

test("CONTROL ARM: the shipped defaults do NOT fire per turn", async () => {
	// The real defaults, verbatim: the protection window, the clear_at_least gate, the
	// regrowth runway and the payback ceiling all have to hold before a batch is taken.
	// Whatever they decide, the run must not LOOK per-turn - that is the property.
	const { ledger } = await runScenario({
		turns: 3,
		seedOldRound: true,
		masking: {
			protectRecentTokens: 12_000,
			clearAtLeastTokens: 4096,
			runwayTokens: 4096,
			maxBreakEvenTurns: 1,
			realisedCacheDiscount: 0.088,
		},
	});
	const verdict = detectPerTurnFiring(ledger);
	assert.equal(verdict.perTurn, false, verdict.violations.join("; "));
});

test("boundary: masking is off unless explicitly enabled", async () => {
	const { maskingEntries, ledger } = await runScenario({
		turns: 1,
		seedOldRound: true,
		masking: { enabled: false },
	});
	assert.equal(maskingEntries, 0, "no context_edit entries when masking is disabled");
	assert.equal(ledger.length, 0, "no ledger entries when masking is disabled");
});
