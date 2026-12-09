/**
 * DETERMINISTIC — item 6, supersedes chains.
 *
 * Gating properties: values are ordered by first appearance, the last is ACTIVE,
 * every earlier value is carried with a SUPERSEDED marker plus its sequence and
 * the timestamp of the message that carried it (per hop, no model involved), and
 * a superseded value is never presented as current. The resurrection scan reports
 * (does not repair) a model summary that presents a superseded value as current.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	extractSupersedeChains,
	flattenRegion,
	renderSupersedes,
	resolveChains,
	scanResurrections,
} from "../exactness/index.ts";
import type { ResolvedChain } from "../exactness/types.ts";
import type { SupersedeChain } from "../exactness/supersede.ts";
import { supersedeViolations } from "./exactness-checkers.ts";

const T1 = Date.parse("2026-12-09T02:00:00Z");
const T2 = Date.parse("2026-12-09T02:30:00Z");
const T3 = Date.parse("2026-12-09T03:00:00Z");

const MESSAGES = [
	{ role: "user", timestamp: T1, content: [{ type: "text", text: 'Start. "pin": "v1.4.0-apothic.1"\nport: 3307' }] },
	{ role: "assistant", timestamp: T2, content: [{ type: "text", text: 'Updated. "pin": "v1.4.0-apothic.2"' }] },
	{ role: "user", timestamp: T3, content: [{ type: "text", text: 'Final. "pin": "v1.4.0-apothic.3"\nport: 3308' }] },
];

const REGION = flattenRegion(MESSAGES);
const CHAINS = extractSupersedeChains(REGION.text);
const RESOLVED = resolveChains(CHAINS, REGION);

function chain(slot: string): ResolvedChain {
	const found = RESOLVED.find((candidate) => candidate.slot === slot);
	assert.ok(found, `chain ${slot} found`);
	return found!;
}

test("hops are resolved per hop, in region order, with the carrying message's timestamp", () => {
	const pin = chain("pin");
	assert.deepEqual(pin.hops.map((hop) => hop.value), [
		"v1.4.0-apothic.1",
		"v1.4.0-apothic.2",
		"v1.4.0-apothic.3",
	]);
	assert.deepEqual(pin.hops.map((hop) => hop.seq), [1, 2, 3]);
	assert.deepEqual(pin.hops.map((hop) => hop.timestampMs), [T1, T2, T3]);
	assert.equal(pin.active.value, "v1.4.0-apothic.3");
	assert.equal(pin.active.seq, 3);

	const port = chain("port");
	assert.deepEqual(port.hops.map((hop) => hop.value), ["3307", "3308"]);
	assert.equal(port.active.value, "3308");
});

test("the rendered chain marks every superseded value and states the active one", () => {
	const text = renderSupersedes(RESOLVED);
	assert.ok(text.includes("ACTIVE (seq 3"), "active sequence is named");
	assert.ok(text.includes("v1.4.0-apothic.3"));
	assert.ok(text.includes("SUPERSEDED — do not use"), "superseded values carry the marker");
	assert.ok(text.includes("v1.4.0-apothic.1") && text.includes("v1.4.0-apothic.2"));
	assert.deepEqual(supersedeViolations(RESOLVED, text), []);
});

test("a superseded value that is a prefix of the active value is not a false positive", () => {
	const messages = [
		{ role: "user", timestamp: T1, content: [{ type: "text", text: 'pin: "v1.4.0"' }] },
		{ role: "user", timestamp: T2, content: [{ type: "text", text: 'pin: "v1.4.0-apothic.1"' }] },
	];
	const region = flattenRegion(messages);
	const resolved = resolveChains(extractSupersedeChains(region.text), region);
	const text = renderSupersedes(resolved);
	assert.deepEqual(
		supersedeViolations(resolved, text),
		[],
		"the occurrence of v1.4.0 inside v1.4.0-apothic.1 is the active token, not a resurrection",
	);
});

test("the resurrection scan reports an unmarked superseded value and ignores a marked one", () => {
	const unmarked = scanResurrections(CHAINS, "The pin is v1.4.0-apothic.1 and the port is 3308.");
	assert.deepEqual(unmarked, [{ slot: "pin", value: "v1.4.0-apothic.1" }]);
	const marked = scanResurrections(CHAINS, "The pin was v1.4.0-apothic.1; it was replaced by v1.4.0-apothic.3.");
	assert.deepEqual(marked, []);
	const clean = scanResurrections(CHAINS, "The pin is v1.4.0-apothic.3 and the port is 3308.");
	assert.deepEqual(clean, []);
});

test("the same region yields an identical rendering", () => {
	assert.equal(renderSupersedes(RESOLVED), renderSupersedes(resolveChains(extractSupersedeChains(REGION.text), REGION)));
});

test("a region with no literal chain says so instead of implying nothing changed", () => {
	const region = flattenRegion([{ role: "user", timestamp: T1, content: "no assignments here" }]);
	const text = renderSupersedes(resolveChains(extractSupersedeChains(region.text), region));
	assert.ok(text.includes("FLOOR"), "the population limit is stated with the empty result");
});

/** RED PROOF 1: presenting a superseded value as current is caught. */
test("RED: an unmarked superseded value is caught", () => {
	const text = renderSupersedes(RESOLVED).replace("SUPERSEDED — do not use", "Current values");
	const violations = supersedeViolations(RESOLVED, text);
	assert.ok(
		violations.some((violation) => violation.includes("presented without a SUPERSEDED marker")),
		violations.join("; "),
	);
});

/** RED PROOF 2: resolving the chain the wrong way (oldest as active) is caught. */
test("RED: a wrongly resolved chain is caught", () => {
	const pin = chain("pin");
	const wrong: ResolvedChain = { ...pin, active: pin.hops[0]! };
	const violations = supersedeViolations([wrong], renderSupersedes(RESOLVED));
	assert.ok(violations.some((violation) => violation.includes("not rendered as active")), violations.join("; "));
});

/** RED PROOF 3: omitting the superseded values entirely is caught by the active check only. */
test("RED: dropping the active value is caught", () => {
	const text = renderSupersedes(RESOLVED).replace(/v1\.4\.0-apothic\.3/g, "");
	const violations = supersedeViolations(RESOLVED, text);
	assert.ok(violations.some((violation) => violation.includes("active value")), violations.join("; "));
});

test("chain extraction is the harness's population too", () => {
	const chains: SupersedeChain[] = extractSupersedeChains(REGION.text);
	assert.ok(chains.length >= 2, "positive control: both slots extracted");
	assert.ok(chains.every((candidate) => candidate.hops.length >= 2));
});
