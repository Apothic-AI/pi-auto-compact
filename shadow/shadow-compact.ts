/**
 * Shadow compaction: run Pi's OWN compaction against a recorded transcript and
 * apply nothing.
 *
 * WHAT IS PRODUCTION CODE HERE
 *   - `prepareCompaction(...)` is the function AgentSession calls before every
 *     compaction (dist/core/agent-session.js imports it from
 *     dist/core/compaction/index.js). It is pure: no session writes.
 *   - `compact(...)` is the function `_runDefaultCompaction` calls. It returns a
 *     CompactionResult; APPLYING it is a separate step
 *     (`SessionManager.appendCompaction`, called by AgentSession only).
 *
 * WHAT IS SUBSTITUTED (declared in every report)
 *   - the summariser model and its stream function,
 *   - the compaction settings (keepRecentTokens / reserveTokens),
 *   - the entry source: a recorded session loaded through SessionManager.open.
 *
 * WHAT IS NOT EXERCISED: threshold triggers, prepareNextTurn timing, extension
 * hooks, abort/retry scheduling, and the live system prompt/tool schema.
 *
 * `prepareCompaction` is not re-exported from the package root, so this module
 * deep-imports the production module by URL. test/shadow-apply-nothing.ts asserts
 * that AgentSession imports from that same module, so the import cannot drift.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai/compat";
import { buildSessionProjection, estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { serialiseRegion } from "./text.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export interface CompactionPreparation {
	firstKeptEntryId: string;
	messagesToSummarize: AgentMessage[];
	turnPrefixMessages: AgentMessage[];
	isSplitTurn: boolean;
	tokensBefore: number;
	previousSummary?: string;
	fileOps: unknown;
	settings: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
}

export interface UsageShape {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
}

export interface CompactionResultShape {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	estimatedTokensAfter?: number;
	usage?: UsageShape;
}

export interface ShadowOptions {
	model: Model<string>;
	/** Bound stream function, e.g. ModelRuntime.streamSimple. */
	streamFn: StreamFn;
	keepRecentTokens: number;
	reserveTokens: number;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	signal?: AbortSignal;
	/** Compute the preparation only: no provider call, no summary. */
	prepareOnly?: boolean;
}

export type StreamFn = (
	model: Model<string>,
	context: unknown,
	options: SimpleStreamOptions,
) => { result(): Promise<unknown> };

export interface ShadowOutcome {
	entries: number;
	entriesByType: Record<string, number>;
	/** The branch entries the preparation was computed from (for post-compaction projection). */
	branch: { type: string; id?: string }[];
	preparation: CompactionPreparation | null;
	preparationError: string | null;
	result: CompactionResultShape | null;
	failure: string | null;
	/** Provider calls the shadow compaction made (a split turn makes two). */
	llmCalls: number;
	/** Serialised message characters sent per call. No prompt content is retained. */
	promptChars: number[];
	/** Estimated tokens of summary + kept tail, using Pi's own projection. */
	tokensAfter: number | null;
	tokensAfterSource: string;
	/** Serialised summary + kept tail, for lenient context recall. */
	contextAfter: string;
	modulePath: string;
}

const COMPACTION_MODULE = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/index.js",
	import.meta.url,
).href;

interface CompactionModule {
	prepareCompaction(
		pathEntries: unknown[],
		settings: { enabled: boolean; reserveTokens: number; keepRecentTokens: number },
	): CompactionPreparation | undefined;
}

let compactionModule: Promise<CompactionModule> | null = null;
function loadCompactionModule(): Promise<CompactionModule> {
	compactionModule ??= import(COMPACTION_MODULE) as unknown as Promise<CompactionModule>;
	return compactionModule;
}

export const COMPACTION_MODULE_PATH = COMPACTION_MODULE;

export function sha256File(path: string): string {
	const hash = createHash("sha256");
	hash.update(readFileSync(path));
	return hash.digest("hex");
}

/**
 * Post-compaction context, measured with Pi's own projection: append a synthetic
 * compaction entry IN MEMORY and project it. Nothing is written to the session.
 */
export function projectAfterCompaction(
	branch: { type: string; id?: string }[],
	result: CompactionResultShape,
): { tokens: number | null; context: string; source: string } {
	const last = branch[branch.length - 1];
	const synthetic = {
		type: "compaction",
		id: "shadow-projection-entry",
		parentId: last?.id ?? null,
		timestamp: new Date().toISOString(),
		summary: result.summary,
		firstKeptEntryId: result.firstKeptEntryId,
		tokensBefore: result.tokensBefore,
		fromHook: true,
	};
	try {
		const projection = buildSessionProjection([...(branch as never[]), synthetic as never]) as {
			messages: unknown[];
		};
		const tokens = projection.messages.reduce(
			(sum: number, message: unknown) => sum + estimateTokens(message as never),
			0,
		);
		const context = projection.messages
			.map((message) => serialiseRegion([message as never]))
			.filter((part) => part.length > 0)
			.join("\n");
		return { tokens, context, source: "buildSessionProjection(summary + kept tail)" };
	} catch (error) {
		return {
			tokens: null,
			context: result.summary,
			source: `projection failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export function countEntriesByType(entries: { type: string }[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const entry of entries) out[entry.type] = (out[entry.type] ?? 0) + 1;
	return out;
}

function contextChars(context: unknown): number {
	const messages = (context as { messages?: { content?: unknown }[] }).messages ?? [];
	return messages.reduce((total: number, message) => {
		const content = message.content;
		if (typeof content === "string") return total + content.length;
		if (!Array.isArray(content)) return total;
		const inner = content.reduce((sum: number, block: unknown) => {
			const text = (block as { text?: unknown }).text;
			return sum + (typeof text === "string" ? text.length : 0);
		}, 0);
		return total + inner;
	}, 0);
}

/**
 * Run Pi's compaction on a recorded session and apply nothing.
 * The caller must compare the session file digest and entry count before/after.
 */
export async function shadowCompact(transcriptPath: string, options: ShadowOptions): Promise<ShadowOutcome> {
	const sessionManager = SessionManager.open(transcriptPath);
	const branch = sessionManager.getBranch() as { type: string }[];
	const entriesByType = countEntriesByType(branch);
	const { prepareCompaction } = await loadCompactionModule();

	let preparation: CompactionPreparation | null = null;
	let preparationError: string | null = null;
	try {
		preparation =
			prepareCompaction(branch, {
				enabled: true,
				reserveTokens: options.reserveTokens,
				keepRecentTokens: options.keepRecentTokens,
			}) ?? null;
	} catch (error) {
		preparationError = error instanceof Error ? error.message : String(error);
	}

	if (!preparation) {
		return {
			entries: branch.length,
			entriesByType,
			branch,
			preparation: null,
			preparationError,
			result: null,
			failure: preparationError
				? `prepareCompaction threw: ${preparationError}`
				: "Nothing to compact: no valid cut point (the kept tail already exceeds the region)",
			llmCalls: 0,
			promptChars: [],
			tokensAfter: null,
			tokensAfterSource: "no preparation",
			contextAfter: "",
			modulePath: COMPACTION_MODULE,
		};
	}

	if (options.prepareOnly) {
		return {
			entries: branch.length,
			entriesByType,
			branch,
			preparation,
			preparationError,
			result: null,
			failure: null,
			llmCalls: 0,
			promptChars: [],
			tokensAfter: null,
			tokensAfterSource: "prepare-only run",
			contextAfter: "",
			modulePath: COMPACTION_MODULE,
		};
	}

	const promptChars: number[] = [];
	let llmCalls = 0;
	const countingStream: StreamFn = (model, context, streamOptions) => {
		llmCalls += 1;
		promptChars.push(contextChars(context));
		return options.streamFn(model, context, streamOptions);
	};

	const { compact } = await import("@earendil-works/pi-coding-agent");
	try {
		const result = (await compact(
			preparation as never,
			options.model as never,
			undefined,
			undefined,
			undefined,
			options.signal,
			options.thinkingLevel as never,
			countingStream as never,
			undefined,
			undefined,
			undefined,
			undefined,
		)) as unknown as CompactionResultShape;
		const after = projectAfterCompaction(branch, result);
		return {
			entries: branch.length,
			entriesByType,
			branch,
			preparation,
			preparationError,
			result,
			failure: null,
			llmCalls,
			promptChars,
			tokensAfter: after.tokens,
			tokensAfterSource: after.source,
			contextAfter: after.context,
			modulePath: COMPACTION_MODULE,
		};
	} catch (error) {
		return {
			entries: branch.length,
			entriesByType,
			branch,
			preparation,
			preparationError,
			result: null,
			failure: error instanceof Error ? error.message : String(error),
			llmCalls,
			promptChars,
			tokensAfter: null,
			tokensAfterSource: "compaction failed",
			contextAfter: "",
			modulePath: COMPACTION_MODULE,
		};
	}
}
