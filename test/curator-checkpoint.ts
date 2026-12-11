/**
 * DETERMINISTIC — the checkpoint composer.
 *
 * The producer changed (cache-identical prefix instead of a serialised
 * transcript), so the bookkeeping that Pi's compact() also does must not quietly
 * change with it: file-operation formatting, split-turn composition, and usage
 * combination are pinned. File-operation helpers are compared against Pi's REAL
 * functions by deep import, not against a remembered copy.
 */
import assert from "node:assert/strict";
import type { AssistantMessage, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai/compat";
import { test } from "node:test";
import {
	buildCheckpoint,
	computeFileLists,
	formatFileOperations,
	type CheckpointPreparation,
} from "../curator/checkpoint.ts";
import { snapshotPrefix } from "../curator/request.ts";
import type { SummariserDeps } from "../curator/summarise.ts";
import { makePrefix } from "./curator-fixtures.ts";

const MODEL = { provider: "p", id: "m", reasoning: false, contextWindow: 100_000, maxTokens: 8192 } as unknown as Model<any>;

const PI_UTILS_MODULE = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/utils.js",
	import.meta.url,
).href;

function response(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "p",
		model: "m",
		usage: {
			input: 100,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 110,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001, billed: true },
		},
		stopReason: "stop",
		timestamp: 1,
	} as AssistantMessage;
}

function deps(texts: string[], captured: { messages: Message[]; options?: SimpleStreamOptions }[] = []): SummariserDeps {
	let index = 0;
	return {
		streamSimple: (_model, context, options) => {
			captured.push({ messages: context.messages, options });
			const text = texts[Math.min(index, texts.length - 1)]!;
			index += 1;
			return { result: async () => response(text) };
		},
	};
}

const MESSAGES = [
	{ role: "user", content: [{ type: "text", text: "do it" }], timestamp: 1 },
	{ role: "assistant", content: [{ type: "text", text: "on it" }], timestamp: 2 },
] as unknown as Message[];

function preparation(overrides: Partial<CheckpointPreparation> = {}): CheckpointPreparation {
	return {
		firstKeptEntryId: "e3",
		messagesToSummarize: MESSAGES,
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 5000,
		fileOps: {
			read: new Set(["/home/bitnom/Code/a.ts", "/home/bitnom/Code/b.ts"]),
			written: new Set(["/home/bitnom/Code/c.ts"]),
			edited: new Set(["/home/bitnom/Code/a.ts"]),
		},
		...overrides,
	};
}

test("file operations: identical to Pi's own computeFileLists/formatFileOperations", async () => {
	const piUtils = (await import(PI_UTILS_MODULE)) as {
		computeFileLists: (ops: unknown) => { readFiles: string[]; modifiedFiles: string[] };
		formatFileOperations: (read: string[], modified: string[]) => string;
	};
	const ops = {
		read: new Set(["/home/bitnom/Code/a.ts", "/home/bitnom/Code/b.ts"]),
		written: new Set(["/home/bitnom/Code/c.ts"]),
		edited: new Set(["/home/bitnom/Code/a.ts"]),
	};
	const ours = computeFileLists(ops);
	const theirs = piUtils.computeFileLists(ops);
	assert.deepEqual(ours, theirs);
	assert.equal(formatFileOperations(ours.readFiles, ours.modifiedFiles), piUtils.formatFileOperations(theirs.readFiles, theirs.modifiedFiles));
	assert.equal(formatFileOperations([], []), "");
});

test("checkpoint: one cache-identical call, file lists appended, usage carried", async () => {
	const captured: { messages: Message[]; options?: SimpleStreamOptions }[] = [];
	const result = await buildCheckpoint(deps(["the model summary"], captured), {
		prefix: snapshotPrefix(MESSAGES),
		preparation: preparation(),
		model: MODEL,
		maxSummaryTokens: 4096,
		toolChoiceNone: true,
	});
	assert.equal(result.calls.length, 1);
	assert.equal(result.firstKeptEntryId, "e3");
	assert.equal(result.tokensBefore, 5000);
	assert.match(result.summary, /^the model summary/);
	assert.match(result.summary, /<modified-files>\n\/home\/bitnom\/Code\/a\.ts\n\/home\/bitnom\/Code\/c\.ts\n<\/modified-files>/);
	assert.match(result.summary, /<read-files>\n\/home\/bitnom\/Code\/b\.ts\n<\/read-files>/);
	assert.deepEqual(result.details, {
		readFiles: ["/home/bitnom/Code/b.ts"],
		modifiedFiles: ["/home/bitnom/Code/a.ts", "/home/bitnom/Code/c.ts"],
	});
	assert.equal(result.usageTotals.costUsd, 0.001);
	assert.equal(result.usageTotals.costSource, "billed");
	assert.equal(captured[0]!.messages.length, MESSAGES.length + 1);
});

test("checkpoint: a split turn makes two calls on the SAME prefix and combines usage", async () => {
	const captured: { messages: Message[]; options?: SimpleStreamOptions }[] = [];
	const result = await buildCheckpoint(deps(["history summary", "turn prefix summary"], captured), {
		prefix: snapshotPrefix(MESSAGES),
		preparation: preparation({
			isSplitTurn: true,
			messagesToSummarize: [MESSAGES[0]!],
			turnPrefixMessages: [MESSAGES[1]!],
		}),
		model: MODEL,
		maxSummaryTokens: 4096,
		toolChoiceNone: true,
	});
	assert.equal(result.calls.length, 2);
	assert.match(result.summary, /history summary/);
	assert.match(result.summary, /Turn Context \(split turn\)/);
	assert.match(result.summary, /turn prefix summary/);
	const firstCallPrefix = captured[0]!.messages.slice(0, MESSAGES.length);
	const secondCallPrefix = captured[1]!.messages.slice(0, MESSAGES.length);
	assert.equal(JSON.stringify(firstCallPrefix), JSON.stringify(secondCallPrefix));
	assert.notEqual(
		JSON.stringify(captured[0]!.messages[captured[0]!.messages.length - 1]),
		JSON.stringify(captured[1]!.messages[captured[1]!.messages.length - 1]),
	);
	assert.equal(result.usageTotals.input, 200);
	assert.equal(result.usageTotals.output, 20);
	assert.equal(result.usageTotals.costUsd, 0.002);
});

test("checkpoint: a tool-call response aborts the checkpoint (never spliced)", async () => {
	const toolCall: AssistantMessage = {
		...response("x"),
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
	};
	const failingDeps: SummariserDeps = { streamSimple: () => ({ result: async () => toolCall }) };
	await assert.rejects(
		buildCheckpoint(failingDeps, {
			prefix: snapshotPrefix(MESSAGES),
			preparation: preparation(),
			model: MODEL,
			maxSummaryTokens: 4096,
			toolChoiceNone: true,
		}),
		/denied at execution/,
	);
});

test("checkpoint: nothing to summarise is an error, not an empty checkpoint", async () => {
	await assert.rejects(
		buildCheckpoint(deps(["unused"]), {
			prefix: snapshotPrefix(MESSAGES),
			preparation: preparation({ messagesToSummarize: [], isSplitTurn: false }),
			model: MODEL,
			maxSummaryTokens: 4096,
			toolChoiceNone: true,
		}),
		/nothing to summarise/,
	);
});
