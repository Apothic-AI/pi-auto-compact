/**
 * Types for the Phase 3 curator: a cache-identical summarisation request, a
 * background-prepared candidate, and the measurement/config surface around it.
 *
 * Nothing here calls a model or touches a session. The extension owns the wiring;
 * these modules stay pure so every acceptance arm can be exercised by a fixture.
 */

/**
 * Which model produces a checkpoint.
 *
 * "lane" is the model the conversation already uses (the cheapest configuration
 * unless the measurement says otherwise). "aux" is a separately configured
 * provider/model/reasoning triple — config-generic by design: no code here
 * branches on a model name or family.
 */
export type SummariserMode = "lane" | "aux";

export interface AuxSummariserConfig {
	provider: string;
	model: string;
	/** Reasoning level for the aux model, or null to use the lane's level. */
	reasoning: string | null;
}

export interface SummariserConfig {
	mode: SummariserMode;
	aux: AuxSummariserConfig | null;
	/** Output cap for one summary call. 0 means the model's own maxTokens. */
	maxSummaryTokens: number;
	/**
	 * Send `toolChoice: "none"` on the summary request. Tool declarations stay in
	 * the prefix (identical to the lane request); this only denies execution.
	 */
	toolChoiceNone: boolean;
	/** Tokens kept free in a smaller aux window; used by the trigger cap. */
	windowHeadroomTokens: number;
}

export const DEFAULT_SUMMARISER_CONFIG: SummariserConfig = {
	mode: "lane",
	aux: null,
	maxSummaryTokens: 4096,
	toolChoiceNone: true,
	windowHeadroomTokens: 2048,
};

export interface PrepareAheadConfig {
	/** Opt-in until Phase 6 rolls the curator out. */
	enabled: boolean;
	/** Start a candidate when usage is this many percentage points below the trigger. */
	marginPercent: number;
	/** Explicit budget: stop preparing after this many discarded candidates. */
	maxDiscarded: number;
	/** Do not prepare more often than this many turns. */
	minTurnsBetweenPrepares: number;
	/** A candidate older than this is discarded unread (a stale summary is not free). */
	maxCandidateAgeMs: number;
	/** Bound a background summary call; the lane's own signal must not be used. */
	timeoutMs: number;
}

export const DEFAULT_PREPARE_AHEAD_CONFIG: PrepareAheadConfig = {
	enabled: false,
	marginPercent: 4,
	maxDiscarded: 4,
	minTurnsBetweenPrepares: 2,
	maxCandidateAgeMs: 60 * 60 * 1000,
	timeoutMs: 180_000,
};

/**
 * Cost of one summary call, normalised so provider-less fixtures and real
 * provider usage produce the same shape. `costUsd` is the provider-reported
 * cost when one exists (`billed`/`catalog`); a measurement harness may price
 * a zero-reporting provider from a sheet and label it `sheet`. Zero with
 * source `none` means unpriced, never free; token counts are always measured.
 */
export interface SummaryUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costUsd: number;
	costSource: "billed" | "catalog" | "sheet" | "none";
}

export const EMPTY_SUMMARY_USAGE: SummaryUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	costUsd: 0,
	costSource: "none",
};

export interface EntrySnapshot {
	id: string;
	digest: string;
}

/** One prepared-but-not-yet-spliced summary, with everything validity needs. */
export interface PreparedCandidate {
	id: number;
	preparedAtMs: number;
	generation: number;
	modelKey: string;
	promptVersion: string;
	authFingerprint: string | null;
	/** Digest of the exact live request prefix this summary was produced from. */
	prefixDigest: string;
	prefixMessages: number;
	estimatedRequestTokens: number;
	/** Entries this summary covers, in order, with content digests. */
	region: EntrySnapshot[];
	regionMessages: readonly unknown[];
	firstKeptEntryId: string;
	firstKeptDigest: string;
	tokensBefore: number;
	summary: string;
	usage: SummaryUsage;
	/** The provider's own Usage object, when one exists, for the compaction entry. */
	rawUsage?: unknown;
	fileOps: { readFiles: string[]; modifiedFiles: string[] };
	calls: number;
	durationMs: number;
}

export type InvalidationReason =
	| "candidate-missing"
	| "age"
	| "session-generation"
	| "model"
	| "prompt-version"
	| "auth"
	| "prefix"
	| "uid-coverage"
	| "cut-point";

export interface ValidityResult {
	valid: boolean;
	reasons: InvalidationReason[];
	details: string[];
}

export interface PrepareAheadStats {
	enabled: boolean;
	active: { id: number; ageMs: number; estimatedRequestTokens: number } | null;
	inFlight: boolean;
	prepared: number;
	spliced: number;
	discarded: number;
	failed: number;
	/** Every successfully produced candidate's cost, whether used or wasted. */
	preparedCostUsd: number;
	usedCostUsd: number;
	discardedCostUsd: number;
	discardedInputTokens: number;
	discardedCachedTokens: number;
	discardedOutputTokens: number;
	discardedByReason: Record<string, number>;
	/** Fraction of prepared-call cost that was thrown away. */
	wastedFraction: number | null;
	/** Discarded / (spliced + discarded), when a decision has been made at all. */
	discardRate: number | null;
	budgetExhausted: boolean;
	/** Aux window too small for a call; the lane model was used instead. */
	windowFallbacks: number;
	/** No middle record is ever sampled or dropped: coverage is 1 by construction. */
	coverage: number;
}

export type PrepareAheadEvent =
	| "prepared"
	| "spliced"
	| "discarded"
	| "failed"
	| "budget-exhausted"
	| "window-fallback";

export interface PrepareAheadLogRecord {
	at: number;
	event: PrepareAheadEvent;
	candidateId?: number;
	reasons?: string[];
	usage?: SummaryUsage;
	discardedCostUsd?: number;
	detail?: string;
}
