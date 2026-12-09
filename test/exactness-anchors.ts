/**
 * DETERMINISTIC — item 4, the anchor index.
 *
 * Gating properties: exact strings only (every carried value is a substring of
 * the region), per-category caps and the total budget are enforced, every dropped
 * value is counted by reason and category (emitted + dropped === total), nothing
 * is truncated mid-token, and the anchor section's digest is a real hash of the
 * section (stable for a stable input, different for a changed one).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	extractAnchorIndex,
	extractAnchors,
	renderAnchorSection,
	type AnchorIndex,
} from "../exactness/index.ts";
import { anchorViolations, sha256Text } from "./exactness-checkers.ts";

const REGION = [
	"Leader brief for swarm-c6v4.3 (child of swarm-c6v4, sibling swarm-c6v4.1).",
	"Commit 1201908f4b6d0b6a72e2a0c9a2c4dbb0e5a41f37 landed on worktree/r-c6v4-exactness.",
	"Pin git:github.com/Apothic-AI/pi-auto-compact@v1.4.0, config /home/bitnom/.pi/agent/pi-auto-compact.json.",
	"Dolt is on 127.0.0.1:3307; threshold 78%; quota 250 GB; limit 20000.",
	"See docs/exactness.md and https://github.com/Apothic-AI/pi-auto-compact (PR #42).",
	"Failure was TypeError: cannot read properties of undefined (reading 'summary') and ERR_MODULE_NOT_FOUND.",
].join("\n");

test("every carried anchor is a byte-identical substring of the region", () => {
	const index = extractAnchorIndex(REGION);
	assert.ok(index.anchors.length > 10, "positive control: the fixture actually extracts anchors");
	for (const anchor of index.anchors) {
		assert.ok(
			REGION.includes(anchor.value),
			`${anchor.category} value is not a substring of the region: ${anchor.value}`,
		);
	}
	const categories = new Set(index.anchors.map((anchor) => anchor.category));
	for (const expected of ["bead", "sha", "branch", "path", "port", "pr", "number", "error", "url"]) {
		assert.ok(categories.has(expected as never), `category ${expected} extracted from the fixture`);
	}
});

test("per-category caps keep the highest-ranked values and count the rest", () => {
	const index = extractAnchorIndex(REGION, { caps: { bead: 2 } });
	assert.equal(index.totals.bead, 3, "three distinct beads in the fixture");
	assert.equal(index.emitted.bead, 2, "cap of two applied");
	assert.deepEqual(
		index.drops.filter((drop) => drop.category === "bead"),
		[{ reason: "cap", category: "bead", count: 1 }],
	);
	assert.deepEqual(anchorViolations(index, renderAnchorSection(index).text), []);
});

test("the total budget is interleaved across categories and every cut is counted", () => {
	const index = extractAnchorIndex(REGION, { budget: 3 });
	assert.equal(index.anchors.length, 3, "budget enforced exactly");
	const dropped = index.drops.filter((drop) => drop.reason === "budget").reduce((sum, drop) => sum + drop.count, 0);
	const totalValues = Object.values(index.totals).reduce((a, b) => a + b, 0);
	assert.equal(index.anchors.length + dropped, totalValues, "carried + dropped === population");
	for (const category of Object.keys(index.totals) as (keyof typeof index.totals)[]) {
		const categoryDropped = index.drops
			.filter((drop) => drop.category === category)
			.reduce((sum, drop) => sum + drop.count, 0);
		assert.equal(index.emitted[category] + categoryDropped, index.totals[category], `${category} accounting`);
	}
	assert.deepEqual(anchorViolations(index, renderAnchorSection(index).text), []);
});

test("an over-long value is dropped whole, never truncated mid-token", () => {
	const longUrl = `https://example.com/${"a".repeat(400)}`;
	const index = extractAnchorIndex(`link ${longUrl}`);
	assert.equal(index.emitted.url, 0, "the long url is not carried");
	assert.deepEqual(
		index.drops.filter((drop) => drop.category === "url"),
		[{ reason: "length", category: "url", count: 1 }],
	);
	const section = renderAnchorSection(index);
	assert.equal(section.text.includes(longUrl), false);
	assert.equal(section.text.includes(longUrl.slice(0, 40)), false, "no truncated prefix is rendered");
	assert.deepEqual(anchorViolations(index, section.text), []);
});

test("the anchor-section digest is a real hash: stable, recomputable, and input-sensitive", () => {
	const first = renderAnchorSection(extractAnchorIndex(REGION));
	const second = renderAnchorSection(extractAnchorIndex(REGION));
	assert.equal(first.digest, second.digest, "stable for a stable input");
	assert.equal(first.digest, sha256Text(first.text), "the digest is the sha256 of the rendered section");
	const changed = renderAnchorSection(extractAnchorIndex(REGION.replace("3307", "3308")));
	assert.notEqual(changed.digest, first.digest, "positive control: a changed value changes the digest");
	assert.match(first.digest, /^[0-9a-f]{64}$/);
});

/** RED PROOF 1: truncating a value must fail the byte-identical property. */
test("RED: a truncating renderer is caught", () => {
	const index = extractAnchorIndex(REGION);
	const mutant = index.anchors
		.map((anchor) => `- ${anchor.category}: ${anchor.value.slice(0, 8)}`)
		.join("\n");
	const violations = anchorViolations(index, mutant);
	assert.ok(violations.some((violation) => violation.startsWith("missing exact value")), violations.join("; "));
});

/** RED PROOF 2: dropping a value without recording the drop must be caught. */
test("RED: a silent drop is caught", () => {
	const index = extractAnchorIndex(REGION);
	const section = renderAnchorSection(index).text;
	const victim = index.anchors[0]!;
	const mutant = section.replace(victim.value, "");
	const violations = anchorViolations(index, mutant);
	assert.ok(
		violations.some((violation) => violation.includes(victim.value)),
		"the checker notices a removed value",
	);
});

/** RED PROOF 3: a drop line without the count is not accounting. */
test("RED: a drop line missing its count is caught", () => {
	const index = extractAnchorIndex(REGION, { caps: { bead: 2 } });
	const section = renderAnchorSection(index).text;
	const mutant = section.replace("bead 1", "bead");
	const violations = anchorViolations(index, mutant);
	assert.ok(
		violations.some((violation) => violation.includes("drop count not rendered")),
		violations.join("; "),
	);
});

test("the harness extractor and the layer share one population", () => {
	const index: AnchorIndex = extractAnchorIndex(REGION);
	assert.deepEqual(
		extractAnchors(REGION).map((anchor) => `${anchor.category}\u0000${anchor.value}`),
		index.anchors.map((anchor) => `${anchor.category}\u0000${anchor.value}`),
		"shadow/ re-export and the layer must not drift",
	);
});
