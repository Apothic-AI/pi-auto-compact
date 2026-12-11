/**
 * DETERMINISTIC — forced-invalid arms for the prepare-ahead validity checks.
 *
 * ACCEPTANCE: a forced-invalid candidate must NOT be spliced. Each arm below
 * changes exactly one field, asserts the specific reason fires, and then — the
 * mutation control — asserts that skipping THAT check alone makes the same
 * candidate valid. Without the skip arm a green test could be a fixture that
 * never reaches the check; with it, the rejection is attributable to the check.
 *
 * Also here: append-only growth stays VALID (the over-strict failure mode), and
 * the controller never splices a stale candidate.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_PREPARE_AHEAD_CONFIG,
	PrepareAhead,
	SUMMARY_PROMPT_VERSION,
} from "../curator/index.ts";
import { isCutPointEntry, validateCandidate } from "../curator/validity.ts";
import type { InvalidationReason } from "../curator/types.ts";
import {
	makeCandidate,
	makeEntries,
	makeEntry,
	makePreparation,
	makePrefix,
	messagesOf,
	produced,
	usage,
} from "./curator-fixtures.ts";

const entries = makeEntries();
const candidate = makeCandidate(entries);
const llmMessages = messagesOf(entries);

function input(overrides: Record<string, unknown> = {}) {
	return {
		candidate,
		generation: 1,
		modelKey: candidate.modelKey,
		promptVersion: candidate.promptVersion,
		authFingerprint: "auth-1",
		entries,
		llmMessages,
		nowMs: 2_000,
		maxAgeMs: 60_000,
		...overrides,
	} as Parameters<typeof validateCandidate>[0];
}

function assertRejected(reason: InvalidationReason, overrides: Record<string, unknown>): void {
	const result = validateCandidate(input(overrides));
	assert.equal(result.valid, false, `expected rejection for ${reason}`);
	assert.ok(result.reasons.includes(reason), `expected reason ${reason}, got ${result.reasons.join(",")}`);
	const without = validateCandidate(input(overrides), { skip: [reason] });
	assert.equal(
		without.valid,
		true,
		`skipping ${reason} must make the same candidate valid; otherwise the arm is not measuring that check (remaining: ${without.reasons.join(",")})`,
	);
}

test("baseline: an unchanged candidate is valid", () => {
	const result = validateCandidate(input());
	assert.equal(result.valid, true, result.details.join("; "));
});

test("age: an old prepared summary is rejected", () => {
	assertRejected("age", { nowMs: 2_000 + 120_000 });
});

test("session-generation: a replaced session is rejected", () => {
	assertRejected("session-generation", { generation: 2 });
});

test("model: a changed model or thinking level is rejected", () => {
	assertRejected("model", { modelKey: "p/other@high|p/m@high" });
});

test("prompt-version: a changed instruction version is rejected", () => {
	assertRejected("prompt-version", { promptVersion: "pi-auto-compact/cache-identical/v0" });
});

test("auth: a rotated pin, and an unreadable fingerprint in either direction, are rejected", () => {
	assertRejected("auth", { authFingerprint: "auth-2" });
	assertRejected("auth", { authFingerprint: null });
	assertRejected("auth", { candidate: { ...candidate, authFingerprint: null } });
});

test("prefix: a context edit inside the summarised prefix is rejected", () => {
	const edited = [{ ...(llmMessages[0] as object), content: "a rewritten system prompt" }, ...llmMessages.slice(1)];
	assertRejected("prefix", { llmMessages: edited });
});

test("prefix: a shortened request is rejected", () => {
	assertRejected("prefix", { llmMessages: llmMessages.slice(0, -1) });
});

test("uid-coverage: a removed region entry is rejected", () => {
	assertRejected("uid-coverage", { entries: entries.filter((entry) => entry.sourceEntry.id !== "e2") });
});

test("uid-coverage: a changed region entry is rejected even when the prefix input did not move", () => {
	const changed = entries.map((entry) =>
		entry.sourceEntry.id === "e2" ? makeEntry("e2", "assistant", "a different assistant message") : entry,
	);
	assertRejected("uid-coverage", { entries: changed });
});

test("cut-point: a missing kept entry is rejected", () => {
	assertRejected("cut-point", { entries: entries.filter((entry) => entry.sourceEntry.id !== "e3") });
});

test("cut-point: a cut that would land on a tool result is rejected", () => {
	const badCut = entries.map((entry) =>
		entry.sourceEntry.id === "e3" ? makeEntry("e3", "toolResult", "a tool result at the cut") : entry,
	);
	assertRejected("cut-point", { entries: badCut });
});

test("over-strict control: append-only growth stays valid", () => {
	const grown = [...entries, makeEntry("e6", "user", "a later turn"), makeEntry("e7", "assistant", "a later reply")];
	const result = validateCandidate(
		input({ entries: grown, llmMessages: [...llmMessages, ...messagesOf(grown.slice(-2))] }),
	);
	assert.equal(result.valid, true, result.details.join("; "));
});

test("cut points: assistant and turn-start roles are legal, tool results are not", () => {
	assert.equal(isCutPointEntry(makeEntry("a", "assistant", "x")), true);
	assert.equal(isCutPointEntry(makeEntry("u", "user", "x")), true);
	assert.equal(isCutPointEntry(makeEntry("t", "toolResult", "x")), false);
});

async function waitForCandidate(controller: PrepareAhead): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (!controller.stats().inFlight && controller.stats().active) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`candidate did not arrive; stats=${JSON.stringify(controller.stats())}`);
}

function makeJobConfig() {
	return { ...DEFAULT_PREPARE_AHEAD_CONFIG, enabled: true, marginPercent: 4 };
}

async function preparedController(): Promise<PrepareAhead> {
	const config = makeJobConfig();
	const controller = new PrepareAhead({ config: () => config, now: () => Date.now() });
	const preparation = makePreparation(entries, "e3");
	const result = controller.maybePrepare({
		percent: 75,
		threshold: 78,
		willContinue: true,
		completed: true,
		alreadyCompacting: false,
		turnIndex: 1,
		generation: 1,
		modelKey: candidate.modelKey,
		promptVersion: SUMMARY_PROMPT_VERSION,
		authFingerprint: "auth-1",
		nowMs: 1,
		prefix: makePrefix(entries),
		entries,
		preparation,
		estimatedRequestTokens: 100,
		produce: produced(usage(0.001)),
	});
	assert.equal(result.started, true);
	await waitForCandidate(controller);
	return controller;
}

test("controller: a valid candidate is spliced; a forced-invalid one is discarded, never spliced", async () => {
	const controller = await preparedController();
	const takeInput = {
		generation: 1,
		modelKey: candidate.modelKey,
		promptVersion: SUMMARY_PROMPT_VERSION,
		authFingerprint: "auth-1",
		entries,
		llmMessages,
		nowMs: Date.now(),
	};
	const spliced = controller.take(takeInput);
	assert.equal(spliced.kind, "spliced");
	assert.equal(controller.stats().spliced, 1);

	const second = await preparedController();
	const stale = second.take({ ...takeInput, modelKey: "p/other@high|p/m@high" });
	assert.equal(stale.kind, "discarded", "a forced-invalid candidate must not be spliced");
	assert.equal(second.stats().spliced, 0);
	assert.equal(second.stats().discarded, 1);
	assert.ok((second.stats().discardedByReason.model ?? 0) === 1);
	assert.equal(second.stats().discardedCostUsd, 0.001);
});
