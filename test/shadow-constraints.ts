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

test("a summary with no normative marker cannot satisfy a constraint", () => {
	const anchors = extractAnchors(BRIEF.join("\n"));
	const constraints = extractConstraints(BRIEF, anchors);
	const metric = scoreConstraints(constraints, "origin apothic remote receive commits bead leader landing sha 37300a9 paraphrase");
	assert.equal(metric.survival_rate, 0);
	assert.ok(metric.details.every((detail) => detail.marker_present === false));
});
