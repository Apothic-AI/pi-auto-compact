/**
 * DETERMINISTIC — item 5, the verbatim instruction ledger.
 *
 * Gating properties: real operator/leader messages are quoted byte-for-byte
 * (head is a prefix, tail is a suffix), newest first, every elided middle is
 * counted and its count rendered, the budget is respected, and synthetic rows are
 * excluded by a marker that must START the message (so a real brief that merely
 * mentions a marker is kept).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildLedger,
	classifyScaffold,
	elideMessage,
	renderLedger,
	userTexts,
} from "../exactness/index.ts";
import { ledgerViolations } from "./exactness-checkers.ts";

const T = (iso: string): number => Date.parse(iso);

const MESSAGES = [
	{
		role: "user",
		timestamp: T("2026-12-09T02:00:00Z"),
		content: [{ type: "text", text: "First instruction: do not close the bead. Reference swarm-c6v4.3." }],
	},
	{ role: "assistant", timestamp: T("2026-12-09T02:01:00Z"), content: [{ type: "text", text: "Working." }] },
	{
		role: "user",
		timestamp: T("2026-12-09T02:02:00Z"),
		content: "<pi_context>\nContext configured for this session by the operator.\n</pi_context>",
	},
	{
		role: "user",
		timestamp: T("2026-12-09T02:03:00Z"),
		content: [{ type: "text", text: "Second instruction: never push to origin; apothic is ours." }],
	},
	{
		role: "user",
		timestamp: T("2026-12-09T02:04:00Z"),
		content: [{ type: "text", text: "Stop. Never mind that last step." }],
	},
];

const SOURCES = userTexts(MESSAGES);

test("real messages are quoted newest-first and synthetic rows are excluded", () => {
	const ledger = buildLedger(SOURCES);
	assert.equal(ledger.realMessages, 3, "three real user messages");
	assert.deepEqual(
		ledger.entries.map((entry) => entry.messageIndex),
		[4, 3, 0],
		"newest first",
	);
	assert.deepEqual(ledger.excluded, [{ messageIndex: 2, reason: "injected-context" }]);
	assert.equal(ledger.notQuoted, 0);
	assert.deepEqual(ledgerViolations(ledger, SOURCES, renderLedger(ledger)), []);
});

test("quoted halves are byte-identical and an elided middle is counted", () => {
	const ledger = buildLedger(SOURCES, { perMessageChars: 20, budgetChars: 100 });
	assert.ok(ledger.entries.length > 0);
	for (const entry of ledger.entries) {
		const source = SOURCES.find((candidate) => candidate.messageIndex === entry.messageIndex)!;
		assert.ok(source.text.startsWith(entry.head), "head is a prefix");
		assert.ok(entry.tail.length === 0 || source.text.endsWith(entry.tail), "tail is a suffix");
		assert.equal(entry.elidedChars, source.text.length - entry.headChars - entry.tailChars);
	}
	const withElision = ledger.entries.find((entry) => entry.elidedChars > 0);
	assert.ok(withElision, "positive control: at least one message needed elision");
	const text = renderLedger(ledger);
	assert.ok(text.includes(`[elided ${withElision!.elidedChars} characters verbatim]`));
	assert.deepEqual(ledgerViolations(ledger, SOURCES, text), []);
});

test("the budget is respected and messages that do not fit are counted, not forgotten", () => {
	const ledger = buildLedger(SOURCES, { budgetChars: 20, perMessageChars: 2000 });
	assert.ok(ledger.chars <= 20, `used ${ledger.chars} of 20`);
	assert.ok(ledger.notQuoted > 0, "positive control: the budget forced messages out");
	const text = renderLedger(ledger);
	assert.ok(text.includes(`not quoted (budget exhausted): ${ledger.notQuoted}`));
	assert.deepEqual(ledgerViolations(ledger, SOURCES, text), []);
});

test("elideMessage never overlaps head and tail", () => {
	const text = "abcdefghij";
	for (const limit of [1, 2, 5, 9, 10, 11]) {
		const { head, tail, elidedChars } = elideMessage(text, limit, 0.6);
		assert.equal(head.length + tail.length + elidedChars, text.length);
		assert.ok(head.length + tail.length <= Math.max(1, limit));
		assert.ok(text.startsWith(head));
		assert.ok(tail.length === 0 || text.endsWith(tail));
	}
});

test("scaffold classification requires the marker to start the message", () => {
	assert.equal(classifyScaffold("<pi_context>\nContext configured"), "injected-context");
	assert.equal(classifyScaffold("<codemode_reminder>always</codemode_reminder>"), "system-reminder");
	assert.equal(classifyScaffold("<summary>previous</summary>"), "compaction-summary");
	assert.equal(classifyScaffold("# Skill: beads"), "skill-expansion");
	assert.equal(classifyScaffold("   \n  "), "empty");
	assert.equal(
		classifyScaffold("Use <pi_context> only as a marker in the fixture; the rule still stands."),
		null,
		"a real brief that MENTIONS a marker is not excluded",
	);
});

test("the same region yields an identical ledger", () => {
	const first = renderLedger(buildLedger(SOURCES));
	const second = renderLedger(buildLedger(SOURCES));
	assert.equal(first, second);
});

/** RED PROOF 1: reversing the order violates newest-first. */
test("RED: an oldest-first ledger is caught", () => {
	const ledger = buildLedger(SOURCES);
	const reversed = { ...ledger, entries: [...ledger.entries].reverse().map((entry, index) => ({ ...entry, rank: index + 1 })) };
	const violations = ledgerViolations(reversed, SOURCES, renderLedger(reversed));
	assert.ok(violations.some((violation) => violation.includes("newest-first")), violations.join("; "));
});

/** RED PROOF 2: cutting a message without counting the cut is caught. */
test("RED: an uncounted elision is caught", () => {
	const ledger = buildLedger(SOURCES);
	const first = ledger.entries[0]!;
	const source = SOURCES.find((candidate) => candidate.messageIndex === first.messageIndex)!;
	const mutant = {
		...ledger,
		entries: [
			{
				...first,
				head: source.text.slice(0, 5),
				tail: "",
				headChars: 5,
				tailChars: 0,
				elidedChars: 0,
			},
		],
	};
	const violations = ledgerViolations(mutant, SOURCES, renderLedger(mutant));
	assert.ok(violations.some((violation) => violation.includes("unaccounted")), violations.join("; "));
});

/** RED PROOF 3: an elision rendered without its count is caught. */
test("RED: an elision marker without a count is caught", () => {
	const ledger = buildLedger(SOURCES, { perMessageChars: 20, budgetChars: 100 });
	const text = renderLedger(ledger).replace(/\[elided \d+ characters verbatim\]/g, "[elided]");
	const violations = ledgerViolations(ledger, SOURCES, text);
	assert.ok(violations.some((violation) => violation.includes("not rendered")), violations.join("; "));
});
