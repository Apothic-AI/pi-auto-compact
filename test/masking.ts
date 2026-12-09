/**
 * Deterministic arms for batched tool-result masking.
 *
 * Every assertion here is about a property the phase brief names as acceptance:
 * idempotence, request validity (tool-call/result pairing), spill bytes, the
 * protections, the minimum-yield gate, and the arm that catches per-turn firing.
 * No provider calls, no session files: the projection is built by hand so each arm
 * can name its own population.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	applyPlanToMessages,
	callArgumentsDigest,
	capAtIngestion,
	canonicalBytes,
	DEFAULT_MASKING_CONFIG,
	detectPerTurnFiring,
	evaluateMaskGate,
	type MaskApplication,
	maskDrafts,
	maskDraftsAfter,
	type MaskingConfig,
	type MaskPlan,
	planMasking,
	STUB_MARKER,
	validatePairing,
	writeCapSpill,
	writeSpillFiles,
} from "../extensions/masking.ts";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";

const root = mkdtempSync(join(tmpdir(), "pi-auto-compact-masking-"));
after(() => rmSync(root, { recursive: true, force: true }));

let spillCounter = 0;
function spillDir(): string {
	spillCounter += 1;
	return join(root, `spill-${spillCounter}`);
}

// ---------------------------------------------------------------------------
// projection fixtures
// ---------------------------------------------------------------------------

type AnyMessage = AgentMessage & { role: string };

function toolResultMessage(
	toolCallId: string,
	toolName: string,
	content: { type: "text"; text: string }[] | { type: "image"; data: string; mimeType: string }[],
	extra: { isError?: boolean } = {},
): AnyMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content,
		isError: extra.isError ?? false,
		timestamp: Date.now(),
	} as unknown as AnyMessage;
}

function assistantWithCalls(calls: { id: string; name: string; arguments: Record<string, unknown> }[]): AnyMessage {
	return {
		role: "assistant",
		content: calls.map((call) => ({
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: call.arguments,
		})),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 },
		stopReason: "toolUse",
		timestamp: Date.now(),
	} as unknown as AnyMessage;
}

function assistantText(text: string): AnyMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 },
		stopReason: "stop",
		timestamp: Date.now(),
	} as unknown as AnyMessage;
}

function userMessage(text: string): AnyMessage {
	return { role: "user", content: text, timestamp: Date.now() } as unknown as AnyMessage;
}

let entryCounter = 0;
function entry(message: AnyMessage): ProjectedSessionEntry {
	entryCounter += 1;
	const id = `entry-${entryCounter}`;
	return {
		sourceEntry: { type: "message", id, parentId: null, timestamp: new Date().toISOString(), message } as never,
		messages: [message],
	};
}

/** Build a projection with a small estimator so token counts are explicit, not inferred. */
function projection(pairs: { message: AnyMessage; tokens?: number }[]): ProjectedSessionEntry[] {
	return pairs.map(({ message }) => entry(message));
}

/** Deterministic estimator: 1 token per 4 chars, floor 1. Makes every arm's arithmetic visible. */
const estimate = (message: AnyMessage): number => {
	const blocks = (message as { content?: unknown }).content;
	if (typeof blocks === "string") return Math.max(1, Math.ceil(blocks.length / 4));
	if (!Array.isArray(blocks)) return 1;
	let chars = 0;
	for (const block of blocks) {
		const record = block as { type?: string; text?: string; arguments?: unknown; data?: string };
		if (record.type === "text") chars += record.text?.length ?? 0;
		else if (record.type === "toolCall") chars += JSON.stringify(record.arguments ?? {}).length;
		else if (record.type === "image") chars += record.data?.length ?? 0;
	}
	return Math.max(1, Math.ceil(chars / 4));
};

const NO_PROTECT: Partial<MaskingConfig> = {
	protectRecentTokens: 0,
	minMaskTokens: 0,
	keepNewestImages: 0,
	clearAtLeastTokens: 0,
	runwayTokens: 0,
};

function plan(
	entries: ProjectedSessionEntry[],
	config: Partial<MaskingConfig> = {},
	opts: { spillDir?: string; isEditableTarget?: (id: string) => boolean } = {},
): MaskPlan {
	return planMasking(entries, {
		spillDir: opts.spillDir ?? spillDir(),
		config: { ...NO_PROTECT, ...config },
		estimate,
		isEditableTarget: opts.isEditableTarget,
	});
}

function bigBash(text: string): { type: "text"; text: string }[] {
	return [{ type: "text", text }];
}

/** A line of bash-ish stdout long enough to be worth masking. */
function stdout(lines: number): string {
	return Array.from({ length: lines }, (_, i) => `line ${i}: ${"x".repeat(60)}`).join("\n");
}

// ---------------------------------------------------------------------------
// (1) idempotence
// ---------------------------------------------------------------------------

test("masking is idempotent: a second pass over masked entries plans nothing", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "ls -la" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(400))) },
	]);
	const first = plan(entries);
	assert.ok(first.edits.length > 0, "precondition: the first pass masks the big result");

	// Emulate what the session looks like after the drafts commit: the entry keeps its
	// role and toolCallId, only its content is replaced.
	const maskedEntries = entries.map((entry) => {
		const edit = first.edits.find((candidate) => candidate.targetId === entry.sourceEntry.id);
		if (!edit) return entry;
		return {
			...entry,
			messages: entry.messages.map((message) => ({ ...message, content: edit.content })),
		} as ProjectedSessionEntry;
	});

	const second = plan(maskedEntries);
	assert.equal(second.edits.length, 0, "a masked entry must never be masked again");
	assert.equal(second.reclaimedTokens, 0);
	assert.equal(second.alreadyMasked, 1, "the second pass recognises its own stub");
});

test("masking twice by rewriting twice equals masking once (fixed point of the projection)", () => {
	const build = () =>
		projection([
			{ message: userMessage("start") },
			{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "make test" } }]) },
			{ message: toolResultMessage("c1", "bash", bigBash(stdout(300))) },
		]);
	const entries = build();
	const first = plan(entries);
	const once = entries.map((entry) => {
		const edit = first.edits.find((candidate) => candidate.targetId === entry.sourceEntry.id);
		if (!edit) return entry;
		return { ...entry, messages: entry.messages.map((m) => ({ ...m, content: edit.content })) } as ProjectedSessionEntry;
	});
	const twice = once.map((entry) => {
		const edit = plan(once).edits.find((candidate) => candidate.targetId === entry.sourceEntry.id);
		if (!edit) return entry;
		return { ...entry, messages: entry.messages.map((m) => ({ ...m, content: edit.content })) } as ProjectedSessionEntry;
	});
	const contentOf = (list: ProjectedSessionEntry[]) =>
		list.map((candidate) => (candidate.messages[0] as { content?: unknown } | undefined)?.content);
	assert.deepEqual(
		contentOf(twice),
		contentOf(once),
		"content after two mask passes equals content after one",
	);
});

test("the stub is byte-identical across passes, not merely present", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "read", arguments: { path: "/tmp/a.ts" } }]) },
		{ message: toolResultMessage("c1", "read", bigBash(stdout(200))) },
	]);
	const dir = spillDir();
	const first = plan(entries, {}, { spillDir: dir });
	const second = plan(entries, {}, { spillDir: dir });
	assert.equal(first.edits[0]!.stub, second.edits[0]!.stub, "same input and same spill dir, same stub");
	// The stub names its recovery location, so a different spill dir is a different stub
	// BY DESIGN - that is the address being correct, not an instability.
	const elsewhere = plan(entries, {}, { spillDir: spillDir() });
	assert.equal(first.edits[0]!.sha256, elsewhere.edits[0]!.sha256, "the CONTENT identity is stable");
	assert.match(first.edits[0]!.stub, new RegExp(`^${STUB_MARKER.replace(/[[\]]/g, "\\$&")}`));
});

// ---------------------------------------------------------------------------
// (2) request validity: pairing invariants
// ---------------------------------------------------------------------------

test("a masked projection is a VALID request: every call keeps its result", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "ls" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(500))) },
		{ message: assistantWithCalls([{ id: "c2", name: "read", arguments: { path: "/tmp/x" } }]) },
		{ message: toolResultMessage("c2", "read", bigBash(stdout(500))) },
	]);
	const before = entries.flatMap((entry) => entry.messages);
	assert.ok(validatePairing(before).ok, "precondition: the fixture is a valid request to begin with");

	const masked = entries.map((entry) => {
		const edit = plan(entries).edits.find((candidate) => candidate.targetId === entry.sourceEntry.id);
		if (!edit) return entry;
		return { ...entry, messages: entry.messages.map((m) => ({ ...m, content: edit.content })) } as ProjectedSessionEntry;
	});
	const after = masked.flatMap((entry) => entry.messages);
	const report = validatePairing(after);
	assert.ok(report.ok, `masked request must stay valid, got: ${report.problems.join("; ")}`);
	assert.equal(report.calls, 2);
	assert.equal(report.results, 2, "no tool result was dropped");

	// The structural half: a context_edit replaces content and never omits the entry.
	for (const draft of maskDrafts(plan(entries))) {
		assert.equal(draft.type, "context_edit");
		assert.ok(draft.replacement.content.length > 0, "replacement is never null/empty");
	}
});

test("NEGATIVE CONTROL: the pairing validator rejects each shape it claims to catch", () => {
	// Without these, a green pairing arm proves nothing: the validator could be
	// returning ok for everything.
	const call = assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "ls" } }]);
	const result = toolResultMessage("c1", "bash", bigBash("out"));

	const missingResult = validatePairing([userMessage("go"), call]);
	assert.equal(missingResult.ok, false, "a call with no result is malformed");
	assert.match(missingResult.problems.join(" "), /call c1 has no result/);

	const orphanResult = validatePairing([userMessage("go"), result]);
	assert.equal(orphanResult.ok, false, "a result with no preceding call is malformed");
	assert.match(orphanResult.problems.join(" "), /has no preceding call/);

	const duplicate = validatePairing([userMessage("go"), call, result, result]);
	assert.equal(duplicate.ok, false, "the same result twice is malformed");
	assert.match(duplicate.problems.join(" "), /duplicate toolResult/);

	assert.ok(validatePairing([userMessage("go"), call, result]).ok, "positive control is valid");
});

test("tool-call ARGUMENTS are never rewritten by a mask batch", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{
			message: assistantWithCalls([
				{ id: "c1", name: "bash", arguments: { command: "git status --short", timeout: 30 } },
			]),
		},
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(300))) },
	]);
	const before = callArgumentsDigest(entries.flatMap((e) => e.messages));
	const masked = applyPlanToMessages(entries.flatMap((e) => e.messages), plan(entries));
	const after = callArgumentsDigest(masked);
	assert.equal(after, before, "the arguments digest is unchanged");
});

// ---------------------------------------------------------------------------
// (3) spill: byte-exact, verifiable, named by the stub
// ---------------------------------------------------------------------------

test("the spill file's content hash equals the original's, and the stub names it", () => {
	const original = stdout(250);
	const dir = spillDir();
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "make check" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(original)) },
	]);
	const planned = plan(entries, {}, { spillDir: dir });
	assert.equal(planned.edits.length, 1);
	const edit = planned.edits[0]!;

	writeSpillFiles(planned, entries, dir);
	assert.ok(existsSync(edit.spillPath!), "the stub's recovery location exists");
	const written = readFileSync(edit.spillPath!);
	assert.equal(
		createHash("sha256").update(written).digest("hex"),
		createHash("sha256").update(Buffer.from(original, "utf8")).digest("hex"),
		"spill bytes hash to the original's hash",
	);
	assert.equal(written.toString("utf8"), original, "byte-exact, not normalised");
	assert.ok(edit.stub.includes(edit.spillPath!), "the stub names where to recover it");
	assert.ok(edit.stub.includes(edit.sha256.slice(0, 12)), "the stub repeats the digest so a reader can re-check");

	// The digest in the stub is the digest of what was written: the claim is checkable
	// by a reader who does not run this code.
	const claim = /sha256 ([0-9a-f]{12})\]/.exec(edit.stub);
	assert.ok(claim, "the stub carries a digest");
	assert.match(edit.sha256, new RegExp(`^${claim![1]}`));
});

test("a spill is never written when the bytes no longer match the stub's digest", () => {
	const dir = spillDir();
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "ls" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(200))) },
	]);
	const planned = plan(entries, {}, { spillDir: dir });
	const tampered = entries.map((entry) =>
		entry.sourceEntry.id === planned.edits[0]!.targetId
			? ({
					...entry,
					messages: entry.messages.map((message) => ({ ...message, content: bigBash("different bytes") })),
				} as ProjectedSessionEntry)
			: entry,
	);
	writeSpillFiles(planned, tampered, dir);
	assert.equal(existsSync(planned.edits[0]!.spillPath!), false, "no file is written for bytes the stub does not name");
});

test("an image result spills as JSON so the base64 payload survives", () => {
	const dir = spillDir();
	const imageData = Buffer.from("pretend-png-bytes").toString("base64");
	const content = [{ type: "image" as const, data: imageData, mimeType: "image/png" }];
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "read", arguments: { path: "/tmp/x.png" } }]) },
		{ message: toolResultMessage("c1", "read", content) },
	]);
	const planned = plan(entries, { keepNewestImages: 0 }, { spillDir: dir });
	assert.equal(planned.edits.length, 1, "the only image is retired when the keep window is 0");
	writeSpillFiles(planned, entries, dir);
	const written = JSON.parse(readFileSync(planned.edits[0]!.spillPath!, "utf8")) as {
		data: string;
		mimeType: string;
	}[];
	assert.equal(written[0]!.data, imageData, "base64 round-trips exactly");
	assert.equal(written[0]!.mimeType, "image/png");
});

// ---------------------------------------------------------------------------
// (4) typed stubs
// ---------------------------------------------------------------------------

test("a bash stub is typed: command, exit code and line count", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "pytest -q" } }]) },
		{
			message: toolResultMessage("c1", "bash", [
				{ type: "text", text: `${stdout(42)}\nCommand exited with code 2` },
			]),
		},
	]);
	const stub = plan(entries).edits[0]!.stub;
	assert.match(stub, /bash · id=c1/);
	assert.match(stub, /cmd pytest -q/);
	assert.match(stub, /exit=2/, "the exit code is carried, parsed from the result text");
	assert.match(stub, /43 lines/, "the line count is carried");
});

test("a read stub is typed: path and offset", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{
			message: assistantWithCalls([
				{ id: "c1", name: "read", arguments: { path: "/home/x/big.ts", offset: 400, limit: 200 } },
			]),
		},
		{ message: toolResultMessage("c1", "read", bigBash(stdout(200))) },
	]);
	const stub = plan(entries).edits[0]!.stub;
	assert.match(stub, /read · id=c1/);
	assert.match(stub, /\/home\/x\/big\.ts @400/, "path and offset, so a reader knows what window was dropped");
});

test("an unfamiliar tool still gets a typed stub rather than being skipped", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "grep", arguments: { pattern: "foo" } }]) },
		{ message: toolResultMessage("c1", "grep", bigBash(stdout(300))) },
	]);
	const planned = plan(entries);
	assert.equal(planned.edits.length, 1);
	assert.equal(planned.edits[0]!.kind, "generic");
	assert.match(planned.edits[0]!.stub, /grep · id=c1/);
});

// ---------------------------------------------------------------------------
// (5) dedup keeps the newest
// ---------------------------------------------------------------------------

test("byte-identical results collapse to the NEWEST, and the stub points at it", () => {
	const repeated = stdout(300);
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "du -sh ." } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(repeated)) },
		{ message: assistantText("rerunning") },
		{ message: assistantWithCalls([{ id: "c2", name: "bash", arguments: { command: "du -sh ." } }]) },
		{ message: toolResultMessage("c2", "bash", bigBash(repeated)) },
	]);
	const planned = plan(entries);
	const older = planned.edits.find((edit) => edit.toolCallId === "c1");
	const newer = planned.edits.find((edit) => edit.toolCallId === "c2");
	assert.ok(older, "the older duplicate is masked");
	assert.equal(older!.kind, "duplicate");
	assert.ok(older!.stub.includes("byte-identical"));
	const keptId = older!.keptEntryId;
	const keptIndex = entries.findIndex((entry) => entry.sourceEntry.id === keptId);
	assert.ok(
		keptIndex > entries.findIndex((entry) => entry.sourceEntry.id === older!.targetId),
		"the kept entry is the LATER one",
	);
	// The newest may also be masked (it is large), but its own spill is the same digest,
	// so recovery never depends on which copy survived.
	if (newer) assert.equal(newer.sha256, older!.sha256, "both copies share one content digest");
});

test("dedup is off when configured off", () => {
	const repeated = stdout(300);
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(repeated)) },
		{ message: assistantWithCalls([{ id: "c2", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c2", "bash", bigBash(repeated)) },
	]);
	const planned = plan(entries, { dedupIdentical: false });
	assert.equal(
		planned.edits.filter((edit) => edit.kind === "duplicate").length,
		0,
		"no duplicate rewrites when the rule is off",
	);
});

// ---------------------------------------------------------------------------
// (6) superseded file reads
// ---------------------------------------------------------------------------

test("an older read of a path a later, wider read covered is rewritten", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{
			message: assistantWithCalls([
				{ id: "c1", name: "read", arguments: { path: "/tmp/a.ts", offset: 1, limit: 200 } },
			]),
		},
		{ message: toolResultMessage("c1", "read", bigBash(stdout(200))) },
		{
			message: assistantWithCalls([
				{ id: "c2", name: "read", arguments: { path: "/tmp/a.ts", offset: 1, limit: 400 } },
			]),
		},
		{ message: toolResultMessage("c2", "read", bigBash(stdout(400))) },
	]);
	const planned = plan(entries);
	const older = planned.edits.find((edit) => edit.toolCallId === "c1");
	assert.ok(older, "the narrow, older read is rewritten");
	assert.equal(older!.kind, "superseded-read");
	assert.match(older!.stub, /superseded by a later read/);
	assert.ok(older!.stub.includes("/tmp/a.ts"), "the stub still names the path");
});

test("NEGATIVE CONTROL: a later NARROWER read does not supersede a wider one", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{
			message: assistantWithCalls([
				{ id: "c1", name: "read", arguments: { path: "/tmp/a.ts", offset: 1, limit: 900 } },
			]),
		},
		{ message: toolResultMessage("c1", "read", bigBash(stdout(900))) },
		{
			message: assistantWithCalls([
				{ id: "c2", name: "read", arguments: { path: "/tmp/a.ts", offset: 1, limit: 20 } },
			]),
		},
		{ message: toolResultMessage("c2", "read", bigBash(stdout(20))) },
	]);
	const planned = plan(entries, { minMaskTokens: 0 });
	const wide = planned.edits.find((edit) => edit.toolCallId === "c1");
	assert.equal(wide?.kind === "superseded-read", false, "a 20-line re-read does not make a 900-line read recoverable");
});

test("a later read at a DIFFERENT offset does not supersede: coverage is an interval", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{
			message: assistantWithCalls([
				{ id: "c1", name: "read", arguments: { path: "/tmp/a.ts", offset: 1, limit: 100 } },
			]),
		},
		{ message: toolResultMessage("c1", "read", bigBash(stdout(100))) },
		{
			message: assistantWithCalls([
				{ id: "c2", name: "read", arguments: { path: "/tmp/a.ts", offset: 500, limit: 100 } },
			]),
		},
		{ message: toolResultMessage("c2", "read", bigBash(stdout(100))) },
	]);
	const planned = plan(entries);
	const first = planned.edits.find((edit) => edit.toolCallId === "c1");
	assert.equal(first?.kind === "superseded-read", false, "lines 500-600 do not cover lines 1-100");
});

// ---------------------------------------------------------------------------
// (7) image retirement keeps the newest
// ---------------------------------------------------------------------------

test("images retire oldest-first and the newest N survive", () => {
	const images = (label: string) => [
		{ type: "image" as const, data: Buffer.from(label).toString("base64"), mimeType: "image/png" },
	];
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "read", arguments: { path: "/1.png" } }]) },
		{ message: toolResultMessage("c1", "read", images("first")) },
		{ message: assistantWithCalls([{ id: "c2", name: "read", arguments: { path: "/2.png" } }]) },
		{ message: toolResultMessage("c2", "read", images("second")) },
		{ message: assistantWithCalls([{ id: "c3", name: "read", arguments: { path: "/3.png" } }]) },
		{ message: toolResultMessage("c3", "read", images("third")) },
	]);
	const planned = plan(entries, { keepNewestImages: 1 });
	const retired = planned.edits.filter((edit) => edit.kind === "image-retired");
	assert.equal(retired.length, 2, "two of three images are retired");
	assert.deepEqual(
		retired.map((edit) => edit.toolCallId),
		["c1", "c2"],
		"the OLDEST two are retired; the newest survives",
	);
	assert.equal(planned.edits.some((edit) => edit.toolCallId === "c3"), false, "the newest image is untouched");
});

// ---------------------------------------------------------------------------
// (8) protections
// ---------------------------------------------------------------------------

test("the recent tail is verbatim", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "old" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(400))) },
		{ message: assistantWithCalls([{ id: "c2", name: "bash", arguments: { command: "new" } }]) },
		{ message: toolResultMessage("c2", "bash", bigBash(stdout(400))) },
	]);
	// Each result is ~1600 tokens; a 2000-token tail protects only the newest one.
	const planned = plan(entries, { protectRecentTokens: 2000 });
	assert.equal(planned.edits.some((edit) => edit.toolCallId === "c2"), false, "the newest result is untouched");
	assert.ok(planned.edits.some((edit) => edit.toolCallId === "c1"), "the older one is still eligible");
	assert.match(
		planned.skipped.map((skip) => skip.reason).join(" "),
		/recent tail/,
		"the reason is recorded, not silently dropped",
	);
});

test("protected tool categories are never masked", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "edit", arguments: { path: "/a" } }]) },
		{ message: toolResultMessage("c1", "edit", bigBash(stdout(400))) },
		{ message: assistantWithCalls([{ id: "c2", name: "bash", arguments: { command: "noisy" } }]) },
		{ message: toolResultMessage("c2", "bash", bigBash(stdout(400))) },
	]);
	const planned = plan(entries, { protectedTools: ["edit"] });
	assert.equal(planned.edits.some((edit) => edit.toolName === "edit"), false);
	assert.ok(planned.edits.some((edit) => edit.toolName === "bash"));
});

test("an UNANSWERED tool round is verbatim", () => {
	// The model's last assistant message calls a tool that has no result yet: that round
	// is mid-flight, so nothing in it may be rewritten.
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(400))) },
		{ message: assistantWithCalls([{ id: "c2", name: "bash", arguments: { command: "b" } }]) },
	]);
	const planned = plan(entries);
	assert.equal(planned.edits.length, 0, "nothing is masked while a call is unanswered");
});

test("a result smaller than the per-result floor is left alone", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "echo hi" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash("hi\n")) },
	]);
	const planned = plan(entries, { minMaskTokens: 512 });
	assert.equal(planned.edits.length, 0);
	assert.match(planned.skipped.map((skip) => skip.reason).join(" "), /below minMaskTokens/);
});

test("a non-persisted entry is never targeted (a draft cannot address it)", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(400))) },
	]);
	const planned = plan(entries, {}, { isEditableTarget: () => false });
	assert.equal(planned.edits.length, 0);
	assert.match(planned.skipped.map((skip) => skip.reason).join(" "), /not a persisted entry/);
});

// ---------------------------------------------------------------------------
// (9) minimum-yield gate
// ---------------------------------------------------------------------------

test("clear_at_least: a small reclaim is refused even though the prefix would move", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(200))) },
	]);
	const planned = plan(entries, { clearAtLeastTokens: 4096 });
	const gate = evaluateMaskGate(
		planned,
		{ currentTokens: 100_000, triggerTokens: 156_000, summarising: false },
		{ ...DEFAULT_MASKING_CONFIG, clearAtLeastTokens: 4096 },
	);
	assert.equal(gate.apply, false);
	assert.match(gate.reason, /clearAtLeast/);
});

test("clear_at_least passes when the batch clears it", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(2000))) },
	]);
	const config: Partial<MaskingConfig> = { clearAtLeastTokens: 4096 };
	const planned = plan(entries, config);
	assert.ok(planned.reclaimedTokens >= 4096, `precondition: reclaim is ${planned.reclaimedTokens}`);
	const gate = evaluateMaskGate(
		planned,
		{ currentTokens: 100_000, triggerTokens: 156_000, summarising: false },
		{ ...DEFAULT_MASKING_CONFIG, ...config, maxBreakEvenTurns: 50 },
	);
	assert.equal(gate.apply, true, gate.reason);
});

test("the runway rule refuses a mask that leaves no regrowth headroom", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(2000))) },
	]);
	const planned = plan(entries, { clearAtLeastTokens: 0, runwayTokens: 50_000 });
	const gate = evaluateMaskGate(
		planned,
		{ currentTokens: 150_000, triggerTokens: 156_000, summarising: false },
		{ ...DEFAULT_MASKING_CONFIG, clearAtLeastTokens: 0, runwayTokens: 50_000, maxBreakEvenTurns: 50 },
	);
	assert.equal(gate.apply, false);
	assert.match(gate.reason, /runway/);
});

test("a mask taken WITH a summary skips the runway rule: the prefix moves anyway", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(2000))) },
	]);
	const config = {
		...DEFAULT_MASKING_CONFIG,
		clearAtLeastTokens: 0,
		runwayTokens: 500_000,
		maxBreakEvenTurns: 0,
	};
	const gate = evaluateMaskGate(
		plan(entries, { clearAtLeastTokens: 0 }),
		{ currentTokens: 150_000, triggerTokens: 156_000, summarising: true },
		config,
	);
	assert.equal(gate.apply, true, "with a summary the prefix is busted regardless, so masking is free");
});

test("payback is computed from the REALISED discount, not the price sheet's cache ratio", () => {
	// One edited entry at the very FRONT: everything after it is resent once at full price.
	const entries = projection([
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(400))) },
		{ message: userMessage("memory") },
	]);
	for (let i = 0; i < 40; i += 1) entries.push(entry(userMessage(`turn ${i} ${"y".repeat(1600)}`)));
	const planned = plan(entries, { clearAtLeastTokens: 0 });
	// The first entry is the assistant message carrying the tool call; it is BEFORE the
	// earliest edited entry, so it stays cached and the bust starts at the result.
	assert.ok(planned.cachedPrefixTokens > 0, "the call that precedes the edited result stays cached");
	assert.ok(
		planned.bustTokens > planned.reclaimedTokens,
		"a batch at the front resends the whole suffix, which is more than it reclaims",
	);

	const cheap = evaluateMaskGate(
		planned,
		{ currentTokens: planned.tokensBefore, triggerTokens: planned.tokensBefore * 2, summarising: false },
		{ ...DEFAULT_MASKING_CONFIG, clearAtLeastTokens: 0, runwayTokens: 0, realisedCacheDiscount: 0.088, maxBreakEvenTurns: 1_000_000 },
	);
	const expensive = evaluateMaskGate(
		planned,
		{ currentTokens: planned.tokensBefore, triggerTokens: planned.tokensBefore * 2, summarising: false },
		{ ...DEFAULT_MASKING_CONFIG, clearAtLeastTokens: 0, runwayTokens: 0, realisedCacheDiscount: 0.98, maxBreakEvenTurns: 1_000_000 },
	);
	assert.ok(cheap.breakEvenTurns !== null && expensive.breakEvenTurns !== null);
	// DIRECTION, which is counter-intuitive and therefore worth pinning: a route where a
	// cache hit is worth a LOT pays back SLOWLY. Busting loses 98% of each busted token's
	// price once, while reclaiming saves only 2% per turn. On an 8.8% route the reverse
	// holds - busting is nearly free and reclaiming saves almost the full price per turn.
	assert.ok(
		expensive.breakEvenTurns! > cheap.breakEvenTurns! * 50,
		`a high cache discount must pay back FAR slower: ${expensive.breakEvenTurns!.toFixed(2)} vs ${cheap.breakEvenTurns!.toFixed(2)} turns`,
	);
});

test("maxBreakEvenTurns refuses a batch that cannot repay inside the window", () => {
	const entries = projection([
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(400))) },
	]);
	for (let i = 0; i < 40; i += 1) entries.push(entry(userMessage(`turn ${i} ${"y".repeat(1600)}`)));
	const planned = plan(entries, { clearAtLeastTokens: 0 });
	const gate = evaluateMaskGate(
		planned,
		{ currentTokens: planned.tokensBefore, triggerTokens: planned.tokensBefore * 2, summarising: false },
		{ ...DEFAULT_MASKING_CONFIG, clearAtLeastTokens: 0, runwayTokens: 0, realisedCacheDiscount: 0.088, maxBreakEvenTurns: 0.01 },
	);
	assert.equal(gate.apply, false);
	assert.match(gate.reason, /payback/);
});

test("the gate config is honoured as written, not read from a model branch", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(2000))) },
	]);
	const planned = plan(entries, { clearAtLeastTokens: 0 });
	const input = { currentTokens: 100_000, triggerTokens: 156_000, summarising: false };
	const strict = evaluateMaskGate(planned, input, {
		...DEFAULT_MASKING_CONFIG,
		clearAtLeastTokens: 1_000_000,
	});
	const loose = evaluateMaskGate(planned, input, {
		...DEFAULT_MASKING_CONFIG,
		clearAtLeastTokens: 0,
		runwayTokens: 0,
		maxBreakEvenTurns: 1_000,
	});
	assert.equal(strict.apply, false);
	assert.equal(loose.apply, true);
});

// ---------------------------------------------------------------------------
// (10) the per-turn failure arm
// ---------------------------------------------------------------------------

test("THE ARM: a ledger of per-turn batches is flagged as a failure", () => {
	// This is the run the brief calls a failure: masking fires on every turn.
	const perTurn: MaskApplication[] = [1, 2, 3, 4].map((turnIndex) => ({
		at: 1000 + turnIndex,
		boundary: "turn_end",
		turnIndex,
		reclaimedTokens: 9000,
		edits: 4,
		withCompaction: false,
	}));
	const verdict = detectPerTurnFiring(perTurn);
	assert.equal(verdict.perTurn, true, "consecutive-turn masking must be caught");
	assert.match(verdict.violations.join(" "), /consecutive turns/);
});

test("NEGATIVE CONTROL: a batched ledger is clean", () => {
	// Masking at turns 1 and 9 with a compaction each time: the prefix never moves twice
	// in a row, so this is the intended shape.
	const batched: MaskApplication[] = [
		{ at: 1000, boundary: "turn_end", turnIndex: 1, reclaimedTokens: 9000, edits: 4, withCompaction: true },
		{ at: 2000, boundary: "turn_end", turnIndex: 9, reclaimedTokens: 12_000, edits: 6, withCompaction: true },
	];
	const verdict = detectPerTurnFiring(batched);
	assert.equal(verdict.perTurn, false, verdict.violations.join("; "));
	assert.equal(verdict.applications, 2);
});

test("two batches against the SAME turn are flagged (per-step or double-fire)", () => {
	const doubled: MaskApplication[] = [
		{ at: 1000, boundary: "turn_end", turnIndex: 3, reclaimedTokens: 5000, edits: 2 },
		{ at: 1001, boundary: "agent_before_settle", turnIndex: 3, reclaimedTokens: 5000, edits: 2 },
	];
	const verdict = detectPerTurnFiring(doubled);
	assert.equal(verdict.perTurn, true);
	assert.match(verdict.violations.join(" "), /two mask batches in turn 3/);
});

test("ingestion caps are not mask batches and must not trip the detector", () => {
	// The ingestion cap runs on the way in, before anything is cached, so it is not a
	// prefix move at all. Counting it would make every long lane look like a violation.
	const ledger: MaskApplication[] = [
		{ at: 1, boundary: "ingest", turnIndex: 1, reclaimedTokens: 30_000, edits: 1 },
		{ at: 2, boundary: "ingest", turnIndex: 2, reclaimedTokens: 30_000, edits: 1 },
		{ at: 3, boundary: "ingest", turnIndex: 3, reclaimedTokens: 30_000, edits: 1 },
		{ at: 4, boundary: "ingest", turnIndex: 4, reclaimedTokens: 30_000, edits: 1 },
	];
	const verdict = detectPerTurnFiring(ledger);
	assert.equal(verdict.perTurn, false, "ingestion is not a prefix move");
});

test("a run that masks every turn is caught even when every batch carries a compaction", () => {
	const allTurns: MaskApplication[] = [1, 2, 3].map((turnIndex) => ({
		at: turnIndex,
		boundary: "turn_end" as const,
		turnIndex,
		reclaimedTokens: 5000,
		edits: 2,
		withCompaction: true,
	}));
	const verdict = detectPerTurnFiring(allTurns);
	assert.equal(verdict.perTurn, true, "compacting AND masking every turn is still the per-turn failure shape");
});

// ---------------------------------------------------------------------------
// (11) ingestion cap and draft filtering
// ---------------------------------------------------------------------------

test("an ingestion cap truncates on the way in and spills the full result", () => {
	const dir = spillDir();
	const original = stdout(600);
	const capped = capAtIngestion(
		{ toolName: "bash", toolCallId: "c1", content: bigBash(original) },
		4000,
		dir,
	);
	assert.ok(capped, "a result over the cap is capped");
	writeCapSpill(capped!, original);
	const spilled = readFileSync(capped!.spillPath, "utf8");
	assert.equal(spilled, original, "the full result is recoverable byte-exactly");
	assert.ok(capped!.content[0]!.text.length < original.length, "the model-facing text is smaller");
	assert.match(capped!.content[0]!.text, /at ingestion/);
	assert.ok(capped!.content[0]!.text.includes(capped!.spillPath), "the capped text names the recovery location");
});

test("an ingestion cap leaves a small result completely alone", () => {
	const capped = capAtIngestion(
		{ toolName: "bash", toolCallId: "c1", content: bigBash("small") },
		4000,
		spillDir(),
	);
	assert.equal(capped, null, "under the cap nothing happens");
});

test("signature: ingestion cap is off at capBytes 0", () => {
	assert.equal(
		capAtIngestion({ toolName: "bash", toolCallId: "c1", content: bigBash(stdout(900)) }, 0, spillDir()),
		null,
	);
});

test("drafts are emitted only for entries the compaction KEEPS", () => {
	const entries = projection([
		{ message: userMessage("start") },
		{ message: assistantWithCalls([{ id: "c1", name: "bash", arguments: { command: "a" } }]) },
		{ message: toolResultMessage("c1", "bash", bigBash(stdout(400))) },
		{ message: userMessage("later") },
		{ message: assistantWithCalls([{ id: "c2", name: "bash", arguments: { command: "b" } }]) },
		{ message: toolResultMessage("c2", "bash", bigBash(stdout(400))) },
	]);
	const planned = plan(entries);
	assert.equal(planned.edits.length, 2, "precondition: both results are eligible");
	const kept = entries[3]!.sourceEntry.id;
	const drafts = maskDraftsAfter(planned, entries, kept);
	assert.equal(drafts.length, 1, "only the entry at/after the kept boundary is drafted");
	const targeted = new Set(drafts.map((draft) => draft.targetId));
	assert.equal(targeted.has(entries[2]!.sourceEntry.id), false, "the summarised-away entry is not written to");
});

test("canonicalBytes is the identity dedup and spills both rely on", () => {
	const textResult = toolResultMessage("c1", "bash", bigBash("abc"));
	assert.equal(canonicalBytes(textResult as never).toString("utf8"), "abc");
	const withImage = toolResultMessage("c2", "read", [
		{ type: "image", data: "aGk=", mimeType: "image/png" },
	]);
	const parsed = JSON.parse(canonicalBytes(withImage as never).toString("utf8")) as { data: string }[];
	assert.equal(parsed[0]!.data, "aGk=");
});
