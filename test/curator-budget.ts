/**
 * DETERMINISTIC — the discarded-candidate budget and its realised cost.
 *
 * ACCEPTANCE: the cost of discarded candidates is MEASURED and reported as a
 * number. This file makes the number unavoidable: two discarded candidates at
 * $0.001 each must produce exactly $0.002 of waste and 2,020 discarded tokens,
 * and the explicit budget must stop a third prepare.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_PREPARE_AHEAD_CONFIG,
	PrepareAhead,
	SUMMARY_PROMPT_VERSION,
} from "../curator/index.ts";
import type { PrepareJob } from "../curator/prepare-ahead.ts";
import {
	makeCandidate,
	makeEntries,
	makePreparation,
	makePrefix,
	messagesOf,
	produced,
	usage,
} from "./curator-fixtures.ts";

const entries = makeEntries();
const candidate = makeCandidate(entries);

function config(overrides: Record<string, unknown> = {}) {
	return {
		...DEFAULT_PREPARE_AHEAD_CONFIG,
		enabled: true,
		marginPercent: 4,
		maxDiscarded: 2,
		minTurnsBetweenPrepares: 0,
		...overrides,
	};
}

function makeJob(controllerConfig: ReturnType<typeof config>, turnIndex: number, jobOverrides: Partial<PrepareJob> = {}): PrepareJob {
	return {
		percent: 75,
		threshold: 78,
		willContinue: true,
		completed: true,
		alreadyCompacting: false,
		turnIndex,
		generation: 1,
		modelKey: candidate.modelKey,
		promptVersion: SUMMARY_PROMPT_VERSION,
		authFingerprint: "auth-1",
		nowMs: 1,
		prefix: makePrefix(entries),
		entries,
		preparation: makePreparation(entries, "e3"),
		estimatedRequestTokens: 100,
		produce: produced(usage(0.001, 100, 10, 900)),
		...jobOverrides,
	};
}

async function waitForCandidate(controller: PrepareAhead): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (!controller.stats().inFlight && controller.stats().active) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`candidate did not arrive; stats=${JSON.stringify(controller.stats())}`);
}

function takeInput(modelKey = candidate.modelKey) {
	return {
		generation: 1,
		modelKey,
		promptVersion: SUMMARY_PROMPT_VERSION,
		authFingerprint: "auth-1",
		entries,
		llmMessages: messagesOf(entries),
		nowMs: Date.now(),
	};
}

test("budget: two discarded candidates cost exactly $0.002 and 2,020 tokens", async () => {
	const cfg = config();
	const controller = new PrepareAhead({ config: () => cfg, now: () => Date.now() });

	for (const turnIndex of [1, 2]) {
		const started = controller.maybePrepare(makeJob(cfg, turnIndex));
		assert.equal(started.started, true, JSON.stringify(started));
		await waitForCandidate(controller);
		const result = controller.take(takeInput("p/other@high|p/m@high"));
		assert.equal(result.kind, "discarded");
	}

	const stats = controller.stats();
	assert.equal(stats.prepared, 2);
	assert.equal(stats.discarded, 2);
	assert.equal(stats.spliced, 0);
	assert.equal(stats.discardedCostUsd, 0.002);
	assert.equal(stats.discardedInputTokens, 200);
	assert.equal(stats.discardedCachedTokens, 1800);
	assert.equal(stats.discardedOutputTokens, 20);
	assert.equal(stats.discardedInputTokens + stats.discardedCachedTokens + stats.discardedOutputTokens, 2020);
	assert.equal(stats.wastedFraction, 1);
	assert.equal(stats.discardRate, 1);
	assert.equal(stats.budgetExhausted, true);
	assert.equal(stats.coverage, 1);
	assert.match(controller.describe(), /wasted \$0\.002000/);
	assert.match(controller.describe(), /BUDGET EXHAUSTED/);

	const third = controller.maybePrepare(makeJob(cfg, 3));
	assert.equal(third.started, false);
	assert.match(third.started === false ? third.skipped : "", /discard budget exhausted/);
});

test("budget: a spliced candidate is counted as used, not waste", async () => {
	const cfg = config();
	const controller = new PrepareAhead({ config: () => cfg, now: () => Date.now() });
	assert.equal(controller.maybePrepare(makeJob(cfg, 1)).started, true);
	await waitForCandidate(controller);
	const result = controller.take(takeInput());
	assert.equal(result.kind, "spliced");
	const stats = controller.stats();
	assert.equal(stats.prepared, 1);
	assert.equal(stats.spliced, 1);
	assert.equal(stats.discarded, 0);
	assert.equal(stats.usedCostUsd, 0.001);
	assert.equal(stats.discardedCostUsd, 0);
	assert.equal(stats.wastedFraction, 0);
	assert.equal(stats.discardRate, 0);
});

test("budget: a failed background call is counted as failed, not as a discarded summary", async () => {
	const cfg = config();
	const controller = new PrepareAhead({ config: () => cfg, now: () => Date.now() });
	controller.maybePrepare(
		makeJob(cfg, 1, {
			produce: async () => {
				throw new Error("provider refused");
			},
		}),
	);
	for (let i = 0; i < 200 && controller.stats().inFlight; i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	const stats = controller.stats();
	assert.equal(stats.failed, 1);
	assert.equal(stats.discarded, 0);
	assert.equal(stats.prepared, 0);
	assert.equal(stats.budgetExhausted, false);
});

test("AUX FEASIBILITY telemetry: a window fallback is counted and coverage stays complete", () => {
	const cfg = config();
	const controller = new PrepareAhead({ config: () => cfg, now: () => Date.now() });
	controller.recordWindowFallback("request exceeds aux window");
	const stats = controller.stats();
	assert.equal(stats.windowFallbacks, 1);
	assert.equal(stats.coverage, 1, "no middle record is sampled or dropped");
});

test("no candidate: a boundary with nothing prepared reports none, not a zero saving", () => {
	const cfg = config();
	const controller = new PrepareAhead({ config: () => cfg, now: () => Date.now() });
	const result = controller.take(takeInput());
	assert.equal(result.kind, "none");
	const stats = controller.stats();
	assert.equal(stats.prepared, 0);
	assert.equal(stats.wastedFraction, null);
	assert.equal(stats.discardRate, null);
});
