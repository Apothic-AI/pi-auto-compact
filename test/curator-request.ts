/**
 * DETERMINISTIC — the request shape (item 13) and the response guards.
 *
 * The central arms:
 *  - the summary request is the live request, message-for-message, plus exactly
 *    one appended instruction (the structural fact the provider cache hashes);
 *  - the snapshot is a COPY, so later appends cannot change what a candidate was
 *    produced from;
 *  - `cacheRetention` is never forced to "none" (Pi's own compactor does that and
 *    it is one of the two shapes item 13 rules out);
 *  - reasoning is carried at the lane's exact level (the measurement found
 *    reasoning_effort changes cache buckets);
 *  - a tool call, a length stop, an error and empty text each REFUSE to become a
 *    checkpoint. Tools stay present in the prefix; execution is denied.
 */
import assert from "node:assert/strict";
import type { AssistantMessage, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai/compat";
import { test } from "node:test";
import {
	buildSummaryMessages,
	capThresholdForWindow,
	digestJson,
	estimateRequestTokens,
	historyInstruction,
	snapshotPrefix,
	SUMMARY_PROMPT_VERSION,
	turnPrefixInstruction,
} from "../curator/request.ts";
import {
	summariseCacheIdentical,
	summaryFailure,
	summaryUsageOf,
	type SummariserDeps,
} from "../curator/summarise.ts";

const MODEL = {
	provider: "p",
	id: "m",
	reasoning: true,
	contextWindow: 100_000,
	maxTokens: 8192,
} as unknown as Model<any>;

const MESSAGES = [
	{
		role: "system",
		content: "You are the lane.",
		toolsAdded: [{ name: "read", description: "read a file", parameters: { type: "object" } }],
		timestamp: 0,
	},
	{ role: "user", content: [{ type: "text", text: "do the work" }], timestamp: 1 },
	{ role: "assistant", content: [{ type: "text", text: "on it" }], timestamp: 2 },
] as unknown as Message[];

function compliant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "a structured checkpoint" }],
		api: "openai-completions",
		provider: "p",
		model: "m",
		usage: {
			input: 100,
			output: 10,
			cacheRead: 900,
			cacheWrite: 0,
			totalTokens: 1010,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0001, billed: true },
		},
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	} as AssistantMessage;
}

function depsReturning(
	response: AssistantMessage,
	capture?: (context: { messages: Message[] }, options: SimpleStreamOptions | undefined) => void,
): SummariserDeps {
	return {
		streamSimple: (_model, context, options) => {
			capture?.(context, options);
			return { result: async () => response };
		},
	};
}

test("prefix: the summary request is the unchanged live request plus one instruction", () => {
	const prefix = snapshotPrefix(MESSAGES);
	const instruction = historyInstruction({ update: false });
	const request = buildSummaryMessages(prefix, instruction, 123);

	assert.equal(request.length, MESSAGES.length + 1);
	assert.equal(
		JSON.stringify(request.slice(0, MESSAGES.length)),
		JSON.stringify(MESSAGES),
		"every byte of the live request must lead the summary request unchanged",
	);
	const tail = request[request.length - 1] as { role: string; content: { type: string; text: string }[] };
	assert.equal(tail.role, "user");
	assert.equal(tail.content[0]!.text, instruction);
	assert.equal(digestJson(request.slice(0, MESSAGES.length)), prefix.digest);
	assert.ok(prefix.digest.length === 64);
	assert.ok(request.length > 0);
});

test("prefix: the snapshot is a COPY, so later appends cannot move it", () => {
	const live = [...MESSAGES];
	const prefix = snapshotPrefix(live);
	live.push({ role: "user", content: [{ type: "text", text: "a later turn" }], timestamp: 3 } as unknown as Message);
	assert.equal(prefix.messageCount, MESSAGES.length);
	assert.equal(prefix.messages.length, MESSAGES.length);
	assert.equal(prefix.digest, digestJson(MESSAGES));
});

test("prefix: changing any earlier message changes the digest", () => {
	const prefix = snapshotPrefix(MESSAGES);
	const changed = [{ ...(MESSAGES[0] as object), content: "a different system prompt" }, ...MESSAGES.slice(1)];
	assert.notEqual(digestJson(changed), prefix.digest);
	assert.notEqual(digestJson([...(MESSAGES.slice(0, 2) as object[]), { role: "assistant", content: "x", timestamp: 9 }]), prefix.digest);
});

test("request: tools stay present; only the appended tail differs between the two instructions", () => {
	const prefix = snapshotPrefix(MESSAGES);
	const history = buildSummaryMessages(prefix, historyInstruction({ update: false }), 1);
	const turn = buildSummaryMessages(prefix, turnPrefixInstruction(), 2);
	assert.equal(JSON.stringify(history.slice(0, -1)), JSON.stringify(turn.slice(0, -1)));
	assert.notEqual(
		JSON.stringify(history[history.length - 1]),
		JSON.stringify(turn[turn.length - 1]),
	);
	const system = history[0] as { toolsAdded?: unknown[] };
	assert.ok(Array.isArray(system.toolsAdded) && system.toolsAdded.length === 1, "tool declarations remain in the prefix");
	assert.match(historyInstruction({ update: false }), /Do NOT call any tools/);
	assert.equal(SUMMARY_PROMPT_VERSION, "pi-auto-compact/cache-identical/v1");
});

test("summarise: options carry the lane level, deny tools, and never force cacheRetention none", async () => {
	let captured: { messages: Message[] } | undefined;
	let capturedOptions: SimpleStreamOptions | undefined;
	const outcome = await summariseCacheIdentical(
		depsReturning(compliant(), (context, options) => {
			captured = context;
			capturedOptions = options;
		}),
		{
			prefix: snapshotPrefix(MESSAGES),
			instruction: historyInstruction({ update: false }),
			model: MODEL,
			thinkingLevel: "high",
			maxSummaryTokens: 4096,
			toolChoiceNone: true,
		},
	);
	assert.equal(outcome.text, "a structured checkpoint");
	assert.equal(outcome.cachedTokens, 900);
	assert.equal(outcome.promptTokens, 1000);
	assert.equal(outcome.cacheHitRate, 0.9);
	assert.equal(outcome.usage.costUsd, 0.0001);
	assert.equal(outcome.usage.costSource, "billed");
	assert.equal(outcome.modelKey, "p/m@high");
	assert.equal(outcome.promptVersion, SUMMARY_PROMPT_VERSION);
	assert.equal(captured?.messages.length, MESSAGES.length + 1);
	assert.equal(capturedOptions?.reasoning, "high");
	assert.equal(capturedOptions?.toolChoice, "none");
	assert.equal(capturedOptions?.maxTokens, 4096);
	assert.equal(
		(capturedOptions as { cacheRetention?: unknown } | undefined)?.cacheRetention,
		undefined,
		"the summary call must not request cacheRetention none",
	);
});

test("summarise: thinking level off is not sent; denial can be textual only", async () => {
	let capturedOptions: SimpleStreamOptions | undefined;
	await summariseCacheIdentical(
		depsReturning(compliant(), (_context, options) => {
			capturedOptions = options;
		}),
		{
			prefix: snapshotPrefix(MESSAGES),
			instruction: historyInstruction({ update: false }),
			model: MODEL,
			thinkingLevel: "off",
			maxSummaryTokens: 1024,
			toolChoiceNone: false,
		},
	);
	assert.equal(capturedOptions?.reasoning, undefined);
	assert.equal(capturedOptions?.toolChoice, undefined);
});

test("guard: a tool call refuses to become a checkpoint", async () => {
	const response = compliant({
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
	});
	assert.match(summaryFailure(response) ?? "", /tool call/);
	await assert.rejects(
		summariseCacheIdentical(depsReturning(response), {
			prefix: snapshotPrefix(MESSAGES),
			instruction: historyInstruction({ update: false }),
			model: MODEL,
			maxSummaryTokens: 4096,
			toolChoiceNone: true,
		}),
		/denied at execution/,
	);
});

test("guard: a length stop and an error stop both refuse", async () => {
	await assert.rejects(
		summariseCacheIdentical(depsReturning(compliant({ stopReason: "length" })), {
			prefix: snapshotPrefix(MESSAGES),
			instruction: historyInstruction({ update: false }),
			model: MODEL,
			maxSummaryTokens: 4096,
			toolChoiceNone: true,
		}),
		/truncated/,
	);
	await assert.rejects(
		summariseCacheIdentical(
			depsReturning(compliant({ stopReason: "error", errorMessage: "upstream refused" })),
			{
				prefix: snapshotPrefix(MESSAGES),
				instruction: historyInstruction({ update: false }),
				model: MODEL,
				maxSummaryTokens: 4096,
				toolChoiceNone: true,
			},
		),
		/upstream refused/,
	);
	assert.match(summaryFailure(compliant({ stopReason: "error", errorMessage: "x" })) ?? "", /x/);
});

test("guard: empty text refuses", async () => {
	await assert.rejects(
		summariseCacheIdentical(depsReturning(compliant({ content: [] })), {
			prefix: snapshotPrefix(MESSAGES),
			instruction: historyInstruction({ update: false }),
			model: MODEL,
			maxSummaryTokens: 4096,
			toolChoiceNone: true,
		}),
		/no text/,
	);
});

test("usage: normalization never invents a billed cost", () => {
	const unknown = summaryUsageOf(undefined);
	assert.equal(unknown.costUsd, 0);
	assert.equal(unknown.costSource, "none");
	const catalog = summaryUsageOf({
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
	} as never);
	assert.equal(catalog.costUsd, 0.5);
	assert.equal(catalog.costSource, "catalog");
});

test("estimate: the request estimate grows with the prefix", () => {
	assert.ok(estimateRequestTokens(MESSAGES) >= estimateRequestTokens(MESSAGES.slice(0, 2)));
	assert.ok(estimateRequestTokens(MESSAGES) > 0);
});

test("AUX FEASIBILITY: a smaller summariser window lowers the trigger, an unusable one is named", () => {
	const fits = capThresholdForWindow({
		configured: 78,
		laneWindow: 1_000_000,
		summariserWindow: 1_000_000,
		headroomTokens: 2048,
		minThreshold: 30,
	});
	assert.equal(fits.threshold, 78);
	assert.equal(fits.capped, false);
	assert.equal(fits.auxUsable, true);

	const capped = capThresholdForWindow({
		configured: 78,
		laneWindow: 1_000_000,
		summariserWindow: 400_000,
		headroomTokens: 2048,
		minThreshold: 30,
	});
	assert.equal(capped.threshold, 39);
	assert.equal(capped.capped, true);
	assert.equal(capped.auxUsable, true);

	const unusable = capThresholdForWindow({
		configured: 78,
		laneWindow: 1_000_000,
		summariserWindow: 100_000,
		headroomTokens: 2048,
		minThreshold: 30,
	});
	assert.equal(unusable.capped, false);
	assert.equal(unusable.auxUsable, false);
	assert.match(unusable.reason ?? "", /fits only 9%/);
});
