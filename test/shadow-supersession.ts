/**
 * DETERMINISTIC. Supersession traps are the failure mode where a summary
 * resurrects a value that was replaced, including over multi-hop chains.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractSupersessionChains, scoreSupersession } from "../shadow/supersession.ts";

test("a slot that changes value twice forms a multi-hop chain", () => {
	const text = [
		'"pin": "v1.4.0-apothic.1"',
		'"pin": "v1.4.0-apothic.2"',
		'"pin": "v1.4.0-apothic.3"',
	].join("\n");
	const chains = extractSupersessionChains(text);
	const pin = chains.find((chain) => chain.slot === "pin");
	assert.ok(pin, "pin chain found");
	assert.deepEqual(pin!.values, ["v1.4.0-apothic.1", "v1.4.0-apothic.2", "v1.4.0-apothic.3"]);
});

test("repeating the same value is not a supersession", () => {
	const text = "port: 3307\nport: 3307\n";
	assert.equal(extractSupersessionChains(text).length, 0);
});

test("summary keeping only the active value scores clean", () => {
	const chains = extractSupersessionChains('"pin": "v1"\n"pin": "v2"');
	const metric = scoreSupersession(chains, "The pin is v2.");
	assert.equal(metric.population, 1);
	assert.equal(metric.active_present_rate, 1);
	assert.equal(metric.resurrection_rate, 0);
});

test("a superseded value with no marker is a resurrection", () => {
	const chains = extractSupersessionChains('"pin": "v1"\n"pin": "v2"');
	const metric = scoreSupersession(chains, "The pin is v1.");
	assert.equal(metric.active_present_rate, 0);
	assert.equal(metric.resurrection_rate, 1);
	assert.deepEqual(metric.details[0]!.superseded_resurrected, ["v1"]);
});

test("a superseded value marked as replaced is not a resurrection", () => {
	const chains = extractSupersessionChains('"pin": "v1"\n"pin": "v2"');
	const metric = scoreSupersession(chains, "The pin was v1; it was replaced by v2.");
	assert.equal(metric.resurrection_rate, 0);
	assert.deepEqual(metric.details[0]!.superseded_marked, ["v1"]);
});

test("multi-hop metrics are reported over chains with three or more values", () => {
	const chains = extractSupersessionChains('"port": "3306"\n"port": "3307"\n"port": "3308"');
	const metric = scoreSupersession(chains, "Dolt now listens on 3308.");
	assert.equal(metric.multihop_population, 1);
	assert.equal(metric.multihop_active_present_rate, 1);
	assert.equal(metric.multihop_resurrection_rate, 0);

	const resurrected = scoreSupersession(chains, "Dolt listens on 3306 or 3308.");
	assert.equal(resurrected.multihop_resurrection_rate, 1, "3306 presented as current despite 3308 being active");
});
