/**
 * Deterministic tool-result masking: ONE BATCH, at a boundary, never per-turn.
 *
 * WHAT THIS IS FOR
 *   Most of a long lane's context is tool output that has already done its job:
 *   a `read` whose file has since been re-read, a `bash` whose 900-line stdout
 *   nobody will look at again, two byte-identical copies of the same result, an
 *   image from six turns ago. Summarising all of that costs a provider call and
 *   loses exact values. Replacing it with a typed stub loses far less and costs
 *   nothing. The evidence (OpenHands / Complexity Trap arXiv:2508.21433, Beyond
 *   Token Savings arXiv:2609.32961) is that deterministic masking before
 *   summarising halves cost and matches or beats a summary, and that clearing
 *   must PRECEDE structured rewriting to get the extra 7.7-9.7pp.
 *
 * WHY IT IS BATCHED, NEVER PER-TURN
 *   Each mutation of an earlier entry moves the prompt prefix, so the next send
 *   pays full price for everything from the first edited entry onward. A per-step
 *   masker busts the cache on *every* turn, and that cost dwarfs what it saves.
 *   So masking runs only at a boundary the caller already chose - a compaction,
 *   or an idle settle - and only when the batch reclaims enough to be worth the
 *   prefix it moves (the minimum-yield gate below). `detectPerTurnFiring()` is
 *   the arm that catches a wiring mistake that makes it fire per turn.
 *
 * WHAT A MASK IS, MECHANICALLY
 *   A `context_edit` draft that replaces ONE toolResult entry's *content* with a
 *   stub text block. The entry keeps its role, its `toolCallId` and its
 *   `toolName`, so tool-call/tool-result pairing is preserved by construction;
 *   the session file keeps the original, so the TUI still shows it and nothing is
 *   destroyed. Tool-call ARGUMENTS are never touched - this module only ever
 *   targets `role === "toolResult"` entries.
 *
 * WHAT IS RECOVERABLE
 *   Every stub names a content-addressed spill file (`<sha256>.txt|json`) holding
 *   the exact original bytes, and the stub repeats the digest, so a reader can
 *   verify the spill against the stub without trusting this code. Spill writing
 *   is idempotent because the name IS the digest.
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { estimateTokens, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";

type BoundaryMessage = ProjectedSessionEntry["messages"][number];
type ToolResultLike = {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: unknown;
	isError?: boolean;
};

export interface MaskingConfig {
	/** Master switch. Phase 3 flips this; Phase 2 ships the machinery off. */
	enabled: boolean;
	/** clear_at_least: do not move the prefix to reclaim less than this. */
	clearAtLeastTokens: number;
	/** Headroom the post-mask context must leave below the trigger, when masking alone is the whole action. */
	runwayTokens: number;
	/** Never mask anything in the newest N tokens of context. */
	protectRecentTokens: number;
	/** Tool categories whose results are never masked (they are small and load-bearing). */
	protectedTools: string[];
	/** Keep this many newest images; retire older ones. */
	keepNewestImages: number;
	/** A single result smaller than this is not worth a stub (stub overhead is real). */
	minMaskTokens: number;
	/** Replace older byte-identical results, keeping the newest. */
	dedupIdentical: boolean;
	/** Rewrite an older `read` whose file was read again with equal or wider coverage. */
	supersedeReads: boolean;
	/** Also mask the text handed to the summariser, so the summary call bills less. */
	maskSummariserInput: boolean;
	/** Truncate a tool result ON THE WAY IN above this many bytes (0 = off). */
	ingestCapBytes: number;
	/** Spill directory; null resolves to <agentDir>/pi-auto-compact-spill. */
	spillDir: string | null;
	/**
	 * REALISED cache discount for this route: the fraction of a fresh input token's
	 * price that a cache hit SAVES. Phase 0's billing measurement found the pin charges
	 * 91.2% of the fresh price for a cached token, so the discount is 0.088 - not the
	 * 0.98 the price sheet's cache_ratio=0.02 implies. Config, not a model branch: set it
	 * per route from BILLING, never from a price sheet's cache_ratio.
	 */
	realisedCacheDiscount: number;
	/** A mask batch that is the whole action must pay back inside this many turns. */
	maxBreakEvenTurns: number;
	/**
	 * Turns that must pass between two prefix-moving batches in one session. This is the
	 * PREVENTION for the per-turn failure, not merely a detector for it: with the protection
	 * window expressed in TOKENS, a tool output larger than the window consumes it alone, so
	 * "protect the recent tail" degenerates to "protect the newest entry" and masking would
	 * otherwise fire every turn of a heavy lane - the shape the evidence says costs more than
	 * it saves. 2 means a full unmasked turn must intervene, so the prefix is never moved
	 * twice in a row. 0 disables the guard (the boundary failure arm does this deliberately
	 * to prove the detector goes red).
	 */
	minTurnsBetweenBatches: number;
}

export const DEFAULT_MASKING_CONFIG: MaskingConfig = {
	enabled: false,
	clearAtLeastTokens: 4096,
	runwayTokens: 4096,
	protectRecentTokens: 12000,
	protectedTools: ["edit", "write"],
	keepNewestImages: 1,
	minMaskTokens: 512,
	dedupIdentical: true,
	supersedeReads: true,
	maskSummariserInput: true,
	ingestCapBytes: 0,
	spillDir: null,
	realisedCacheDiscount: 0.088,
	maxBreakEvenTurns: 1,
	minTurnsBetweenBatches: 2,
};

export type MaskKind =
	| "bash"
	| "read"
	| "generic"
	| "duplicate"
	| "superseded-read"
	| "image-retired";

export interface MaskEdit {
	/** Session entry id the draft targets. Always a message entry with role "toolResult". */
	targetId: string;
	toolCallId: string;
	toolName: string;
	kind: MaskKind;
	stub: string;
	/** Replacement content, exactly as the boundary draft will carry it. */
	content: { type: "text"; text: string }[];
	/** Tokens the entry currently costs, by Pi's own estimator. */
	originalTokens: number;
	stubTokens: number;
	reclaimedTokens: number;
	originalBytes: number;
	/** Content-addressed spill path, or null when nothing was spilled. */
	spillPath: string | null;
	/** sha256 of the original bytes (the spill's name and what a reader re-checks). */
	sha256: string;
	/** For dedup / supersession: the entry that won. */
	keptEntryId?: string;
}

export interface MaskSkip {
	targetId: string;
	toolName: string;
	reason: string;
}

export interface MaskPlan {
	edits: MaskEdit[];
	skipped: MaskSkip[];
	/** Sum of reclaimedTokens over edits. */
	reclaimedTokens: number;
	/** Token cost of the whole projection before/after the plan. */
	tokensBefore: number;
	tokensAfter: number;
	/**
	 * Tokens that stay inside the cached prefix after this batch: everything before
	 * the EARLIEST edited entry. Everything after it is resent at full price once.
	 */
	cachedPrefixTokens: number;
	/** tokensBefore - cachedPrefixTokens: the one-time full-price resend this batch causes. */
	bustTokens: number;
	/** Entries examined at all. */
	examined: number;
	/** Entries already carrying a stub from an earlier batch (idempotence witness). */
	alreadyMasked: number;
}

export interface MaskPlanOptions {
	spillDir: string;
	config?: Partial<MaskingConfig>;
	/** Token estimate for an entry's messages; defaults to Pi's estimateTokens. */
	estimate?: (message: BoundaryMessage) => number;
	/**
	 * Whether an entry id may be the target of a context edit. A boundary draft can
	 * only address a PERSISTED entry; an entry that exists only in the projection
	 * (not yet committed) would make the draft fail at commit time. Callers pass
	 * ctx.sessionManager.getEntry here; the default accepts everything.
	 */
	isEditableTarget?: (entryId: string) => boolean;
}

/** Prefix every stub starts with. Its presence is how a second pass recognises its own work. */
export const STUB_MARKER = "[masked tool_result";

export function isMaskStub(content: unknown): boolean {
	if (typeof content === "string") return content.trimStart().startsWith(STUB_MARKER);
	if (!Array.isArray(content) || content.length !== 1) return false;
	const block = content[0] as { type?: unknown; text?: unknown };
	return (
		block?.type === "text" &&
		typeof block.text === "string" &&
		block.text.trimStart().startsWith(STUB_MARKER)
	);
}

function isToolResult(message: BoundaryMessage | undefined): message is BoundaryMessage & ToolResultLike {
	return Boolean(message) && (message as { role?: unknown }).role === "toolResult";
}

function contentBlocks(message: ToolResultLike): { type: string; text?: string; data?: string; mimeType?: string }[] {
	const content = message.content;
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return [];
	return content.filter(
		(block): block is { type: string; text?: string; data?: string; mimeType?: string } =>
			Boolean(block) && typeof block === "object",
	);
}

/**
 * The exact bytes a spill would hold, and therefore the identity of a result.
 * Text-only results spill as their literal text, so the bytes on disk are the
 * bytes the model saw; anything carrying an image spills as canonical JSON so the
 * base64 payload survives the round trip.
 */
export function canonicalBytes(message: ToolResultLike): Buffer {
	const blocks = contentBlocks(message);
	if (blocks.every((block) => block.type === "text")) {
		return Buffer.from(blocks.map((block) => block.text ?? "").join(""), "utf8");
	}
	return Buffer.from(JSON.stringify(blocks), "utf8");
}

export function sha256Bytes(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function textOf(message: ToolResultLike): string {
	return contentBlocks(message)
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("");
}

function lineCount(text: string): number {
	if (text.length === 0) return 0;
	let lines = 1;
	for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) lines += 1;
	return lines;
}

function shortDigest(sha: string): string {
	return sha.slice(0, 12);
}

function imageBlocks(message: ToolResultLike) {
	return contentBlocks(message).filter((block) => block.type === "image");
}

/** The tool call that produced a result, when it is still in the projection. */
interface CallIndex {
	byId: Map<string, { name: string; args: Record<string, unknown> }>;
	/** toolCallIds of the LAST assistant message, in order. */
	lastAssistantCalls: string[];
	/** True when the last assistant message has calls with no matching result. */
	lastRoundUnanswered: boolean;
}

function buildCallIndex(entries: readonly ProjectedSessionEntry[]): CallIndex {
	const byId = new Map<string, { name: string; args: Record<string, unknown> }>();
	const resultIds = new Set<string>();
	let lastAssistantCalls: string[] = [];
	for (const entry of entries) {
		for (const message of entry.messages) {
			if (!message) continue;
			if ((message as { role?: unknown }).role === "assistant") {
				const blocks = (message as { content?: unknown }).content;
				if (!Array.isArray(blocks)) continue;
				lastAssistantCalls = [];
				for (const block of blocks) {
					const call = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
					if (call?.type !== "toolCall" || typeof call.id !== "string") continue;
					lastAssistantCalls.push(call.id);
					byId.set(call.id, {
						name: typeof call.name === "string" ? call.name : "",
						args:
							call.arguments && typeof call.arguments === "object"
								? (call.arguments as Record<string, unknown>)
								: {},
					});
				}
				continue;
			}
			if (isToolResult(message) && typeof message.toolCallId === "string") resultIds.add(message.toolCallId);
		}
	}
	const unanswered = lastAssistantCalls.filter((id) => !resultIds.has(id));
	return { byId, lastAssistantCalls, lastRoundUnanswered: unanswered.length > 0 };
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
	const value = args[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseExitCode(text: string, isError: boolean | undefined): string {
	const match = /Command exited with code (-?\d+)/.exec(text);
	if (match) return match[1]!;
	return isError ? "error" : "0";
}

interface Candidate {
	index: number;
	entry: ProjectedSessionEntry;
	entryId: string;
	message: BoundaryMessage & ToolResultLike;
	tokens: number;
	bytes: Buffer;
	sha256: string;
}

/**
 * Plan one masking batch over a projection.
 *
 * Pure: nothing is written, nothing is mutated. Spill files are written later by
 * `writeSpillFiles()`, and because their names are digests that step is
 * idempotent. Planning the same projection twice returns an EMPTY plan the
 * second time - the first plan's stubs are recognised and skipped - which is the
 * idempotence property the tests pin.
 */
export function planMasking(
	entries: readonly ProjectedSessionEntry[],
	options: MaskPlanOptions,
): MaskPlan {
	const config: MaskingConfig = { ...DEFAULT_MASKING_CONFIG, ...(options.config ?? {}) };
	const estimate = options.estimate ?? ((message: BoundaryMessage) => estimateTokens(message));

	let tokensBefore = 0;
	for (const entry of entries) for (const message of entry.messages) tokensBefore += estimate(message);

	const calls = buildCallIndex(entries);
	const candidates: Candidate[] = [];
	const skipped: MaskSkip[] = [];
	let alreadyMasked = 0;
	let examined = 0;

	// --- protection set 1: the recent tail --------------------------------
	// Walk backwards accumulating real token cost; everything inside the newest
	// `protectRecentTokens` is off limits. This is the tail the model is actively
	// reasoning about, and it is also what Pi's own compaction keeps.
	const protectedIds = new Set<string>();
	let tailTokens = 0;
	const tailWalk = [...entries].reverse();
	for (const entry of tailWalk) {
		const entryTokens = entry.messages.reduce((sum, message) => sum + estimate(message), 0);
		const insideTail = tailTokens < config.protectRecentTokens;
		if (insideTail) {
			if (entry.sourceEntry.type === "message" && isToolResult(entry.messages[0])) {
				protectedIds.add(entry.sourceEntry.id);
			}
			tailTokens += entryTokens;
		}
	}

	// --- protection set 2: an unanswered tool round is verbatim ------------
	// If the model's last assistant message has calls with no results yet, the session
	// is MID-ROUND: this is not a batch boundary, whatever called us believes it is.
	// Nothing is masked, and the decline is reported rather than performed silently -
	// a run of these is a wiring bug that shows up as "why is masking never firing".
	if (calls.lastRoundUnanswered) {
		for (const [index, entry] of entries.entries()) {
			if (entry.sourceEntry.type !== "message") continue;
			const message = entry.messages[0];
			if (!isToolResult(message)) continue;
			skipped.push({
				targetId: entry.sourceEntry.id,
				toolName: message.toolName,
				reason: "mid-round: an unanswered tool call is in flight",
			});
			void index;
		}
		return {
			edits: [],
			skipped,
			reclaimedTokens: 0,
			tokensBefore,
			tokensAfter: tokensBefore,
			cachedPrefixTokens: tokensBefore,
			bustTokens: 0,
			examined,
			alreadyMasked,
		};
	}

	for (const [index, entry] of entries.entries()) {
		if (entry.sourceEntry.type !== "message") continue;
		const message = entry.messages[0];
		if (!isToolResult(message)) continue;
		examined += 1;
		const entryId = entry.sourceEntry.id;

		if (isMaskStub(message.content)) {
			alreadyMasked += 1;
			continue;
		}
		if (options.isEditableTarget && !options.isEditableTarget(entryId)) {
			skipped.push({ targetId: entryId, toolName: message.toolName, reason: "not a persisted entry" });
			continue;
		}
		const blocks = contentBlocks(message);
		if (blocks.length === 0) {
			skipped.push({ targetId: entryId, toolName: message.toolName, reason: "empty result" });
			continue;
		}
		if (protectedIds.has(entryId)) {
			skipped.push({ targetId: entryId, toolName: message.toolName, reason: "recent tail" });
			continue;
		}
		if (config.protectedTools.includes(message.toolName)) {
			skipped.push({ targetId: entryId, toolName: message.toolName, reason: "protected tool" });
			continue;
		}
		const tokens = estimate(message);
		if (tokens < config.minMaskTokens) {
			skipped.push({ targetId: entryId, toolName: message.toolName, reason: `below minMaskTokens (${tokens})` });
			continue;
		}
		const bytes = canonicalBytes(message);
		candidates.push({
			index,
			entry,
			entryId,
			message,
			tokens,
			bytes,
			sha256: sha256Bytes(bytes),
		});
	}

	const decided = new Map<number, { kind: MaskKind; keptEntryId?: string }>();

	// --- duplicate results: keep the NEWEST byte-identical copy ------------
	if (config.dedupIdentical) {
		const newestByDigest = new Map<string, Candidate>();
		for (const candidate of candidates) {
			if (decided.has(candidate.index)) continue;
			newestByDigest.set(candidate.sha256, candidate); // later wins: newest
		}
		for (const candidate of candidates) {
			if (decided.has(candidate.index)) continue;
			const newest = newestByDigest.get(candidate.sha256);
			if (!newest || newest.index === candidate.index) continue;
			decided.set(candidate.index, { kind: "duplicate", keptEntryId: newest.entryId });
		}
	}

	// --- superseded reads: an older read of a path a later read covered ----
	if (config.supersedeReads) {
		const readsByPath = new Map<string, Candidate[]>();
		for (const candidate of candidates) {
			if (candidate.message.toolName !== "read") continue;
			const call = calls.byId.get(candidate.message.toolCallId);
			const path = call ? stringArg(call.args, "path") : undefined;
			if (!path) continue;
			const list = readsByPath.get(path) ?? [];
			list.push(candidate);
			readsByPath.set(path, list);
		}
		for (const list of readsByPath.values()) {
			// Newest first, and only a read whose LINE RANGE COVERS an older one can make
			// it recoverable. A narrow re-read of a big file does not, and neither does a
			// read of a later offset: coverage is an interval, not a length.
			const ordered = [...list].sort((a, b) => b.index - a.index);
			const rangeOf = new Map(
				ordered.map((candidate) => {
					const call = calls.byId.get(candidate.message.toolCallId);
					const offset = call ? (numberArg(call.args, "offset") ?? 1) : 1;
					const lines = lineCount(textOf(candidate.message));
					return [candidate.index, { start: offset, end: offset + Math.max(0, lines - 1) }] as const;
				}),
			);
			for (let i = 0; i < ordered.length; i += 1) {
				const candidate = ordered[i]!;
				const own = rangeOf.get(candidate.index)!;
				if (decided.has(candidate.index)) continue;
				for (let j = i - 1; j >= 0; j -= 1) {
					const newer = ordered[j]!;
					const theirs = rangeOf.get(newer.index)!;
					if (theirs.start <= own.start && theirs.end >= own.end) {
						decided.set(candidate.index, { kind: "superseded-read", keptEntryId: newer.entryId });
						break;
					}
				}
			}
		}
	}

	// --- image retirement: keep the newest N images ------------------------
	{
		const withImages = candidates.filter((candidate) => imageBlocks(candidate.message).length > 0);
		const keep = Math.max(0, config.keepNewestImages);
		const retire = withImages.length > keep ? withImages.slice(0, withImages.length - keep) : [];
		for (const candidate of retire) {
			if (!decided.has(candidate.index)) decided.set(candidate.index, { kind: "image-retired" });
		}
	}

	// --- everything else above the per-result floor -----------------------
	for (const candidate of candidates) {
		if (decided.has(candidate.index)) continue;
		if (imageBlocks(candidate.message).length > 0) {
			// Already inside the kept image window; leave the image alone.
			skipped.push({ targetId: candidate.entryId, toolName: candidate.message.toolName, reason: "kept image" });
			continue;
		}
		const kind: MaskKind =
			candidate.message.toolName === "bash" ? "bash" : candidate.message.toolName === "read" ? "read" : "generic";
		decided.set(candidate.index, { kind });
	}

	// --- build edits ------------------------------------------------------
	const edits: MaskEdit[] = [];
	for (const candidate of candidates) {
		const decision = decided.get(candidate.index);
		if (!decision) continue;
		// Text-only results spill as their literal text (the bytes the model saw);
		// anything else spills as canonical JSON so base64 image payloads survive.
		const textOnly = contentBlocks(candidate.message).every((block) => block.type === "text");
		const spillPath = join(options.spillDir, `${candidate.sha256}${textOnly ? ".txt" : ".json"}`);
		const stub = buildStub(candidate, decision, spillPath, calls, textOf(candidate.message));
		const content = [{ type: "text" as const, text: stub }];
		const stubTokens = estimate({ role: "toolResult", content } as unknown as BoundaryMessage);
		edits.push({
			targetId: candidate.entryId,
			toolCallId: candidate.message.toolCallId,
			toolName: candidate.message.toolName,
			kind: decision.kind,
			stub,
			content,
			originalTokens: candidate.tokens,
			stubTokens,
			reclaimedTokens: candidate.tokens - stubTokens,
			originalBytes: candidate.bytes.length,
			spillPath,
			sha256: candidate.sha256,
			keptEntryId: decision.keptEntryId,
		});
	}

	const reclaimedTokens = edits.reduce((sum, edit) => sum + edit.reclaimedTokens, 0);

	// The batch moves the prompt prefix at the EARLIEST edited entry; everything after
	// that point is resent at full price on the next request, everything before it stays
	// cached. Computing it from entry order (not from the reclaimed total) is what makes
	// the payback figure honest: masking the oldest entries busts the most prefix.
	let earliestEditedToken = tokensBefore;
	if (edits.length > 0) {
		const targets = new Set(edits.map((edit) => edit.targetId));
		let cursor = 0;
		for (const entry of entries) {
			if (targets.has(entry.sourceEntry.id)) {
				earliestEditedToken = cursor;
				break;
			}
			for (const message of entry.messages) cursor += estimate(message);
		}
	}

	return {
		edits,
		skipped,
		reclaimedTokens,
		tokensBefore,
		tokensAfter: tokensBefore - reclaimedTokens,
		cachedPrefixTokens: earliestEditedToken,
		bustTokens: tokensBefore - earliestEditedToken,
		examined,
		alreadyMasked,
	};
}

function buildStub(
	candidate: Candidate,
	decision: { kind: MaskKind; keptEntryId?: string },
	spillPath: string,
	calls: CallIndex,
	text: string,
): string {
	const message = candidate.message;
	const bytes = candidate.bytes.length;
	const lines = lineCount(text);
	const recover = `full result: ${spillPath}`;
	const tail = `sha256 ${shortDigest(candidate.sha256)}]`;
	const call = calls.byId.get(message.toolCallId);
	switch (decision.kind) {
		case "bash": {
			const exit = parseExitCode(text, message.isError);
			const command = call ? stringArg(call.args, "command") : undefined;
			const commandPart = command ? ` · cmd ${oneLine(command, 120)}` : "";
			return `${STUB_MARKER} bash · id=${message.toolCallId}${commandPart} · exit=${exit} · ${lines} lines · ${bytes} B · ${recover} · ${tail}`;
		}
		case "read": {
			const path = call ? stringArg(call.args, "path") : undefined;
			const offset = call ? numberArg(call.args, "offset") : undefined;
			const pathPart = path ? ` · ${path}${offset !== undefined ? ` @${offset}` : ""}` : "";
			return `${STUB_MARKER} read · id=${message.toolCallId}${pathPart} · ${lines} lines · ${bytes} B · ${recover} · ${tail}`;
		}
		case "duplicate":
			return `${STUB_MARKER} ${message.toolName} · id=${message.toolCallId} · byte-identical to a later result (entry ${decision.keptEntryId}) · ${bytes} B · ${recover} · ${tail}`;
		case "superseded-read": {
			const path = call ? stringArg(call.args, "path") : undefined;
			const pathPart = path ? ` · ${path}` : "";
			return `${STUB_MARKER} read · id=${message.toolCallId}${pathPart} · superseded by a later read (entry ${decision.keptEntryId}) · ${lines} lines · ${bytes} B · ${recover} · ${tail}`;
		}
		case "image-retired": {
			const images = imageBlocks(message);
			const mime = images[0]?.mimeType ?? "image";
			const count = images.length > 1 ? `${images.length} images` : mime;
			return `${STUB_MARKER} ${message.toolName} · id=${message.toolCallId} · retired image (${count}, ${bytes} B) · newer images kept · image data: ${spillPath} · ${tail}`;
		}
		default:
			return `${STUB_MARKER} ${message.toolName} · id=${message.toolCallId} · ${lines} lines · ${bytes} B · ${recover} · ${tail}`;
	}
}

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export interface MaskGateInput {
	/** Tokens the context costs now (provider-reported or Pi-projected). */
	currentTokens: number;
	/** Tokens at which the caller would otherwise act (its compaction trigger). */
	triggerTokens: number;
	/** True when the caller is going to summarise anyway, whatever masking reclaims. */
	summarising: boolean;
}

export interface MaskGateResult {
	apply: boolean;
	reason: string;
	/** Reclaim required by clearAtLeastTokens for this batch. */
	requiredTokens: number;
	/**
	 * Turns of cached traffic needed to repay the one-time full-price resend. Null when
	 * it cannot be computed (no reclaim, or nothing cached to lose).
	 *
	 * A cached token costs (1 - discount) of a fresh one. So busting B tokens costs
	 * B * discount extra ONCE, while reclaiming R tokens saves R * (1 - discount) per
	 * turn:
	 *
	 *   turns = (B * discount) / (R * (1 - discount))
	 *
	 * THE DIRECTION MATTERS AND IS COUNTER-INTUITIVE: a route with a BIG cache discount
	 * pays back SLOWLY, because each busted token loses most of its price once while each
	 * reclaimed token saves very little per turn. On this fleet's pin the Phase 0 billing
	 * measurement found a cached token bills at 91.2% of a fresh one, i.e. an 8.8%
	 * DISCOUNT (discount = 0.088) - not the 98% the price sheet's cache_ratio=0.02
	 * implies. A policy tuned on the sheet would refuse masks that are near-free here,
	 * which is exactly why this is an explicit config input and not a constant.
	 */
	breakEvenTurns: number | null;
	/** The prefix resend this batch causes, in tokens. */
	bustTokens: number;
}

/**
 * Minimum-yield gate, expressed in REALISED cost.
 *
 * Moving the prefix costs a full-price resend of everything after the first edited
 * entry, so a small reclaim is a net LOSS. Three conditions:
 *
 *   1. the batch must reclaim at least `clearAtLeastTokens` (the clear_at_least shape;
 *      Hermes' proactive gate is >=4096 tokens plus regrowth runway);
 *   2. when masking is the WHOLE action (no summary follows), it must leave
 *      `runwayTokens` of headroom below the trigger - otherwise the next tool call
 *      crosses the threshold again and the prefix moves twice for one reclaim;
 *   3. when masking is the whole action, its measured payback must fit inside
 *      `maxBreakEvenTurns`. When a summary is coming anyway the prefix moves
 *      regardless, so masking is FREE there and neither 2 nor 3 applies - that is the
 *      "clearing before rewriting" case the evidence shows is the profitable one.
 */
export function evaluateMaskGate(
	plan: MaskPlan,
	input: MaskGateInput,
	config: MaskingConfig = DEFAULT_MASKING_CONFIG,
): MaskGateResult {
	const requiredTokens = config.clearAtLeastTokens;
	const discount = Math.min(0.999, Math.max(0, config.realisedCacheDiscount));
	const bustTokens = plan.bustTokens;
	const breakEvenTurns =
		plan.reclaimedTokens > 0 && discount > 0 && discount < 1
			? (bustTokens * discount) / (plan.reclaimedTokens * (1 - discount))
			: plan.reclaimedTokens > 0
				? 0
				: null;

	const base = { requiredTokens, breakEvenTurns, bustTokens };
	if (plan.edits.length === 0) return { apply: false, reason: "nothing to mask", ...base };
	if (plan.reclaimedTokens < requiredTokens) {
		return {
			apply: false,
			reason: `reclaim ${plan.reclaimedTokens} < clearAtLeast ${requiredTokens}`,
			...base,
		};
	}
	if (input.summarising) {
		// The prefix is busted by the summary regardless, and the summary call itself is
		// uncached full-price input, so masking strictly shrinks what it bills.
		return { apply: true, reason: "gate passed (summary follows - prefix moves anyway)", ...base };
	}
	const projected = input.currentTokens - plan.reclaimedTokens;
	if (projected > input.triggerTokens - config.runwayTokens) {
		return {
			apply: false,
			reason: `masking alone leaves ${projected} > trigger ${input.triggerTokens} - runway ${config.runwayTokens}`,
			...base,
		};
	}
	if (breakEvenTurns !== null && breakEvenTurns > config.maxBreakEvenTurns) {
		return {
			apply: false,
			reason: `payback ${breakEvenTurns.toFixed(2)} turns > max ${config.maxBreakEvenTurns}`,
			...base,
		};
	}
	return { apply: true, reason: "gate passed", ...base };
}

/** Write every spill file the plan names. Idempotent: the file name is the digest. */
export function writeSpillFiles(plan: MaskPlan, entries: readonly ProjectedSessionEntry[], spillDir: string): void {
	if (plan.edits.length === 0) return;
	mkdirSync(spillDir, { recursive: true });
	const byId = new Map<string, ProjectedSessionEntry>();
	for (const entry of entries) byId.set(entry.sourceEntry.id, entry);
	for (const edit of plan.edits) {
		if (!edit.spillPath) continue;
		const entry = byId.get(edit.targetId);
		const message = entry?.messages[0];
		if (!isToolResult(message)) continue;
		const bytes = canonicalBytes(message);
		if (sha256Bytes(bytes) !== edit.sha256) continue; // never write bytes the stub does not name
		writeFileSync(edit.spillPath, bytes);
	}
}

/**
 * The projection as it would look AFTER the plan's drafts were committed. Used to
 * compute the compaction cut point from what the model will actually keep, so a
 * masked entry is priced at its stub and not at its original size.
 */
export function applyPlanToEntries(
	entries: readonly ProjectedSessionEntry[],
	plan: MaskPlan,
): ProjectedSessionEntry[] {
	if (plan.edits.length === 0) return [...entries];
	const byTarget = new Map(plan.edits.map((edit) => [edit.targetId, edit.content]));
	return entries.map((entry) => {
		const replacement = byTarget.get(entry.sourceEntry.id);
		if (!replacement) return entry;
		return {
			...entry,
			messages: entry.messages.map((message) =>
				isToolResult(message) ? ({ ...message, content: replacement } as BoundaryMessage) : message,
			),
		};
	});
}

/**
 * The message list with every masked tool result replaced by its stub, matched by
 * toolCallId. This is what the summariser is fed when the caller wants the saving
 * on the summary call too: that call is uncached full-price input, so shrinking it
 * is a direct, deterministic cost reduction.
 */
export function applyPlanToMessages(
	messages: readonly BoundaryMessage[],
	plan: MaskPlan,
): BoundaryMessage[] {
	if (plan.edits.length === 0) return [...messages];
	const byCallId = new Map(plan.edits.map((edit) => [edit.toolCallId, edit.content]));
	return messages.map((message) => {
		if (!isToolResult(message)) return message;
		const replacement = byCallId.get(message.toolCallId);
		return replacement ? ({ ...message, content: replacement } as BoundaryMessage) : message;
	});
}

/**
 * The boundary drafts for a plan. `context_edit` replaces an entry's content and
 * NEVER omits it: an omitted tool result is a request with a call and no result,
 * which is malformed. That is the structural half of the pairing guarantee; the
 * other half is `validatePairing()`.
 */
export function maskDrafts(plan: MaskPlan): { type: "context_edit"; targetId: string; replacement: { content: { type: "text"; text: string }[] } }[] {
	return plan.edits.map((edit) => ({
		type: "context_edit" as const,
		targetId: edit.targetId,
		replacement: { content: edit.content },
	}));
}

/**
 * Drafts for the entries a compaction KEEPS. Masking an entry the summary replaces
 * changes nothing in the next request, so it would be a session write with no effect;
 * only entries at or after the kept boundary reach the model again.
 */
export function maskDraftsAfter(
	plan: MaskPlan,
	entries: readonly ProjectedSessionEntry[],
	firstKeptEntryId: string | null,
): ReturnType<typeof maskDrafts> {
	if (!firstKeptEntryId) return [];
	const order = new Map<string, number>();
	for (const [index, entry] of entries.entries()) order.set(entry.sourceEntry.id, index);
	const keptFrom = order.get(firstKeptEntryId);
	if (keptFrom === undefined) return maskDrafts(plan);
	const kept = new Set(
		plan.edits.filter((edit) => (order.get(edit.targetId) ?? -1) >= keptFrom).map((edit) => edit.targetId),
	);
	return maskDrafts(plan).filter((draft) => kept.has(draft.targetId));
}

export interface PairingReport {
	ok: boolean;
	problems: string[];
	calls: number;
	results: number;
}

/**
 * Prove a message list is a well-formed tool protocol: every call has exactly one
 * result, every result belongs to a preceding call, and no result is duplicated.
 * Run over the messages a masked projection would actually send.
 */
export function validatePairing(messages: readonly BoundaryMessage[]): PairingReport {
	const problems: string[] = [];
	const open = new Set<string>();
	const seen = new Set<string>();
	let calls = 0;
	let results = 0;
	for (const [index, message] of messages.entries()) {
		if (!message) continue;
		const role = (message as { role?: unknown }).role;
		if (role === "assistant") {
			const blocks = (message as { content?: unknown }).content;
			if (!Array.isArray(blocks)) continue;
			for (const block of blocks) {
				const call = block as { type?: unknown; id?: unknown };
				if (call?.type !== "toolCall" || typeof call.id !== "string") continue;
				calls += 1;
				if (open.has(call.id)) problems.push(`assistant message ${index} repeats open call ${call.id}`);
				open.add(call.id);
			}
			continue;
		}
		if (role === "toolResult") {
			results += 1;
			const id = (message as { toolCallId?: unknown }).toolCallId;
			if (typeof id !== "string") {
				problems.push(`toolResult at ${index} has no toolCallId`);
				continue;
			}
			if (seen.has(id)) problems.push(`duplicate toolResult for call ${id}`);
			seen.add(id);
			if (!open.has(id)) problems.push(`toolResult for call ${id} has no preceding call`);
		}
	}
	for (const id of open) if (!seen.has(id)) problems.push(`call ${id} has no result`);
	return { ok: problems.length === 0, problems, calls, results };
}

/**
 * Whether the spacing guard allows a mask-only batch now.
 *
 * THE RULE: a prefix-moving batch may not follow another prefix-moving batch within
 * `minTurnsBetweenBatches` turns of the same session. A batch taken WITH a compaction is
 * exempt - the compaction moves the prefix anyway, so it costs nothing extra and there is
 * no "twice in a row" to prevent.
 *
 * THIS IS PREVENTION, NOT DETECTION. `detectPerTurnFiring` reports the shape after the
 * fact; this refuses to produce it. Both exist because the token-based protection window
 * cannot express "not again yet": one tool output larger than the window consumes it
 * entirely, so a heavy lane would otherwise mask on every single turn.
 */
export function allowMaskOnly(
	lastPrefixMove: { turnIndex?: number; boundary: MaskBoundary; withCompaction: boolean } | undefined,
	currentTurnIndex: number | undefined,
	config: MaskingConfig = DEFAULT_MASKING_CONFIG,
): { allow: boolean; reason: string } {
	if (config.minTurnsBetweenBatches <= 0) return { allow: true, reason: "spacing guard disabled" };
	if (!lastPrefixMove) return { allow: true, reason: "no earlier prefix move in this session" };
	if (lastPrefixMove.withCompaction) return { allow: true, reason: "previous move came with a compaction" };
	if (lastPrefixMove.turnIndex === undefined || currentTurnIndex === undefined) {
		// Without both turn indices the gap cannot be measured. Refuse rather than guess:
		// an unmeasurable gap is exactly where per-turn firing would hide.
		return { allow: false, reason: "turn index unknown, spacing unmeasurable" };
	}
	const gap = currentTurnIndex - lastPrefixMove.turnIndex;
	if (gap < config.minTurnsBetweenBatches) {
		return {
			allow: false,
			reason: gap + " turn(s) since the last mask-only batch < minTurnsBetweenBatches " + config.minTurnsBetweenBatches,
		};
	}
	return { allow: true, reason: gap + " turns since the last mask-only batch" };
}

/** Tool-call arguments, in order, so a test can prove masking never rewrote one. */
export function callArgumentsDigest(messages: readonly BoundaryMessage[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (!message) continue;
		if ((message as { role?: unknown }).role !== "assistant") continue;
		const blocks = (message as { content?: unknown }).content;
		if (!Array.isArray(blocks)) continue;
		for (const block of blocks) {
			const call = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
			if (call?.type !== "toolCall") continue;
			parts.push(`${String(call.id)}\u0000${String(call.name)}\u0000${JSON.stringify(call.arguments ?? {})}`);
		}
	}
	return sha256Bytes(Buffer.from(parts.join("\u0001"), "utf8"));
}

// ---------------------------------------------------------------------------
// Per-turn firing detector
// ---------------------------------------------------------------------------

export type MaskBoundary = "turn_end" | "agent_before_settle" | "ingest" | "input";

export interface MaskApplication {
	/** Epoch ms of the application. */
	at: number;
	/** Which session this batch belonged to, so one ledger file can hold several. */
	session?: string;
	boundary: MaskBoundary;
	/** Agent turn index at the time, when the caller knows one. */
	turnIndex?: number;
	reclaimedTokens: number;
	/**
	 * context_edit drafts actually emitted. This is the field the per-turn detector
	 * reads, and it counts ONLY edits the model will see: a batch whose targets were all
	 * summarised away moves no prefix, so recording it as a prefix move would be the
	 * "masking fired" claim the fleet's own rules call unverified success.
	 */
	edits: number;
	/** Edits applied to the summariser input only (never a prefix move). */
	summariserEdits?: number;
	/** True when a compaction draft was committed in the SAME boundary. */
	withCompaction?: boolean;
}

export interface PerTurnReport {
	/** True when the ledger shows masking firing per turn: a wiring failure, not a tuning issue. */
	perTurn: boolean;
	violations: string[];
	applications: number;
}

/**
 * THE FAILURE ARM. Masking is safe only as one batch at a boundary. A wiring bug
 * that calls it from `tool_call`, or from `turn_end` on every turn regardless of
 * the threshold, produces a ledger that looks like this function's violations -
 * so this is the check that turns "we believe it is batched" into "we measured
 * that it is". Two shapes are violations:
 *
 *   1. two applications against the SAME turn index (per-step or double-fire);
 *   2. two `turn_end` applications on consecutive turn indices with no
 *      compaction between them (per-turn), which is the expensive case: the
 *      prefix moves on every turn and the cache never re-forms.
 */
export function detectPerTurnFiring(ledger: readonly MaskApplication[]): PerTurnReport {
	const violations: string[] = [];
	// Only a batch that EMITTED drafts can be a prefix move. An ingestion cap truncates
	// before anything is cached, and a batch whose targets a compaction summarised away
	// never reaches the model; counting either would make a long lane look like a
	// violation and hide the shape this arm exists to catch.
	const prefixMoving = new Set<MaskBoundary>(["turn_end", "agent_before_settle", "input"]);
	const sorted = [...ledger]
		.filter((application) => prefixMoving.has(application.boundary) && (application.edits ?? 0) > 0)
		.sort((a, b) => a.at - b.at);
	// Same-turn double fire is a violation per SESSION; two sessions may legitimately sit
	// at the same turn index in one shared ledger.
	const turnSeen = new Map<string, MaskBoundary>();
	for (const application of sorted) {
		if (application.turnIndex === undefined) continue;
		const key = `${application.session ?? "default"}#${application.turnIndex}`;
		const previous = turnSeen.get(key);
		if (previous !== undefined) {
			violations.push(
				`two mask batches in turn ${application.turnIndex} (${previous}, ${application.boundary})`,
			);
			continue;
		}
		turnSeen.set(key, application.boundary);
	}
	// A run where EVERY turn masks is the per-turn failure by definition, even if each
	// individual batch looks profitable: the prefix never re-forms, so the per-turn
	// saving the gate assumed never materialises. Catches a wiring regression that
	// loses the threshold guard, which the consecutive-pair rule below would miss if
	// the batches happened to alternate with compactions.
	const turnsBySession = new Map<string, number[]>();
	for (const application of sorted) {
		if (application.turnIndex === undefined) continue;
		const session = application.session ?? "default";
		const turns = turnsBySession.get(session) ?? [];
		if (!turns.includes(application.turnIndex)) turns.push(application.turnIndex);
		turnsBySession.set(session, turns);
	}
	for (const turns of turnsBySession.values()) {
		if (turns.length < 3) continue;
		const ordered = [...turns].sort((a, b) => a - b);
		const span = ordered[ordered.length - 1]! - ordered[0]! + 1;
		if (ordered.length === span) {
			violations.push(
				`masking fired on ${ordered.length} consecutive turns (${ordered[0]}..${ordered.at(-1)}) with no unmasked turn between`,
			);
		}
	}
	const turnEnds = sorted.filter(
		(application) => application.boundary === "turn_end" && application.turnIndex !== undefined,
	);
	for (let index = 1; index < turnEnds.length; index += 1) {
		const previous = turnEnds[index - 1]!;
		const current = turnEnds[index]!;
		if ((previous.session ?? "default") !== (current.session ?? "default")) continue;
		const consecutive = (current.turnIndex ?? 0) - (previous.turnIndex ?? 0) <= 1;
		if (consecutive && !previous.withCompaction && !current.withCompaction) {
			violations.push(
				`masking fired on consecutive turns ${previous.turnIndex} and ${current.turnIndex} with no compaction between`,
			);
		}
	}
	return { perTurn: violations.length > 0, violations, applications: sorted.length };
}

/**
 * Ingestion-time cap: truncate a tool result ON THE WAY IN, before it ever enters
 * the prefix. This is the only truncation that cannot bust a cache, because the
 * prefix has not been sent yet. Returns null when the result is under the cap.
 */
export function capAtIngestion(
	message: { toolName: string; toolCallId: string; content: unknown },
	capBytes: number,
	spillDir: string,
): {
	content: { type: "text"; text: string }[];
	spillPath: string;
	sha256: string;
	originalBytes: number;
	cappedBytes: number;
} | null {
	if (capBytes <= 0) return null;
	const asResult = message as unknown as ToolResultLike;
	const blocks = contentBlocks(asResult);
	if (blocks.some((block) => block.type !== "text")) return null;
	const text = blocks.map((block) => block.text ?? "").join("");
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= capBytes) return null;
	const sha256 = sha256Bytes(bytes);
	const spillPath = join(spillDir, `${sha256}.txt`);
	const head = bytes.subarray(0, Math.floor(capBytes * 0.7)).toString("utf8");
	const tailBytes = bytes.subarray(bytes.length - Math.floor(capBytes * 0.2)).toString("utf8");
	const stub = `${STUB_MARKER} at ingestion · ${message.toolName} · id=${message.toolCallId} · ${lineCount(text)} lines · ${bytes.length} B · capped at ${capBytes} B · full result: ${spillPath} · sha256 ${shortDigest(sha256)}]\n--- head ---\n${head}\n--- tail ---\n${tailBytes}`;
	return {
		content: [{ type: "text", text: stub }],
		spillPath,
		sha256,
		originalBytes: bytes.length,
		cappedBytes: Buffer.byteLength(stub, "utf8"),
	};
}

/** Write the spill a cap produced. Verifies the digest before writing, like writeSpillFiles. */
export function writeCapSpill(
	capped: { spillPath: string; sha256: string; content: { type: "text"; text: string }[] },
	originalText: string,
): void {
	const bytes = Buffer.from(originalText, "utf8");
	if (sha256Bytes(bytes) !== capped.sha256) return;
	mkdirSync(dirname(capped.spillPath), { recursive: true });
	writeFileSync(capped.spillPath, bytes);
}

/** Resolve the spill directory, keeping it inside the agent dir by default. */
export function resolveSpillDir(agentDir: string, configured: string | null): string {
	if (!configured) return join(agentDir, "pi-auto-compact-spill");
	return isAbsolute(configured) ? configured : join(agentDir, configured);
}
