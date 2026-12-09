/**
 * DETERMINISTIC. Aggregation must never turn "no population" into "zero recall".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractAnchors, scoreExactValue } from "../shadow/anchors.ts";
import { formatRate, mergeConstraints, mergeExactValue, mergeSupersession, recurringMetric } from "../shadow/score.ts";
import { extractSupersessionChains, scoreSupersession } from "../shadow/supersession.ts";

test("recurring detail is separated from one-shot detail", () => {
	const text = "swarm-aaa swarm-aaa swarm-aaa swarm-bbb";
	const anchors = extractAnchors(text);
	const metric = recurringMetric(anchors, "swarm-aaa was closed.", 3);
	assert.equal(metric.recurring_population, 1);
	assert.equal(metric.recurring_recall_summary, 1);
	assert.equal(metric.oneshot_population, 1);
	assert.equal(metric.oneshot_recall_summary, 0);
	assert.equal(metric.delta, 1);
});

test("empty populations merge to null, never to zero", () => {
	const merged = mergeExactValue([scoreExactValue([], "", "")]);
	assert.equal(merged.population, 0);
	assert.equal(merged.recall_summary, null);
	assert.equal(formatRate(null), "NOT MEASURED");
	assert.equal(formatRate(0), "0.0%");
});

test("pooling sums category populations across transcripts", () => {
	const a = scoreExactValue(extractAnchors("swarm-aaa and port 8080"), "swarm-aaa", "");
	const b = scoreExactValue(extractAnchors("swarm-bbb and port 9090"), "port 9090", "");
	const merged = mergeExactValue([a, b]);
	assert.equal(merged.population, 4);
	assert.equal(merged.recall_summary, 0.5);
	const bead = merged.categories.find((category) => category.category === "bead")!;
	assert.equal(bead.total, 2);
	assert.equal(bead.present, 1);
});

test("constraint and supersession pools keep their units and populations", () => {
	const constraints = mergeConstraints([]);
	assert.equal(constraints.population, 0);
	assert.equal(constraints.unit, "constraints");
	assert.equal(constraints.survival_rate, null);

	const chains = extractSupersessionChains('"pin": "v1"\n"pin": "v2"');
	const supersession = mergeSupersession([scoreSupersession(chains, "pin is v2")]);
	assert.equal(supersession.population, 1);
	assert.equal(supersession.unit, "chains");
	assert.equal(supersession.active_present_rate, 1);
});
