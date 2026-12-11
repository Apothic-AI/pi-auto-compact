/**
 * One cache-identical summarisation call, plus the provider/model helpers the
 * extension and the measurement use.
 *
 * The call sends the live prefix unchanged and appends one instruction. It
 * deliberately leaves `cacheRetention` unset: Pi's own compaction forces
 * `"none"` there, which is one of the two shapes item 13 rules out.
 */
import type { AssistantMessage, Message, Model, ModelThinkingLevel, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai/compat";

/** Pi's lane level can be "off"; the provider-facing reasoning option cannot. */
export type LaneThinkingLevel = ModelThinkingLevel | "off";
import {
	buildSummaryMessages,
	estimateRequestTokens,
	type CacheIdenticalPrefix,
	SUMMARY_PROMPT_VERSION,
} from "./request.ts";
import { EMPTY_SUMMARY_USAGE, type SummaryUsage } from "./types.ts";

/** Structural subset of Pi's `AssistantMessageEventStream`; fixtures can satisfy it. */
export interface StreamResult {
	result(): Promise<AssistantMessage>;
}

export type StreamSimpleFn = (
	model: Model<any>,
	context: { messages: Message[] },
	options?: SimpleStreamOptions,
) => StreamResult;

export interface SummariserDeps {
	streamSimple: StreamSimpleFn;
}

export interface SummariseInput {
	prefix: CacheIdenticalPrefix;
	instruction: string;
	model: Model<any>;
	thinkingLevel?: LaneThinkingLevel;
	signal?: AbortSignal;
	/** 0 means the model's own maxTokens. */
	maxSummaryTokens: number;
	toolChoiceNone: boolean;
	promptVersion?: string;
}

export interface SummaryOutcome {
	text: string;
	usage: SummaryUsage;
	/** The provider's own usage object, when present, for a compaction entry. */
	rawUsage?: Usage;
	cachedTokens: number;
	promptTokens: number;
	cacheHitRate: number | null;
	estimatedRequestTokens: number;
	modelKey: string;
	promptVersion: string;
	requestMessages: number;
	durationMs: number;
	toolChoiceNone: boolean;
}

export function modelKeyOf(model: Model<any>, thinkingLevel?: LaneThinkingLevel): string {
	return `${model.provider}/${model.id}@${thinkingLevel ?? "default"}`;
}

function nonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Normalise provider usage; never invent a cost the provider did not report. */
export function summaryUsageOf(usage: Usage | undefined): SummaryUsage {
	if (!usage) return { ...EMPTY_SUMMARY_USAGE };
	const cost = (usage as { cost?: { total?: number; billed?: boolean } }).cost;
	const costUsd = nonNegative(cost?.total);
	const costSource: SummaryUsage["costSource"] = costUsd > 0 ? (cost?.billed === true ? "billed" : "catalog") : "none";
	const raw = usage as Partial<Usage>;
	const input = nonNegative(raw.input);
	const output = nonNegative(raw.output);
	const cacheRead = nonNegative(raw.cacheRead);
	const cacheWrite = nonNegative(raw.cacheWrite);
	const totalTokens = nonNegative(raw.totalTokens) || input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, totalTokens, costUsd, costSource };
}

export function combineSummaryUsage(left: SummaryUsage, right: SummaryUsage): SummaryUsage {
	const costUsd = left.costUsd + right.costUsd;
	const costSource: SummaryUsage["costSource"] =
		left.costSource === "billed" || right.costSource === "billed"
			? "billed"
			: left.costSource === "catalog" || right.costSource === "catalog"
				? "catalog"
				: left.costSource === "sheet" || right.costSource === "sheet"
					? "sheet"
					: "none";
	return {
		input: left.input + right.input,
		output: left.output + right.output,
		cacheRead: left.cacheRead + right.cacheRead,
		cacheWrite: left.cacheWrite + right.cacheWrite,
		totalTokens: left.totalTokens + right.totalTokens,
		costUsd,
		costSource,
	};
}

/** Sum two provider usage objects for a split-turn checkpoint (two calls). */
export function combineRawUsage(left: Usage | undefined, right: Usage | undefined): Usage | undefined {
	if (!left) return right;
	if (!right) return left;
	const cost = (usage: Usage): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; billed?: boolean } =>
		(usage as { cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; billed?: boolean } }).cost;
	const lc = cost(left);
	const rc = cost(right);
	return {
		...left,
		input: left.input + right.input,
		output: left.output + right.output,
		cacheRead: left.cacheRead + right.cacheRead,
		cacheWrite: left.cacheWrite + right.cacheWrite,
		totalTokens: left.totalTokens + right.totalTokens,
		cost: {
			input: lc.input + rc.input,
			output: lc.output + rc.output,
			cacheRead: lc.cacheRead + rc.cacheRead,
			cacheWrite: lc.cacheWrite + rc.cacheWrite,
			total: lc.total + rc.total,
			...(lc.billed === true || rc.billed === true ? { billed: true } : {}),
		},
	};
}

/** Why a response must not become a checkpoint. Returns null when it may. */
export function summaryFailure(response: AssistantMessage): string | null {
	const stop = String(response.stopReason ?? "");
	if (stop === "length") {
		return "summary was truncated by max_tokens (length stop); partial text must not become a checkpoint";
	}
	if (stop === "error" || stop === "aborted") {
		return `summary call ended with stopReason=${stop}${response.errorMessage ? `: ${response.errorMessage}` : ""}`;
	}
	if (response.errorMessage) return `summary call failed: ${response.errorMessage}`;
	const toolCalls = response.content.filter((block) => block.type === "toolCall");
	if (toolCalls.length > 0) {
		const names = toolCalls.map((block) => (block.type === "toolCall" ? block.name : "?")).join(", ");
		return `summary response attempted ${toolCalls.length} tool call(s) (${names}); tools are present but denied at execution`;
	}
	return null;
}

function textOf(response: AssistantMessage): string {
	return response.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("")
		.trim();
}

/**
 * Send the live prefix plus the instruction and return the summary text.
 *
 * Throws on any response that cannot safely become a checkpoint: a tool call, a
 * length stop, an error, or empty text. The caller degrades to a synchronous
 * summary; a candidate that is not trustworthy is never spliced.
 */
export async function summariseCacheIdentical(
	deps: SummariserDeps,
	input: SummariseInput,
): Promise<SummaryOutcome> {
	const started = Date.now();
	const messages = buildSummaryMessages(input.prefix, input.instruction);
	const options: SimpleStreamOptions = {};
	if (input.signal) options.signal = input.signal;
	// The measurement found reasoning_effort maps into cache buckets: changing
	// level changes bucket and misses the prefix. Use the lane's exact level.
	if (input.model.reasoning && input.thinkingLevel && input.thinkingLevel !== "off") {
		options.reasoning = input.thinkingLevel;
	}
	const wanted = input.maxSummaryTokens > 0 ? input.maxSummaryTokens : input.model.maxTokens;
	options.maxTokens = Math.max(1, Math.min(wanted, input.model.maxTokens));
	// Tools are present in the prefix (the system message declares them). This is
	// the execution denial; it does not alter the prefix.
	if (input.toolChoiceNone) options.toolChoice = "none";
	// INTENTIONAL: no cacheRetention here. Default retention is what makes the
	// shared prefix a cache READ rather than a fresh write.

	const response = await deps.streamSimple(input.model, { messages }, options).result();
	const failure = summaryFailure(response);
	if (failure) throw new Error(failure);
	const text = textOf(response);
	if (text.length === 0) throw new Error("summary response contained no text");

	const usage = summaryUsageOf(response.usage);
	const promptTokens = usage.input + usage.cacheRead;
	return {
		text,
		usage,
		rawUsage: response.usage,
		cachedTokens: usage.cacheRead,
		promptTokens,
		cacheHitRate: promptTokens > 0 ? usage.cacheRead / promptTokens : null,
		estimatedRequestTokens: estimateRequestTokens(messages),
		modelKey: modelKeyOf(input.model, input.thinkingLevel),
		promptVersion: input.promptVersion ?? SUMMARY_PROMPT_VERSION,
		requestMessages: messages.length,
		durationMs: Date.now() - started,
		toolChoiceNone: input.toolChoiceNone,
	};
}

export interface ModelChoice {
	model: Model<any>;
	thinkingLevel: LaneThinkingLevel | undefined;
	/** True when the configured aux model could not hold the request and the lane was used. */
	windowFallback: boolean;
	reason: string | null;
}

/**
 * Pick the summariser model for one call.
 *
 * AUX FEASIBILITY: if the estimated request does not fit the aux window, fall back
 * to the lane model for THIS call and report it. Never sample or drop middle records
 * to make a window fit; coverage stays 1.
 */
export function chooseSummariserModel(input: {
	laneModel: Model<any>;
	laneThinkingLevel: LaneThinkingLevel | undefined;
	mode: "lane" | "aux";
	auxModel: Model<any> | null;
	auxReasoning: LaneThinkingLevel | undefined;
	estimatedRequestTokens: number;
	headroomTokens: number;
}): ModelChoice {
	const lane: ModelChoice = {
		model: input.laneModel,
		thinkingLevel: input.laneThinkingLevel,
		windowFallback: false,
		reason: null,
	};
	if (input.mode !== "aux" || !input.auxModel) return lane;
	const window = input.auxModel.contextWindow;
	const needed = input.estimatedRequestTokens + Math.max(0, input.headroomTokens);
	if (!Number.isFinite(window) || window <= 0) {
		return { ...lane, windowFallback: true, reason: "aux context window unavailable" };
	}
	if (needed > window) {
		return {
			...lane,
			windowFallback: true,
			reason: `request ~${input.estimatedRequestTokens} tokens + ${input.headroomTokens} headroom exceeds aux window ${window}`,
		};
	}
	return {
		model: input.auxModel,
		thinkingLevel: input.auxReasoning ?? input.laneThinkingLevel,
		windowFallback: false,
		reason: null,
	};
}
