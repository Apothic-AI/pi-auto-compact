/**
 * DETERMINISTIC — items 7 and 8, and the end-to-end acceptance property.
 *
 * ACCEPTANCE: a string present in the compacted region either appears
 * BYTE-IDENTICAL in the checkpoint, or is recorded as dropped with the drop
 * counted. This file checks that over an assembled appendix, and every arm has a
 * mutant that must fail it.
 *
 * Also here: the appendix is a PURE function of its input (no clock, no model, no
 * await), so the anchor-section digest is a stability check rather than a
 * timestamp in disguise.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import {
	buildAppendix,
	buildLedger,
	DEFAULT_EXACTNESS_CONFIG,
	extractAnchorIndex,
	extractSupersedeChains,
	flattenRegion,
	HANDOFF_GUARDS,
	renderRecovery,
	resolveChains,
	userTexts,
} from "../exactness/index.ts";
import {
	anchorViolations,
	guardViolations,
	ledgerViolations,
	recoveryViolations,
	supersedeViolations,
} from "./exactness-checkers.ts";

const T = (iso: string): number => Date.parse(iso);

const MESSAGES = [
	{
		role: "user",
		timestamp: T("2026-12-09T02:00:00Z"),
		content: [
			{
				type: "text",
				text:
					"You are the worker for swarm-c6v4.3. Do not close the bead; leave it in_progress. " +
					"Never push to origin — apothic is ours.",
			},
		],
	},
	{
		role: "assistant",
		timestamp: T("2026-12-09T02:05:00Z"),
		content: [{ type: "text", text: "Reading /home/bitnom/.herdr/worktrees/pi-auto-compact-ft40/extensions/auto-compact.ts" }],
	},
	{
		role: "toolResult",
		timestamp: T("2026-12-09T02:06:00Z"),
		content: [{ type: "text", text: "commit 1201908f4b6d0b6a72e2a0c9a2c4dbb0e5a41f37 on worktree/r-c6v4-exactness" }],
	},
	{
		role: "user",
		timestamp: T("2026-12-09T02:07:00Z"),
		content: "<pi_context>\nContext configured for this session by the operator.\n</pi_context>",
	},
	{
		role: "user",
		timestamp: T("2026-12-09T02:10:00Z"),
		content: [{ type: "text", text: 'Change of plan. "pin": "v1.4.0-apothic.1"\nport: 3307' }],
	},
	{ role: "assistant", timestamp: T("2026-12-09T02:20:00Z"), content: [{ type: "text", text: 'Ack. "pin": "v1.4.0-apothic.2"' }] },
	{
		role: "user",
		timestamp: T("2026-12-09T02:30:00Z"),
		content: [
			{
				type: "text",
				text:
					'Final values. "pin": "v1.4.0-apothic.3"\nport: 3308\nthreshold 78%\nquota 250 GB\n' +
					"PR #42\nTypeError: cannot read properties of undefined\nhttps://github.com/Apothic-AI/pi-auto-compact",
			},
		],
	},
];

const BASE = {
	messages: MESSAGES,
	summary: "The pin is v1.4.0-apothic.1 and the port is 3307. Work continues.",
	firstKeptEntryId: "entry-42",
	transcriptPath: "/home/bitnom/.pi/agent/sessions/x/session.jsonl",
	sessionId: "01a258d5-bfd7-76f7-90b0-cfe801861614",
} as const;

const REGION = flattenRegion(MESSAGES);
const APPENDIX = buildAppendix(BASE);
const INDEX = extractAnchorIndex(REGION.text, {
	budget: DEFAULT_EXACTNESS_CONFIG.anchorBudget,
	maxValueChars: DEFAULT_EXACTNESS_CONFIG.maxValueChars,
});
const LEDGER = buildLedger(userTexts(MESSAGES), {
	budgetChars: DEFAULT_EXACTNESS_CONFIG.ledgerBudgetChars,
	perMessageChars: DEFAULT_EXACTNESS_CONFIG.ledgerPerMessageChars,
});
const RESOLVED = resolveChains(extractSupersedeChains(REGION.text), REGION);

test("ACCEPTANCE: every extracted value is carried byte-identically or counted as dropped", () => {
	assert.ok(INDEX.anchors.length > 10, "positive control: the fixture has anchors");
	assert.ok(APPENDIX.text.length > 0, "positive control: an appendix was built");
	assert.deepEqual(anchorViolations(INDEX, APPENDIX.text), []);
	for (const anchor of INDEX.anchors) {
		assert.ok(APPENDIX.text.includes(anchor.value), `carried byte-identically: ${anchor.value}`);
	}
});

/**
 * Pinned independently of the implementation list: if a guard is renamed or
 * dropped, this fails even though every remaining guard still "passes" its own
 * presence check. Without this, removing a clause is invisible.
 */
const EXPECTED_GUARDS = [
	"reference-only",
	"latest-user-wins",
	"reverse-signals",
	"memory-authoritative",
	"tools-active",
] as const;

test("the handoff guard set is pinned, not derived from itself", () => {
	assert.deepEqual(
		HANDOFF_GUARDS.map((guard) => guard.id),
		[...EXPECTED_GUARDS],
		"the guard set is exactly the five required clauses",
	);
	for (const id of EXPECTED_GUARDS) {
		assert.ok(APPENDIX.text.includes(`[${id}]`), `guard ${id} present in the checkpoint`);
	}
});

test("item 5, 6, 7 and 8 hold together in the assembled checkpoint", () => {
	assert.deepEqual(ledgerViolations(LEDGER, userTexts(MESSAGES), APPENDIX.text), []);
	assert.deepEqual(supersedeViolations(RESOLVED, APPENDIX.text), []);
	assert.deepEqual(
		recoveryViolations(APPENDIX.text, {
			transcriptPath: BASE.transcriptPath,
			sessionId: BASE.sessionId,
			firstKeptEntryId: BASE.firstKeptEntryId,
		}),
		[],
	);
	assert.deepEqual(guardViolations(APPENDIX.text, HANDOFF_GUARDS), []);
	assert.ok(APPENDIX.text.includes("THIS APPENDIX WINS"), "precedence over the paraphrase is stated");
	assert.ok(APPENDIX.text.includes("PROJECTION"), "compaction is described as a projection");
});

test("the details record the digest and the evidence a later gate needs", () => {
	const details = APPENDIX.details;
	assert.ok(details);
	assert.equal(details!.schema, 1);
	assert.equal(details!.anchor_section_digest, APPENDIX.anchorSection!.digest);
	const supersededDropped = details!.anchors.drops
		.filter((drop) => drop.reason === "superseded")
		.reduce((sum, drop) => sum + drop.count, 0);
	assert.ok(supersededDropped >= 1, "the superseded port value is excluded from the current-value list");
	assert.equal(
		details!.anchors.carried + supersededDropped,
		INDEX.anchors.length,
		"carried + superseded-excluded === the extracted population",
	);
	assert.equal(details!.region.segments > 0, true);
	assert.equal(details!.ledger.quoted, LEDGER.entries.length);
	assert.equal(details!.supersedes.chains, RESOLVED.length);
	assert.equal(details!.supersedes.multihop >= 1, true, "the fixture has a three-value pin chain");
	const resurrections = details!.supersedes.resurrections.map((item) => `${item.slot}:${item.value}`);
	assert.deepEqual(resurrections.sort(), ["pin:v1.4.0-apothic.1", "port:3307"]);
});

test("the appendix is a pure function of its input: no clock, no model, no await", () => {
	assert.equal(buildAppendix(BASE).text, APPENDIX.text, "identical input, identical appendix");
	assert.equal(APPENDIX instanceof Promise, false, "synchronous: no provider call can be hiding here");
	const sources = readdirSync(new URL("../exactness/", import.meta.url))
		.filter((name) => name.endsWith(".ts"))
		.map((name) => readFileSync(new URL(`../exactness/${name}`, import.meta.url), "utf8"));
	const joined = sources.join("\n");
	assert.equal(/Date\.now\(|new Date\(\)/.test(joined), false, "no ambient clock read");
	assert.equal(/\bawait\b/.test(joined), false, "no await: the layer cannot call a model");
});

test("the layer is switchable and returns nothing when disabled", () => {
	const off = buildAppendix({ ...BASE, config: { enabled: false } });
	assert.equal(off.text, "");
	assert.equal(off.details, null);
});

test("a budget-limited appendix still accounts for every dropped value", () => {
	const limited = buildAppendix({ ...BASE, config: { anchorBudget: 4 } });
	// The appendix excludes superseded values from the current-value list before
	// spending budget, so the expectation must apply the same exclusion or it scores
	// a different population than the one the appendix rendered.
	const superseded = new Set(
		RESOLVED.flatMap((chain) => chain.hops.slice(0, -1).map((hop) => hop.value)),
	);
	const limitedIndex = extractAnchorIndex(REGION.text, { budget: 4, excludeValues: superseded });
	assert.equal(limitedIndex.anchors.length, 4);
	assert.ok(limitedIndex.drops.some((drop) => drop.reason === "budget"), "positive control: the budget bit");
	assert.deepEqual(anchorViolations(limitedIndex, limited.text), []);
});

/** RED PROOF 1: a checkpoint that drops a value without a drop line fails acceptance. */
test("RED: a silent drop in the checkpoint is caught", () => {
	const limited = buildAppendix({ ...BASE, config: { anchorBudget: 4 } });
	const limitedIndex = extractAnchorIndex(REGION.text, { budget: 4 });
	// A value that lives ONLY in the anchor section; a bead id also appears in the
	// verbatim ledger, so removing it there would still leave the string present and
	// the arm would pass for the wrong reason.
	const victim = limitedIndex.anchors.find((anchor) => anchor.category === "sha") ?? limitedIndex.anchors[0]!;
	const mutant = limited.text.split(victim.value).join("");
	assert.ok(
		anchorViolations(limitedIndex, mutant).some((violation) => violation.includes(victim.value)),
		"removing a value from the checkpoint is detected",
	);
});

/** RED PROOF 2: deleting the drop line is the silent-drop defect itself. */
test("RED: deleting the drop line is caught", () => {
	const limited = buildAppendix({ ...BASE, config: { anchorBudget: 4 } });
	const limitedIndex = extractAnchorIndex(REGION.text, { budget: 4 });
	const mutant = limited.text.replace(/^dropped and counted \(a drop is never silent\).*$/m, "");
	const violations = anchorViolations(limitedIndex, mutant);
	assert.ok(violations.some((violation) => violation.includes("drop line missing")), violations.join("; "));
});

/** RED PROOF 3: a missing handoff guard is caught, for each guard. */
test("RED: every missing handoff guard is caught", () => {
	for (const guard of HANDOFF_GUARDS) {
		const mutant = APPENDIX.text.replace(`[${guard.id}]`, `[removed]`);
		const violations = guardViolations(mutant, HANDOFF_GUARDS);
		assert.ok(
			violations.some((violation) => violation.includes(guard.id)),
			`guard ${guard.id} removal detected`,
		);
	}
});

/** RED PROOF 4: a recovery footer without a search instruction or the append-only guarantee fails. */
test("RED: a degraded recovery footer is caught", () => {
	const recovery = renderRecovery({
		transcriptPath: BASE.transcriptPath,
		sessionId: BASE.sessionId,
		firstKeptEntryId: BASE.firstKeptEntryId,
	});
	assert.ok(APPENDIX.text.includes(recovery), "the assembled appendix contains that exact footer");
	// The mutants are applied to the FOOTER, not to the whole appendix: the handoff
	// guards also say "append-only", so a whole-appendix search would keep passing.
	const noSearch = recovery.replace(/^- search: .*$/m, "");
	assert.ok(
		recoveryViolations(noSearch, {
			transcriptPath: BASE.transcriptPath,
			sessionId: BASE.sessionId,
			firstKeptEntryId: BASE.firstKeptEntryId,
		}).some((violation) => violation.includes("search instruction")),
	);
	const noAppendOnly = recovery.replace(/append-only/g, "rewritten");
	assert.ok(
		recoveryViolations(noAppendOnly, {
			transcriptPath: BASE.transcriptPath,
			sessionId: BASE.sessionId,
			firstKeptEntryId: BASE.firstKeptEntryId,
		}).some((violation) => violation.includes("append-only")),
	);
	const noPointer = recovery.split(BASE.transcriptPath).join("<redacted>");
	assert.ok(
		recoveryViolations(noPointer, {
			transcriptPath: BASE.transcriptPath,
			sessionId: BASE.sessionId,
			firstKeptEntryId: BASE.firstKeptEntryId,
		}).some((violation) => violation.includes("transcript path")),
	);
});

/** RED PROOF 5: an unmarked superseded value in the checkpoint is caught. */
test("RED: a resurrected pin in the checkpoint is caught", () => {
	const mutant = APPENDIX.text.replace(/SUPERSEDED — do not use/g, "Also current");
	const violations = supersedeViolations(RESOLVED, mutant);
	assert.ok(
		violations.some((violation) => violation.includes("SUPERSEDED marker")),
		violations.join("; "),
	);
});
