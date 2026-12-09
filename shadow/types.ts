/**
 * Shared types for the shadow-compaction measurement harness.
 *
 * Everything here is measurement only: no type in this file is ever handed to
 * Pi's session manager for application.
 */

export type Determinism = "deterministic" | "agent-judged";

export type AnchorCategory =
	| "bead"
	| "sha"
	| "branch"
	| "path"
	| "port"
	| "number"
	| "url";

export interface Anchor {
	category: AnchorCategory;
	value: string;
	/** Occurrences in the summariser-visible region text. */
	count: number;
	/** Character offset of the first occurrence. */
	first: number;
	/** Character offset of the last occurrence. */
	last: number;
}

export interface AnchorRecall {
	category: AnchorCategory;
	total: number;
	present: number;
	/** Misses where a same-category near-miss value is present (plausible-but-wrong). */
	corrupted: number;
	missed: string[];
	corruptedValues: { expected: string; found: string }[];
}

export interface ExactValueMetric {
	determinism: Determinism;
	/** Anchor population: distinct exact values in the compacted region. */
	population: number;
	unit: "anchors";
	recall_summary: number | null;
	recall_context: number | null;
	corrupted_total: number;
	categories: AnchorRecall[];
	/** Which error this metric favours. Part of the metric, not a footnote. */
	error_direction: string;
	note: string;
}

export interface RecurringMetric {
	determinism: Determinism;
	recurrence_threshold: number;
	recurring_population: number;
	recurring_recall_summary: number | null;
	oneshot_population: number;
	oneshot_recall_summary: number | null;
	delta: number | null;
	error_direction: string;
	note: string;
}

export interface ConstraintRecord {
	index: number;
	text: string;
	marker: string;
	anchors: Anchor[];
	terms: string[];
}

export interface ConstraintSurvival {
	constraint: ConstraintRecord;
	lexical_score: number;
	marker_present: boolean;
	/** The single summary sentence that carried the rule, or null when none did. */
	matched_sentence: string | null;
	/** The matched sentence softened a strong-modal rule. */
	weakened: boolean;
	/** The weakening word found, for auditing. */
	weakening_evidence: string | null;
	anchors_total: number;
	anchors_present: number;
	survived: boolean;
}

export interface ConstraintMetric {
	determinism: Determinism;
	/** Constraint population: normative sentences in user-role messages of the region. */
	population: number;
	unit: "constraints";
	survival_rate: number | null;
	median_lexical: number | null;
	p25_lexical: number | null;
	exact_anchor_population: number;
	exact_anchor_recall: number | null;
	/** Constraints whose matched sentence softened a strong-modal rule. */
	weakened_count: number;
	/** Which error this metric favours. Part of the metric, not a footnote. */
	error_direction: string;
	details: ConstraintSurvival[];
	note: string;
}

export type SupersessionKind = "kv" | "flag" | "json" | "keyed";

export interface SupersessionChain {
	slot: string;
	kind: SupersessionKind;
	/** Distinct values in first-appearance order; the last is the active value. */
	values: string[];
	first: number;
	last: number;
}

export interface SupersessionScore {
	chain: SupersessionChain;
	active_present: boolean;
	superseded_resurrected: string[];
	superseded_marked: string[];
	superseded_absent: string[];
}

export interface SupersessionMetric {
	determinism: Determinism;
	/** Chain population: slots that took >= 2 distinct values inside the region. */
	population: number;
	unit: "chains";
	active_present_rate: number | null;
	resurrection_rate: number | null;
	multihop_population: number;
	multihop_active_present_rate: number | null;
	multihop_resurrection_rate: number | null;
	error_direction: string;
	details: SupersessionScore[];
	note: string;
}

export interface ContinuationProbe {
	id: string;
	anchor: Anchor;
	/** Line context with the exact value redacted. */
	prompt: string;
	expected: string;
}

export interface ContinuationAnswer {
	probe: ContinuationProbe;
	full_answer: string;
	compacted_answer: string;
	full_correct: boolean;
	compacted_correct: boolean;
}

export interface ContinuationMetric {
	determinism: Determinism;
	probes: number;
	unit: "probes";
	full_arm_exact: number | null;
	compacted_arm_exact: number | null;
	both: number;
	full_only: number;
	compacted_only: number;
	neither: number;
	/** Probes where at least one arm produced an answer. Below `probes` means missing data. */
	answered_probes: number;
	/** Provider-level failures seen while retrying, with the hop that failed. */
	attempt_failures: string[];
	/** Every continuation call attempted, including retries across hops. */
	attempts_total: number;
	/** Calls that produced no usable reply. */
	attempts_refused: number;
	/** Input characters of the prompt at the first refusal, null if none failed. */
	first_refusal_input_chars: number | null;
	/** Exact provider/transport text of each refusal. */
	refusal_texts: string[];
	error_direction: string;
	answers: ContinuationAnswer[];
	note: string;
}

export interface UsageSample {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
}

export interface CostMetric {
	determinism: Determinism;
	prices_source: string | null;
	tokens_before: number | null;
	tokens_after: number | null;
	tokens_reclaimed: number | null;
	summary_tokens: number | null;
	summarisation_usage: UsageSample | null;
	/** Provider-reported cache hit for the summarisation call itself. */
	summarisation_cache_hit: number | null;
	/** Extra spend caused by breaking the prompt-prefix cache, in price units. */
	prefix_bust_cost: number | null;
	summarisation_cost: number | null;
	/** Turns after compaction before the combined cost beats no compaction. */
	amortisation_turns: number | null;
	error_direction: string;
	note: string;
}

export interface ShadowReport {
	schema: 1;
	generated_utc: string;
	harness: {
		version: string;
		applies_nothing_proof: AppliesNothingProof;
		stand_in_disclosures: string[];
	};
	summariser: { provider: string; model: string; thinking: string } | null;
	transcripts: TranscriptReport[];
	aggregate: {
		transcripts: number;
		exact_value: ExactValueMetric;
		recurring: RecurringMetric;
		constraints: ConstraintMetric;
		continuation: ContinuationMetric | null;
		cost: CostMetric;
		supersession: SupersessionMetric;
	};
}

export interface AppliesNothingProof {
	/** sha256 of the transcript file before and after the shadow run. */
	before: string;
	after: string;
	entries_before: number;
	entries_after: number;
	unchanged: boolean;
}

export interface TranscriptReport {
	path: string;
	sha256_before: string;
	sha256_after: string;
	entries: number;
	entries_by_type: Record<string, number>;
	preparation: {
		tokens_before: number;
		messages_to_summarize: number;
		turn_prefix_messages: number;
		is_split_turn: boolean;
		first_kept_entry_id: string;
		previous_summary_chars: number;
		keep_recent_tokens: number;
		reserve_tokens: number;
	} | null;
	summary_chars: number | null;
	summary_sha256: string | null;
	summary_failure: string | null;
	/** Why paired continuation was not measured for this transcript, if it failed. */
	continuation_failure: string | null;
	/** Provider hop that produced the summary (primary or a configured fallback). */
	summariser_hop: string | null;
	/** One entry per failed attempt before success, with the provider's own message. */
	attempt_errors: string[];
	region_chars: number;
	metrics: {
		exact_value: ExactValueMetric | null;
		recurring: RecurringMetric | null;
		constraints: ConstraintMetric | null;
		supersession: SupersessionMetric | null;
		cost: CostMetric | null;
		continuation: ContinuationMetric | null;
	};
}
