/**
 * Trigger arithmetic (Phase 4, item 17).
 *
 * The effective trigger is `min(percentage, absolute token cap)`: on a ~1M-token
 * window a percentage-only rule drifts to an absolute size nobody chose (40% is
 * 400k tokens of largely-dead history summarised at full price), while on a
 * small window a large absolute cap must never raise the trigger above the
 * configured percentage. The smaller bound always wins.
 *
 * OVERHEAD-AWARE FLOOR. The fixed load every request carries — system prompt,
 * tool declarations, standing instructions — is paid again after every
 * compaction. If the trigger sat below `overhead + minBody`, the post-compaction
 * context (overhead + summary + kept tail) would already exceed the trigger and
 * the next turn would compact again: refill was inevitable by construction, and
 * the lane thrashes. The floor raises the trigger to at least overhead plus a
 * minimum useful body, so a compaction always buys a usable runway.
 *
 * USAGE ANCHOR. `providerTokens` is the provider-reported context size (Pi's
 * `getContextUsage()`). When provider evidence exists, a heuristic estimate
 * alone never triggers (configurable): an estimate decides only the input
 * preflight projection, where the anchor is still the provider number and the
 * estimate is the one new prompt being added.
 *
 * BODY-AFTER-PREFIX GROWTH. `prefixTokens` is the size of the fixed prefix
 * (system + tools, or the context at the last compaction). Growth after that
 * prefix is the body actually worth compacting; `minGrowthTokens` refuses to
 * fire on a context that barely grew past its own prefix.
 *
 * TIMING. `classifyCompactionTiming` prefers post-turn, task-boundary, idle and
 * cache-edge moments when pressure allows, and reserves "now" for hard pressure
 * (near the window edge, or well past the trigger). Per-model percentages stay
 * CONFIG (the extension's `modelThresholds`); nothing here knows a model name.
 */

export interface TriggerConfig {
	/** Opt-in until Phase 6: unset means the percentage rule of earlier phases, untouched. */
	enabled: boolean;
	/** Absolute token cap on the trigger. 0 = unset (percentage only). */
	absoluteCapTokens: number;
	/** Fixed system + tools + standing-instructions cost, when not measured live. */
	overheadTokens: number;
	/** Minimum useful body above the overhead; the floor is overhead + this. */
	minBodyTokens: number;
	/** Refuse to fire until the body after the prefix grew past this many tokens. 0 = off. */
	minGrowthTokens: number;
	/** Refuse a heuristic-only trigger when provider-reported usage is the anchor. */
	requireProviderUsage: boolean;
}

export const DEFAULT_TRIGGER_CONFIG: TriggerConfig = {
	enabled: false,
	absoluteCapTokens: 0,
	overheadTokens: 0,
	minBodyTokens: 8_000,
	minGrowthTokens: 0,
	requireProviderUsage: true,
};

export interface TriggerInput {
	/** Configured effective percentage (already resolved per-model by the caller). */
	percent: number;
	contextWindow: number;
	/** Provider-reported tokens, when Pi has reported them. */
	providerTokens?: number | null;
	/** Heuristic estimate of the tokens a decision should be made on (e.g. projected input). */
	estimatedTokens?: number | null;
	/** Decision tokens. Defaults to providerTokens, then estimatedTokens. */
	currentTokens?: number | null;
	absoluteCapTokens?: number;
	overheadTokens?: number;
	minBodyTokens?: number;
	/** Size of the fixed prefix (system + tools) the body grows after. */
	prefixTokens?: number | null;
	minGrowthTokens?: number;
	requireProviderUsage?: boolean;
}

export interface TriggerEvaluation {
	shouldTrigger: boolean;
	triggerTokens: number;
	percentTokens: number;
	absoluteCapTokens: number;
	absoluteCapActive: boolean;
	floorTokens: number;
	floorActive: boolean;
	/** The provider anchor actually used, or null when no provider evidence exists. */
	providerTokens: number | null;
	tokenSource: "provider" | "estimate" | "none";
	bodyAfterPrefixTokens: number | null;
	growthGateActive: boolean;
	reason: string;
}

function nonNegative(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function evaluateTrigger(input: TriggerInput): TriggerEvaluation {
	const window = Math.max(0, Math.floor(nonNegative(input.contextWindow)));
	const percent = typeof input.percent === "number" && Number.isFinite(input.percent) ? input.percent : 0;
	const percentTokens = window > 0 ? Math.min(window, Math.max(0, Math.floor((window * percent) / 100))) : 0;
	const absoluteCap = Math.floor(nonNegative(input.absoluteCapTokens));
	const absoluteCapActive = absoluteCap > 0 && absoluteCap < percentTokens;
	const candidate = absoluteCap > 0 ? Math.min(percentTokens, absoluteCap) : percentTokens;
	const floorTokens = Math.floor(nonNegative(input.overheadTokens)) + Math.floor(nonNegative(input.minBodyTokens));
	const floorActive = floorTokens > candidate;
	const triggerTokens = window > 0 ? Math.min(window, Math.max(candidate, floorTokens)) : candidate;

	const providerTokens =
		typeof input.providerTokens === "number" && Number.isFinite(input.providerTokens) && input.providerTokens >= 0
			? input.providerTokens
			: null;
	const estimatedTokens =
		typeof input.estimatedTokens === "number" && Number.isFinite(input.estimatedTokens) && input.estimatedTokens >= 0
			? input.estimatedTokens
			: null;
	const current =
		input.currentTokens !== undefined && input.currentTokens !== null
			? input.currentTokens
			: (providerTokens ?? estimatedTokens);
	const tokenSource: TriggerEvaluation["tokenSource"] =
		providerTokens !== null ? "provider" : estimatedTokens !== null ? "estimate" : "none";

	let bodyAfterPrefixTokens: number | null = null;
	if (
		typeof input.prefixTokens === "number" &&
		Number.isFinite(input.prefixTokens) &&
		current !== null &&
		current !== undefined
	) {
		bodyAfterPrefixTokens = Math.max(0, Math.floor(current - input.prefixTokens));
	}
	const minGrowth = Math.floor(nonNegative(input.minGrowthTokens));
	const growthGateActive =
		minGrowth > 0 && bodyAfterPrefixTokens !== null && bodyAfterPrefixTokens < minGrowth;

	const base = {
		triggerTokens,
		percentTokens,
		absoluteCapTokens: absoluteCap,
		absoluteCapActive,
		floorTokens,
		floorActive,
		providerTokens,
		tokenSource,
		bodyAfterPrefixTokens,
		growthGateActive,
	};

	if (window <= 0) {
		return { ...base, shouldTrigger: false, reason: "no context window; cannot evaluate a trigger" };
	}
	if (current === null || current === undefined) {
		return {
			...base,
			shouldTrigger: false,
			reason: "no token evidence (provider usage unavailable and no estimate supplied)",
		};
	}
	if (input.requireProviderUsage && providerTokens === null && estimatedTokens !== null) {
		return {
			...base,
			shouldTrigger: false,
			reason: "heuristic-only estimate refused: provider-reported usage is the anchor",
		};
	}
	if (growthGateActive) {
		return {
			...base,
			shouldTrigger: false,
			reason: `body after prefix ${bodyAfterPrefixTokens} tokens is below the ${minGrowth}-token growth floor`,
		};
	}
	const parts: string[] = [];
	if (absoluteCapActive) parts.push(`absolute cap ${absoluteCap} below ${percent}% (${percentTokens})`);
	if (floorActive) parts.push(`overhead floor ${floorTokens} (overhead + min body) above ${candidate}`);
	if (current >= triggerTokens) {
		return {
			...base,
			shouldTrigger: true,
			reason: parts.length > 0 ? parts.join("; ") : `${percent}% of ${window} = ${percentTokens} tokens`,
		};
	}
	return {
		...base,
		shouldTrigger: false,
		reason: `${Math.floor(current)} < trigger ${triggerTokens} tokens`,
	};
}

export type CompactionTiming = "now" | "post-turn" | "task-boundary" | "idle" | "defer";

export interface CompactionTimingInput {
	currentTokens: number;
	triggerTokens: number;
	contextWindow: number;
	completed: boolean;
	willContinue: boolean;
	atTaskBoundary?: boolean;
	idle?: boolean;
	/** Fraction of the window that counts as hard pressure. Default 0.95. */
	hardWindowFraction?: number;
	/** Multiple of the trigger that counts as hard pressure. Default 1.5. */
	hardTriggerMultiple?: number;
}

export interface CompactionTimingVerdict {
	timing: CompactionTiming;
	reason: string;
}

/**
 * Prefer calm boundaries when pressure allows: a post-turn or task-boundary
 * compaction still splices between completed batches, while an idle one costs
 * no latency at all. Only hard pressure (near the window edge, or far past the
 * trigger) earns "now".
 */
export function classifyCompactionTiming(input: CompactionTimingInput): CompactionTimingVerdict {
	if (!input.completed) return { timing: "defer", reason: "turn outcome is not completed; never compact mid-flight" };
	const hardFraction = input.hardWindowFraction ?? 0.95;
	const hardMultiple = input.hardTriggerMultiple ?? 1.5;
	if (input.contextWindow > 0 && input.currentTokens >= input.contextWindow * hardFraction) {
		return {
			timing: "now",
			reason: `hard pressure: ${Math.floor(input.currentTokens)} tokens is at or past ${(hardFraction * 100).toFixed(0)}% of the window`,
		};
	}
	if (input.triggerTokens > 0 && input.currentTokens >= input.triggerTokens * hardMultiple) {
		return { timing: "now", reason: `hard pressure: past ${hardMultiple.toFixed(1)}x the trigger` };
	}
	if (input.willContinue) return { timing: "post-turn", reason: "run continues; compact at this completed turn boundary" };
	if (input.atTaskBoundary) return { timing: "task-boundary", reason: "task boundary reached before the next prompt" };
	if (input.idle) return { timing: "idle", reason: "lane is idle; compacting now costs no latency" };
	return { timing: "defer", reason: "no boundary yet; wait for post-turn, task-boundary or idle" };
}
