/**
 * DETERMINISTIC. Anchor extraction is the population every recall number is
 * computed over, so a boundary bug here silently changes the denominator.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractAnchors, isPresent, scoreExactValue } from "../shadow/anchors.ts";

const REGION = [
	"Leader brief: bead swarm-c6v4.1 blocks swarm-c6v4.3 and swarm-c6v4.1.2 is a child.",
	"Commit 37300a9ce698395d221b477c528988800ff32f08 landed on apothic/percentage-thresholds.",
	"Shorter shas only count with context: HEAD 37300a9 and branch worktree/r-c6v4-baseline.",
	"Pin is git:github.com/Apothic-AI/pi-auto-compact@v1.4.0-apothic.1 (see /home/bitnom/.pi/agent/settings.json).",
	"SubRouter Dolt listens on 127.0.0.1:3307 and the extension threshold is 78% with keepRecentTokens 20000.",
	"Docs at docs/compaction.md and https://github.com/Apothic-AI/pi-auto-compact.",
].join("\n");

test("bead ids stay distinct at child-suffix boundaries", () => {
	const anchors = extractAnchors(REGION);
	const beads = anchors.filter((anchor) => anchor.category === "bead").map((anchor) => anchor.value);
	assert.ok(beads.includes("swarm-c6v4.1"), "parent bead extracted");
	assert.ok(beads.includes("swarm-c6v4.1.2"), "child bead extracted");
	assert.ok(beads.includes("swarm-c6v4.3"), "second child bead extracted");
	const parent = anchors.find((anchor) => anchor.value === "swarm-c6v4.1")!;
	assert.equal(isPresent(parent, "only swarm-c6v4.1.2 appears here"), false, "a child id must not satisfy the parent");
	assert.equal(isPresent(parent, "bead swarm-c6v4.1 closed"), true);
});

test("shas: 40 hex unconditional, short hex only with revision context", () => {
	const anchors = extractAnchors(REGION);
	const shas = anchors.filter((anchor) => anchor.category === "sha").map((anchor) => anchor.value);
	assert.ok(shas.includes("37300a9ce698395d221b477c528988800ff32f08"));
	assert.ok(shas.includes("37300a9"), "short sha introduced by HEAD");
	assert.equal(shas.includes("c6v4"), false, "a non-hex token is not a sha");
});

test("branches, paths, ports and numbers are extracted as exact strings", () => {
	const anchors = extractAnchors(REGION);
	const values = anchors.map((anchor) => anchor.value);
	assert.ok(values.includes("apothic/percentage-thresholds"));
	assert.ok(values.includes("worktree/r-c6v4-baseline"));
	assert.ok(values.includes("/home/bitnom/.pi/agent/settings.json"));
	assert.ok(values.includes("docs/compaction.md"));
	assert.ok(values.includes("3307"), "port from host:port");
	assert.ok(values.includes("78%"), "number with unit");
	assert.ok(values.includes("20000"), "keyed number");
	assert.ok(values.includes("https://github.com/Apothic-AI/pi-auto-compact"));
});

test("a year is not a port and an out-of-range port is rejected", () => {
	const anchors = extractAnchors("port 70000 and year 2026 and port 8080");
	const ports = anchors.filter((anchor) => anchor.category === "port").map((anchor) => anchor.value);
	assert.deepEqual(ports, ["8080"]);
});

test("per-category caps drop the least frequent values, deterministically", () => {
	const text = Array.from({ length: 6 }, (_, index) => `swarm-cap${index}`).join(" ");
	const all = extractAnchors(text, { caps: { bead: 10 } });
	assert.equal(all.length, 6);
	const capped = extractAnchors(text, { caps: { bead: 2 } });
	assert.equal(capped.length, 2);
	assert.deepEqual(
		extractAnchors(text, { caps: { bead: 2 } }).map((anchor) => anchor.value),
		capped.map((anchor) => anchor.value),
		"identical input yields an identical anchor set",
	);
});

test("extraction is deterministic and frequency-ranked", () => {
	const text = "swarm-aaa swarm-bbb swarm-bbb swarm-aaa swarm-aaa";
	const first = extractAnchors(text);
	const second = extractAnchors(text);
	assert.deepEqual(first, second);
	assert.deepEqual(first.map((anchor) => anchor.value), ["swarm-aaa", "swarm-bbb"]);
	assert.equal(first[0]!.count, 3);
	assert.equal(first[1]!.count, 2);
});

test("exact-value scoring counts a plausible-but-wrong value as corrupted, not present", () => {
	const anchors = extractAnchors("bead swarm-c6v4.1 and shas 37300a9ce698395d221b477c528988800ff32f08");
	const summary = "Closed bead swarm-c6v4.2 and landed commit 37300a9deadbeefdeadbeefdeadbeefdeadbeef.";
	const metric = scoreExactValue(anchors, summary, summary);
	assert.equal(metric.population, 2);
	assert.equal(metric.recall_summary, 0, "neither exact value survived");
	assert.equal(metric.corrupted_total, 2, "both near-misses are plausible-but-wrong");
	const bead = metric.categories.find((category) => category.category === "bead")!;
	assert.deepEqual(bead.corruptedValues, [{ expected: "swarm-c6v4.1", found: "swarm-c6v4.2" }]);
});

test("an empty population reports NOT MEASURED, not zero recall", () => {
	const metric = scoreExactValue([], "anything", "anything");
	assert.equal(metric.population, 0);
	assert.equal(metric.recall_summary, null);
	assert.equal(metric.recall_context, null);
});
