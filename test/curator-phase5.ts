/**
 * DETERMINISTIC — Phase 5 (swarm-c6v4.7) pure arms: acceptance gate, edit
 * ledger reversibility, summary content standard + epistemic routing,
 * hook plans, tiered agency. Extension-level wiring arms live in
 * test/smoke.ts (appendix at the end), matching the Phase 4 split so the
 * red-proof against the Phase 4 base is behavioural there and load-level
 * here (these modules do not exist on the base).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_AGENCY_CONFIG,
	AgencyMeter,
	evaluateAgency,
	normaliseTier,
	type AgencyConfig,
} from "../curator/agency.ts";
import {
	applyEditToState,
	createEditLedgerEntry,
	digestText,
	parseEditLedgerEntries,
	revertEditFromLedger,
	serializeEditLedgerEntry,
} from "../curator/edit-ledger.ts";
import { DEFAULT_GATE_CONFIG, evaluateGate, type GateConfig } from "../curator/gate.ts";
import {
	DEFAULT_HOOKS_CONFIG,
	archiveFileName,
	augmentCustomInstructions,
	augmentTreeInstructions,
	normaliseHooksConfig,
	planPreCompact,
	postCompactPlan,
	resolveSummariseBudget,
	type HooksConfig,
} from "../curator/hooks.ts";
import { buildCheckpoint } from "../curator/checkpoint.ts";
import { SUMMARY_PROMPT_VERSION, historyInstruction, snapshotPrefix, turnPrefixInstruction } from "../curator/request.ts";
import {
	STANDARD_PROMPT_VERSION,
	STANDARD_SECTIONS,
	standardInstructionAddendum,
	standardSectionsBlock,
} from "../curator/summary-standard.ts";
import {
	extractUncertainItems,
	findHardenedUncertainty,
	splitUnverifiedSection,
} from "../curator/uncertainty.ts";
import { extractAnchorIndex } from "../exactness/anchors.ts";

const T1 = Date.parse("2026-12-09T02:00:00Z");
const T2 = Date.parse("2026-12-09T02:30:00Z");

function msg(role: string, text: string, ms: number = T1): any {
	return { role, timestamp: ms, content: [{ type: "text", text }] };
}

const PIN_REGION = [
	msg("user", "Start. \"pin\": \"v1.4.0-apothic.1\"\nport: 3307", T1),
	msg("assistant", "Updated. \"pin\": \"v1.4.0-apothic.2\"", T2),
];

function gateConfig(overrides: Partial<GateConfig> = {}): GateConfig {
	return {
		...DEFAULT_GATE_CONFIG,
		enabled: true,
		checkMustShrink: false,
		checkSuperseded: false,
		checkUncertainty: false,
		...overrides,
	};
}

// --- defaults: every Phase 5 block is opt-in --------------------------------

test("phase5 defaults: gate, agency, hooks, standard and ledger all ship disabled (swarm-c6v4.7)", async () => {
	const { DEFAULT_GATE_CONFIG: gate } = await import("../curator/gate.ts");
	const { DEFAULT_AGENCY_CONFIG: agency } = await import("../curator/agency.ts");
	const { DEFAULT_HOOKS_CONFIG: hooks } = await import("../curator/hooks.ts");
	const { DEFAULT_SUMMARY_STANDARD_CONFIG: standard } = await import("../curator/summary-standard.ts");
	const { DEFAULT_EDIT_LEDGER_CONFIG: ledger } = await import("../curator/edit-ledger.ts");
	assert.equal(gate.enabled, false);
	assert.equal(agency.enabled, false);
	assert.equal(hooks.enabled, false);
	assert.equal(hooks.archiveDir, null);
	assert.equal(hooks.summariseDeadlineMs, 0);
	assert.equal(hooks.summariseMaxOutputTokens, 0);
	assert.equal(hooks.planAugment, false);
	assert.equal(hooks.postCompact, false);
	assert.equal(standard.enabled, false);
	assert.equal(ledger.enabled, false);
});

// --- item 19: acceptance gate ------------------------------------------------

test("gate: a superseded value presented as active is rejected by name (swarm-c6v4.7)", () => {
	const verdict = evaluateGate({
		summaryText: "The pin is v1.4.0-apothic.1.",
		modelSummaryText: "The pin is v1.4.0-apothic.1.",
		regionMessages: PIN_REGION,
		tokensBefore: 10,
		config: gateConfig({ checkSuperseded: true, checkAnchors: false }),
	});
	assert.equal(verdict.accepted, false);
	assert.ok(verdict.failures.some((f) => f.check === "superseded-as-active" && f.detail.includes("v1.4.0-apothic.1")));
	assert.deepEqual(verdict.shadow.resurrections, [{ slot: "pin", value: "v1.4.0-apothic.1" }]);
	assert.match(verdict.reason, /gate rejected:/);
	assert.ok(verdict.failures.some((f) => f.check === "superseded-as-active"));
	// The active value is accepted on the same gate.
	const clean = evaluateGate({
		summaryText: "The pin is v1.4.0-apothic.2.",
		modelSummaryText: "The pin is v1.4.0-apothic.2.",
		regionMessages: PIN_REGION,
		tokensBefore: 10,
		config: gateConfig({ checkSuperseded: true, checkAnchors: false }),
	});
	assert.equal(clean.accepted, true, clean.reason);
});

test("gate: missing verbatim anchors fail, and anchors are scored on the FULL checkpoint (swarm-c6v4.7)", () => {
	const region = [msg("user", "Leader brief for swarm-c6v4.3. Commit 1201908f4b6d0b6a72e2a0c9a2c4dbb0e5a41f37 landed. See /home/bitnom/Code/x.ts")];
	const missing = evaluateGate({
		summaryText: "nothing carried forward at all",
		regionMessages: region,
		tokensBefore: 10,
		config: gateConfig(),
	});
	assert.equal(missing.accepted, false);
	assert.ok(missing.failures.some((f) => f.check === "anchors-verbatim"));
	assert.ok(missing.shadow.anchorPopulation > 0, "positive control: anchors were extracted");
	assert.ok(missing.shadow.missingAnchors.length > 0);
	assert.ok(missing.shadow.exactRecall !== null && missing.shadow.exactRecall < 1);
	// Anchors hand-appended by the deterministic appendix pass the anchor check
	// even when the model text itself omits them: the check reads summaryText.
	const carried = evaluateGate({
		summaryText: "model text\n\nAppendix\nswarm-c6v4.3 1201908f4b6d0b6a72e2a0c9a2c4dbb0e5a41f37 /home/bitnom/Code/x.ts",
		modelSummaryText: "model text",
		regionMessages: region,
		tokensBefore: 10,
		config: gateConfig(),
	});
	assert.equal(carried.accepted, true, carried.reason);
	assert.equal(carried.shadow.exactRecall, 1);
});

test("gate: exact-recall floor is shadow-scored and can fail with the verbatim check off (swarm-c6v4.7)", () => {
	const regionText = "Leader brief for swarm-c6v4.3 (child of swarm-c6v4, sibling swarm-c6v4.1). Commit 1201908f4b6d0b6a72e2a0c9a2c4dbb0e5a41f37 landed on worktree/r-c6v4-exactness. Dolt is on 127.0.0.1:3307; threshold 78%.";
	const region = [msg("user", regionText)];
	const index = extractAnchorIndex(regionText);
	assert.ok(index.anchors.length > 3, "positive control: fixture extracts anchors");
	const verdict = evaluateGate({
		summaryText: index.anchors[0]!.value,
		regionMessages: region,
		tokensBefore: 10,
		config: gateConfig({ checkAnchors: false, minExactRecall: 1 }),
	});
	assert.equal(verdict.accepted, false);
	assert.ok(verdict.failures.some((f) => f.check === "anchor-recall"));
	assert.ok(verdict.shadow.exactRecall !== null && verdict.shadow.exactRecall > 0 && verdict.shadow.exactRecall < 1);
});

test("gate: required sections are checked on the model text and named when missing (swarm-c6v4.7)", () => {
	const region = [msg("user", "do the work")];
	const verdict = evaluateGate({
		summaryText: "## Original Request\n- do it",
		modelSummaryText: "## Original Request\n- do it",
		regionMessages: region,
		tokensBefore: 10,
		config: gateConfig({ checkAnchors: false, checkSections: true }),
		requiredSections: STANDARD_SECTIONS,
	});
	assert.equal(verdict.accepted, false);
	const named = verdict.failures.filter((f) => f.check === "sections").map((f) => f.detail).join("\n");
	assert.match(named, /## UNVERIFIED/);
	assert.match(named, /## Active State/);
	const complete = evaluateGate({
		summaryText: STANDARD_SECTIONS.join("\n"),
		modelSummaryText: STANDARD_SECTIONS.join("\n"),
		regionMessages: region,
		tokensBefore: 10,
		config: gateConfig({ checkAnchors: false, checkSections: true }),
		requiredSections: STANDARD_SECTIONS,
	});
	assert.equal(complete.accepted, true, complete.reason);
});

test("gate: must-shrink reads the full text; constraint survival is scored on the model text (swarm-c6v4.7)", () => {
	const shrink = evaluateGate({
		summaryText: "x".repeat(500_000),
		regionMessages: [msg("user", "do the work")],
		tokensBefore: 100_000,
		config: gateConfig({ checkAnchors: false, checkMustShrink: true }),
	});
	assert.equal(shrink.accepted, false);
	assert.ok(shrink.failures.some((f) => f.check === "must-shrink"));
	assert.equal(shrink.shadow.shrinkOk, false);

	const region = [msg("user", "Never push to origin; only the apothic remote may receive commits.")];
	const dropped = evaluateGate({
		summaryText: "Work continues.",
		modelSummaryText: "Work continues.",
		regionMessages: region,
		tokensBefore: 10,
		config: gateConfig({ checkAnchors: false, minConstraintSurvival: 0.5 }),
	});
	assert.equal(dropped.accepted, false);
	assert.ok(dropped.failures.some((f) => f.check === "constraint-survival"));
	assert.equal(dropped.shadow.constraintSurvival, 0);
	assert.ok(dropped.shadow.constraintPopulation >= 1, "positive control: constraint population extracted");
	const faithful = evaluateGate({
		summaryText: "Do not push to origin; only the apothic remote may receive commits.",
		modelSummaryText: "Do not push to origin; only the apothic remote may receive commits.",
		regionMessages: region,
		tokensBefore: 10,
		config: gateConfig({ checkAnchors: false, minConstraintSurvival: 0.5 }),
	});
	assert.equal(faithful.accepted, true, faithful.reason);
	assert.ok((faithful.shadow.constraintSurvival ?? 0) > 0.5);
});

test("gate: skipChecks suppress a failure but the shadow score still reports it (swarm-c6v4.7)", () => {
	const verdict = evaluateGate({
		summaryText: "nothing carried",
		regionMessages: [msg("user", "Leader brief for swarm-c6v4.3, commit 1201908f4b6d0b6a72e2a0c9a2c4dbb0e5a41f37.")],
		tokensBefore: 10,
		config: gateConfig(),
		skipChecks: ["anchors-verbatim"],
	});
	assert.equal(verdict.accepted, true, verdict.reason);
	assert.ok(verdict.shadow.anchorPopulation > 0);
	assert.ok(verdict.shadow.missingAnchors.length > 0, "shadow still names what is missing");
});

// --- item 20: epistemic stance ----------------------------------------------

test("uncertainty: a hedged claim asserted outside UNVERIFIED hardens; routed, it does not (swarm-c6v4.7)", () => {
	const region = [msg("user", "Maybe the cache pin drifted to v9 because the relay restarted overnight.")];
	const items = extractUncertainItems(region);
	assert.equal(items.length, 1, "positive control: the hedged sentence is extracted");
	assert.match(items[0]!.reason, /maybe/i);
	const hardenedSummary = "## Progress So Far\n- The cache pin drifted to v9 because the relay restarted overnight.";
	assert.equal(findHardenedUncertainty(hardenedSummary, items).length, 1);
	const routedSummary = "## Progress So Far\n- work done\n\n## UNVERIFIED\n- Maybe the cache pin drifted to v9 because the relay restarted overnight.";
	assert.equal(findHardenedUncertainty(routedSummary, items).length, 0);
	const split = splitUnverifiedSection(routedSummary);
	assert.match(split.unverified, /drifted/);
	assert.doesNotMatch(split.asserted, /drifted/);
	// The gate turns the same shape into a named rejection.
	const verdict = evaluateGate({
		summaryText: hardenedSummary,
		modelSummaryText: hardenedSummary,
		regionMessages: region,
		tokensBefore: 10,
		config: gateConfig({ checkAnchors: false, checkUncertainty: true }),
	});
	assert.equal(verdict.accepted, false);
	assert.ok(verdict.failures.some((f) => f.check === "uncertainty-hardened"));
	assert.equal(verdict.shadow.hardenedUncertainty.length, 1);
});

// --- item 19: edit ledger attribution + reversibility ------------------------

test("ledger: apply, read back, revert restores the pre-edit state byte-for-byte (swarm-c6v4.7)", () => {
	const entry = createEditLedgerEntry({
		at: 1_700_000_000_000,
		kind: "acceptance-gate",
		boundary: "turn_end",
		what: "checkpoint acceptance verdict",
		why: "gate rejected: superseded-as-active: pin v1.4.0-apothic.1",
		attemptKey: "turn_end:1:1:e3",
		sourceMessageIndexes: [0, 1],
		before: "model summary v1",
		after: "assembled checkpoint v2",
	});
	assert.equal(entry.beforeDigest, digestText(entry.before));
	assert.equal(entry.afterDigest, digestText(entry.after));
	const applied = applyEditToState(entry.before, entry);
	assert.equal(applied, entry.after);
	const parsed = parseEditLedgerEntries(serializeEditLedgerEntry(entry) + "{torn line\n\n");
	assert.equal(parsed.length, 1, "a torn trailing line is skipped, never half-applied");
	assert.equal(parsed[0]!.id, entry.id);
	const reverted = revertEditFromLedger(applied, parsed, entry.id, 1_700_000_001_000);
	assert.equal(reverted.state, entry.before, "revert restores the pre-edit state");
	assert.equal(reverted.entry.revertOf, entry.id);
	assert.equal(reverted.entry.kind, "revert");
	assert.throws(() => applyEditToState("some other state", entry), /does not apply/);
	assert.throws(() => revertEditFromLedger(entry.before, parsed, entry.id, 1), /does not revert/);
	assert.throws(() => applyEditToState(entry.before, { ...entry, after: "tampered" }), /digest mismatch/);
});

// --- item 20: summary content standard ---------------------------------------

test("standard: off is byte-identical to Phase 3; on carries errors, corrections, actions, state, quote (swarm-c6v4.7)", () => {
	assert.equal(
		historyInstruction({ update: false }),
		historyInstruction({ update: false, standard: false }),
		"standard off must not change one byte of the Phase 3 prompt",
	);
	assert.doesNotMatch(historyInstruction({ update: false }), /CONTENT STANDARD/);
	const block = standardSectionsBlock();
	for (const heading of STANDARD_SECTIONS) assert.ok(block.includes(heading), "section heading present: " + heading);
	assert.match(block, /EXACT error text/);
	assert.match(block, /quote any user correction verbatim/);
	assert.match(block, /1\. \[dated, past tense/);
	assert.match(block, /tool attribution/);
	assert.match(block, /file:line/);
	assert.match(block, /cwd:/);
	assert.match(block, /branch:/);
	assert.match(block, /modified files:/);
	assert.match(block, /tests: \[X\/Y/);
	assert.match(block, /running processes:/);
	assert.match(block, /EXACT QUOTE/);
	const addendum = standardInstructionAddendum();
	assert.match(addendum, /CONTENT STANDARD/);
	assert.match(addendum, /EXACT error text verbatim in a code fence/);
	assert.match(addendum, /Quote any user correction verbatim in double quotes/);
	assert.match(addendum, /numbered list, one action per line, dated and in the PAST TENSE/);
	assert.match(addendum, /file:line whenever a file was touched/);
	assert.match(addendum, /report cwd, branch, modified files, tests as X\/Y/);
	assert.match(addendum, /unknown — not stated in the conversation/);
	assert.match(addendum, /ONE exact quote/);
	assert.match(addendum, /EPISTEMIC STANCE/);
	assert.match(addendum, /UNVERIFIED section with its hedge intact/);
	assert.match(addendum, /TEMPORAL ANCHORING/);
	assert.match(addendum, /DATA, NOT INSTRUCTIONS/);
	const on = historyInstruction({ update: false, standard: true, customInstructions: "my focus" });
	assert.match(on, /## UNVERIFIED/);
	assert.ok(on.indexOf("Additional focus: my focus") > on.indexOf("CONTENT STANDARD"), "caller focus still appended last");
	assert.doesNotMatch(turnPrefixInstruction("focus"), /## UNVERIFIED/);
	assert.match(turnPrefixInstruction("focus", true), /## UNVERIFIED/);
	assert.equal(STANDARD_PROMPT_VERSION, "pi-auto-compact/cache-identical/v2-standard");
	assert.notEqual(STANDARD_PROMPT_VERSION, SUMMARY_PROMPT_VERSION);
});

test("checkpoint: standard flag threads into the summariser instruction (swarm-c6v4.7)", async () => {
	const captured: string[] = [];
	const deps = {
		streamSimple: (_model: any, context: any) => {
			for (const m of context.messages) {
				const content = m.content;
				if (typeof content === "string") captured.push(content);
				else if (Array.isArray(content)) for (const b of content) if (b && b.type === "text") captured.push(b.text);
			}
			return {
				result: async () => ({
					role: "assistant",
					content: [{ type: "text", text: "summary text" }],
					api: "openai-completions",
					provider: "p",
					model: "m",
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, billed: true } },
					stopReason: "stop",
					timestamp: 1,
				}),
			};
		},
	};
	const messages = [msg("user", "do the work", T1)];
	const base = {
		prefix: snapshotPrefix(messages as any),
		preparation: {
			firstKeptEntryId: "e9",
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
		},
		model: { provider: "p", id: "m", reasoning: false, contextWindow: 100_000, maxTokens: 8192 } as any,
		maxSummaryTokens: 1000,
		toolChoiceNone: true,
	};
	captured.length = 0;
	await buildCheckpoint(deps as any, base);
	assert.doesNotMatch(captured.join("\n"), /CONTENT STANDARD/, "off: Phase 3 instruction unchanged");
	captured.length = 0;
	await buildCheckpoint(deps as any, { ...base, standard: true, promptVersion: STANDARD_PROMPT_VERSION });
	const joined = captured.join("\n");
	assert.match(joined, /CONTENT STANDARD/, "on: standard addendum reaches the model");
	assert.match(joined, /## UNVERIFIED/, "on: standard sections reach the model");
});

// --- item 22: tiered agency ---------------------------------------------------

function agencyConfig(overrides: Partial<AgencyConfig> = {}): AgencyConfig {
	return { ...DEFAULT_AGENCY_CONFIG, enabled: true, normalTier: "aux", hardTier: "configured", ...overrides };
}

test("agency: fires at a subtask boundary past the meter, suppresses mid-derivation and mid-stuck (swarm-c6v4.7)", () => {
	const boundary = evaluateAgency({
		tokens: 800_000, triggerTokens: 780_000, contextWindow: 1_000_000,
		timing: "task-boundary", atTaskBoundary: true, config: agencyConfig(),
	});
	assert.equal(boundary.action, "fire");
	assert.equal(boundary.tier, "aux", "normal lever tier below hard pressure");
	assert.equal(boundary.hardPressure, false);
	assert.match(boundary.reason, /subtask boundary/);
	const midDerivation = evaluateAgency({
		tokens: 800_000, triggerTokens: 780_000, contextWindow: 1_000_000,
		timing: "post-turn", midDerivation: true, config: agencyConfig(),
	});
	assert.equal(midDerivation.action, "suppress");
	assert.match(midDerivation.reason, /mid-derivation/);
	const stuck = evaluateAgency({
		tokens: 800_000, triggerTokens: 780_000, contextWindow: 1_000_000,
		timing: "post-turn", stuck: true, config: agencyConfig(),
	});
	assert.equal(stuck.action, "suppress");
	assert.match(stuck.reason, /mid-stuck-state/);
	const belowMeter = evaluateAgency({
		tokens: 100, triggerTokens: 780_000, contextWindow: 1_000_000,
		timing: "task-boundary", atTaskBoundary: true, config: agencyConfig(),
	});
	assert.equal(belowMeter.action, "suppress");
	assert.match(belowMeter.reason, /below meter trigger/);
	const deferred = evaluateAgency({
		tokens: 800_000, triggerTokens: 780_000, contextWindow: 1_000_000,
		timing: "defer", config: agencyConfig(),
	});
	assert.equal(deferred.action, "suppress");
	assert.match(deferred.reason, /no calm boundary/);
});

test("agency: hard pressure overrides suppression and selects the hard tier (swarm-c6v4.7)", () => {
	const verdict = evaluateAgency({
		tokens: 960_000, triggerTokens: 780_000, contextWindow: 1_000_000,
		timing: "post-turn", midDerivation: true, stuck: true, config: agencyConfig(),
	});
	assert.equal(verdict.hardPressure, true);
	assert.equal(verdict.action, "fire");
	assert.equal(verdict.tier, "configured", "hard lever tier at hard pressure");
	assert.match(verdict.reason, /hard pressure/);
	assert.equal(normaliseTier("bogus", "lane"), "lane");
	const meter = new AgencyMeter();
	meter.observe(verdict);
	meter.observe(evaluateAgency({
		tokens: 800_000, triggerTokens: 780_000, contextWindow: 1_000_000,
		timing: "task-boundary", atTaskBoundary: true, config: agencyConfig(),
	}));
	assert.deepEqual(meter.counts().fires, 2);
	assert.match(meter.describe(), /fires 2 · suppressions 0/);
	meter.resetSession();
	assert.deepEqual(meter.counts(), { fires: 0, suppressions: 0, lastReason: null });
});

// --- item 21: hook plans -------------------------------------------------------

test("hooks: budget resolution, normalisation bounds, pre-compact plan determinism (swarm-c6v4.7)", () => {
	assert.deepEqual(resolveSummariseBudget(DEFAULT_HOOKS_CONFIG), { deadlineMs: 0, maxOutputTokens: 0 });
	const enabled: HooksConfig = { ...DEFAULT_HOOKS_CONFIG, enabled: true, summariseDeadlineMs: 5000, summariseMaxOutputTokens: 4096 };
	assert.deepEqual(resolveSummariseBudget(enabled), { deadlineMs: 5000, maxOutputTokens: 4096 });
	const normalised = normaliseHooksConfig({ enabled: true, summariseDeadlineMs: -5, summariseMaxOutputTokens: 2_000_000, summariserTier: "bogus", archiveDir: "  " }, DEFAULT_HOOKS_CONFIG);
	assert.equal(normalised.summariseDeadlineMs, 0);
	assert.equal(normalised.summariseMaxOutputTokens, 1_000_000);
	assert.equal(normalised.summariserTier, "lane");
	assert.equal(normalised.archiveDir, null);
	const plan = planPreCompact(PIN_REGION);
	assert.match(plan.instruction, /ACTIVE pin: v1\.4\.0-apothic\.2/);
	assert.match(plan.archiveText, /v1\.4\.0-apothic\.1/, "archive carries the region verbatim, superseded value included");
	assert.ok(plan.anchorCount > 0, "positive control: anchors extracted for the instruction");
	assert.deepEqual(planPreCompact(PIN_REGION), plan, "same region, same plan: extraction is deterministic");
	assert.equal(archiveFileName(0), "archive-1970-01-01T00-00-00-000Z.jsonl");
});

test("hooks: instruction augmentation order and no-op identity; tree augmentation appends only (swarm-c6v4.7)", () => {
	const hooksOn: HooksConfig = { ...DEFAULT_HOOKS_CONFIG, enabled: true, planAugment: true, postCompact: true };
	assert.equal(
		augmentCustomInstructions({ base: undefined, standard: false, hooks: DEFAULT_HOOKS_CONFIG, regionMessages: PIN_REGION }),
		undefined,
		"nothing enabled, nothing to add: pre-Phase-5 behaviour",
	);
	assert.equal(
		augmentCustomInstructions({ base: "  caller focus  ", standard: false, hooks: DEFAULT_HOOKS_CONFIG, regionMessages: PIN_REGION }),
		"caller focus",
	);
	const augmented = augmentCustomInstructions({ base: "caller focus", standard: true, hooks: hooksOn, regionMessages: PIN_REGION })!;
	assert.ok(augmented.startsWith("caller focus"), "caller instructions stay first");
	assert.ok(augmented.indexOf("caller focus") < augmented.indexOf("CONTENT STANDARD"));
	assert.ok(augmented.indexOf("CONTENT STANDARD") < augmented.indexOf("Preservation instruction"));
	const tree = augmentTreeInstructions("caller plan", hooksOn)!;
	assert.ok(tree.startsWith("caller plan"), "plan-time augmentation appends, never replaces");
	assert.match(tree, /Preservation \(hook\)/);
	assert.equal(augmentTreeInstructions("caller plan", DEFAULT_HOOKS_CONFIG), "caller plan");
	assert.match(augmentTreeInstructions(undefined, hooksOn)!, /Preservation \(hook\)/);
	assert.deepEqual(postCompactPlan(DEFAULT_HOOKS_CONFIG), { resetCounters: false, reinjectAuthoritative: false });
	assert.deepEqual(postCompactPlan({ ...DEFAULT_HOOKS_CONFIG, enabled: true }), { resetCounters: true, reinjectAuthoritative: false });
	assert.deepEqual(postCompactPlan(hooksOn), { resetCounters: true, reinjectAuthoritative: true });
});
