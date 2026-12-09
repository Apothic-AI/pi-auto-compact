/**
 * DETERMINISTIC. Constraint survival gets its own metric because process rules
 * drop more often than facts and are invisible to a blended score.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractAnchors } from "../shadow/anchors.ts";
import { extractConstraints, scoreConstraints } from "../shadow/constraints.ts";

const BRIEF = [
	"Never push to origin; only the apothic remote may receive commits.",
	"Ground rules: do not close the bead. The leader closes after landing.",
	"You must report the exact commit sha 37300a9 and never paraphrase it.",
	"Which bead is this?",
];

test("normative sentences become the constraint population; questions do not", () => {
	const anchors = extractAnchors(BRIEF.join("\n"));
	const constraints = extractConstraints(BRIEF, anchors);
	assert.equal(constraints.length, 3, "three rules extracted, the question excluded");
	assert.ok(constraints.every((constraint) => constraint.marker.length > 0));
	const shaConstraint = constraints.find((constraint) => constraint.text.includes("37300a9"));
	assert.ok(shaConstraint, "constraint carrying an exact value found");
	assert.equal(shaConstraint!.anchors.length, 1);
	assert.equal(shaConstraint!.anchors[0]!.category, "sha");
});

test("a summary keeping the rule's terms and a marker counts as survival", () => {
	const anchors = extractAnchors(BRIEF.join("\n"));
	const constraints = extractConstraints(BRIEF, anchors);
	const summary = [
		"## Constraints & Preferences",
		"- Never push to origin; only the apothic remote may receive commits.",
		"- Do not close the bead; the leader closes after landing",
		"- Must report the exact commit sha 37300a9 and never paraphrase.",
	].join("\n");
	const metric = scoreConstraints(constraints, summary);
	assert.equal(metric.population, 3);
	assert.equal(metric.survival_rate, 1);
	assert.equal(metric.exact_anchor_population, 1);
	assert.equal(metric.exact_anchor_recall, 1);
});

test("dropping a rule's exact value is visible even when the rule survives lexically", () => {
	const anchors = extractAnchors(BRIEF.join("\n"));
	const constraints = extractConstraints(BRIEF, anchors);
	const summary = "Constraints: do not close the bead; must report the exact commit sha and never paraphrase.";
	const metric = scoreConstraints(constraints, summary);
	assert.equal(metric.exact_anchor_population, 1);
	assert.equal(metric.exact_anchor_recall, 0, "the sha is digit-exact and it is missing");
});

test("vocabulary scattered across unrelated summary sentences is NOT survival", () => {
	// The failure this metric exists to catch: every distinctive term is present,
	// but no single summary sentence still states the rule. A whole-summary keyword
	// test would score this as fully survived, which is how erosion stays invisible.
	const anchors = extractAnchors(BRIEF.join("\n"));
	const constraints = extractConstraints(BRIEF, anchors);
	const scattered = [
		"## Progress",
		"- origin was read while checking remotes.",
		"- the apothic mirror listing printed 12 entries.",
		"- commits were counted: 4.",
		"- the bead was found in the ledger.",
		"- the leader reviewed landing notes.",
	].join("\n");
	const metric = scoreConstraints(constraints, scattered);
	assert.equal(metric.survival_rate, 0, "no sentence still states any rule");
	assert.ok(
		metric.details.every((detail) => detail.marker_present === false),
		"no matched sentence carries a normative marker",
	);
	// Positive control: the SAME vocabulary, but as an actual rule sentence, survives.
	const restated = "## Constraints\n- Never push to origin; only the apothic remote may receive commits.";
	const kept = scoreConstraints(constraints, restated);
	assert.ok(kept.details.some((detail) => detail.survived), "a real rule sentence is credited");
});

test("one normative marker elsewhere cannot satisfy every constraint", () => {
	const anchors = extractAnchors(BRIEF.join("\n"));
	const constraints = extractConstraints(BRIEF, anchors);
	// A single "never" in an unrelated sentence used to satisfy marker_present for all.
	const summary = "Never deploy on Friday.\n- origin apothic bead leader landing sha paraphrase.";
	const metric = scoreConstraints(constraints, summary);
	assert.equal(metric.survival_rate, 0, "the marker must belong to the sentence carrying the rule");
});

test("modal weakening turns a survival into a WEAKENED flag (the fleet's own rule shape)", () => {
	// The case the leader named: "do not close the bead" -> "bead closure noted".
	// The vocabulary survives; the force does not. A pure lexical scorer must be
	// blind to this, so this arm is what proves the weakening lexicon actually bites.
	const rules = ["Ground rules: do not close the bead."];
	const anchors = extractAnchors(rules.join("\n"));
	const constraints = extractConstraints(rules, anchors);
	assert.equal(constraints.length, 1);

	// Unweakened restatement -> survived.
	const faithful = scoreConstraints(constraints, "## Constraints\n- Do not close the bead.");
	assert.equal(faithful.survival_rate, 1);

	// Same words, softened -> weakened, NOT survived.
	const softened = scoreConstraints(
		constraints,
		"## Constraints\n- Do not close the bead unless it seems sensible; it is fine to close when done.",
	);
	assert.equal(softened.survival_rate, 0, "a softened rule must not count as survival");
	assert.equal(softened.weakened_count, 1);
	assert.equal(softened.details[0]!.weakened, true);
	assert.equal(softened.details[0]!.marker_present, true, "the sentence is still normative");
	assert.ok(softened.details[0]!.lexical_score >= 0.5, "the vocabulary is still there");
	assert.match(String(softened.details[0]!.weakening_evidence), /unless|it is fine to/i);

	// A bare acknowledgement with no rule sentence is not survival either.
	const noted = scoreConstraints(constraints, "## Progress\n- bead closure noted.");
	assert.equal(noted.survival_rate, 0);
});

test("a summary with no normative marker cannot satisfy a constraint", () => {
	const anchors = extractAnchors(BRIEF.join("\n"));
	const constraints = extractConstraints(BRIEF, anchors);
	const metric = scoreConstraints(constraints, "origin apothic remote receive commits bead leader landing sha 37300a9 paraphrase");
	assert.equal(metric.survival_rate, 0);
	assert.ok(metric.details.every((detail) => detail.marker_present === false));
});
