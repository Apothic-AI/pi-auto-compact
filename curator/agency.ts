/**
 * Tiered agency (Phase 5, item 22): a meter, a lever, and a fire/suppress rubric.
 *
 * The METER is provider-reported tokens against the configured trigger. The
 * LEVER is the summariser tier the compaction runs at when it fires ("lane",
 * "aux", or the rk68 "configured" summariser) — a config-generic choice, never
 * a model name. The RUBRIC decides fire vs suppress:
 *
 * - FIRE at a calm boundary: a completed turn that will continue, a subtask /
 *   task boundary, or idle — provided the meter is at or past the trigger.
 * - SUPPRESS mid-derivation and mid-stuck-state: compacting there would
 *   summarise a derivation whose conclusion does not exist yet, or churn a
 *   lane that is already failing the same way repeatedly.
 * - HARD PRESSURE overrides suppression: near the window edge the choice is
 *   compaction now or an overflow; the rubric fires and names why.
 *
 * Opt-in until Phase 6: with `enabled` false the extension never consults the
 * rubric and behaviour is exactly Phase 4's.
 */
import type { CompactionTiming } from "./trigger.ts";

/** Which summariser a fired compaction runs at. Config-generic: names no model. */
export type SummariserTier = "lane" | "aux" | "configured";

export function normaliseTier(value: unknown, fallback: SummariserTier): SummariserTier {
	return value === "aux" || value === "configured" || value === "lane" ? value : fallback;
}

export interface AgencyConfig {
	/** Opt-in until Phase 6: unset means no agency rubric is consulted. */
	enabled: boolean;
	/** Lever tier below hard pressure. */
	normalTier: SummariserTier;
	/** Lever tier at hard pressure (far past the trigger or near the window edge). */
	hardTier: SummariserTier;
	suppressMidDerivation: boolean;
	suppressWhenStuck: boolean;
	/** Fraction of the context window that counts as hard pressure. */
	hardWindowFraction: number;
	/** Multiple of the trigger that counts as hard pressure. */
	hardTriggerMultiple: number;
}

export const DEFAULT_AGENCY_CONFIG: AgencyConfig = {
	enabled: false,
	normalTier: "lane",
	hardTier: "lane",
	suppressMidDerivation: true,
	suppressWhenStuck: true,
	hardWindowFraction: 0.95,
	hardTriggerMultiple: 1.5,
};

export interface AgencyInput {
	/** Provider-reported tokens now. */
	tokens: number;
	triggerTokens: number;
	contextWindow: number;
	timing: CompactionTiming;
	/** The turn ended because a subtask finished, not because the run paused mid-thought. */
	atTaskBoundary?: boolean;
	/** A derivation is in flight whose conclusion the summary would have to guess. */
	midDerivation?: boolean;
	/** The lane is repeating the same failure (e.g. consecutive tool errors). */
	stuck?: boolean;
	config: AgencyConfig;
}

export interface AgencyVerdict {
	action: "fire" | "suppress";
	tier: SummariserTier;
	pressureRatio: number;
	hardPressure: boolean;
	reason: string;
}

export function evaluateAgency(input: AgencyInput): AgencyVerdict {
	const config = input.config;
	const trigger = Math.max(0, input.triggerTokens) || 0;
	const pressureRatio = trigger > 0 ? Math.max(0, input.tokens) / trigger : 0;
	const hardFraction = config.hardWindowFraction > 0 && config.hardWindowFraction <= 1 ? config.hardWindowFraction : 0.95;
	const hardMultiple = config.hardTriggerMultiple > 0 ? config.hardTriggerMultiple : 1.5;
	const hardPressure =
		(input.contextWindow > 0 && input.tokens >= input.contextWindow * hardFraction) ||
		(trigger > 0 && pressureRatio >= hardMultiple);
	const tier: SummariserTier = hardPressure ? config.hardTier : config.normalTier;
	const verdict = (action: AgencyVerdict["action"], reason: string): AgencyVerdict => ({
		action,
		tier,
		pressureRatio,
		hardPressure,
		reason,
	});

	if (!config.enabled) return verdict("suppress", "agency disabled; legacy Phase 4 behaviour");
	if (input.midDerivation && config.suppressMidDerivation && !hardPressure) {
		return verdict("suppress", "mid-derivation: a conclusion does not exist yet to summarise");
	}
	if (input.stuck && config.suppressWhenStuck && !hardPressure) {
		return verdict("suppress", "mid-stuck-state: repeated failure; compaction would churn, not progress");
	}
	if (hardPressure) {
		return verdict(
			"fire",
			`hard pressure (${Math.floor(input.tokens)} tokens, ${pressureRatio.toFixed(2)}x trigger) overrides suppression`,
		);
	}
	if (trigger <= 0 || input.tokens < trigger) {
		return verdict("suppress", `below meter trigger (${Math.floor(input.tokens)} < ${Math.floor(trigger)} tokens)`);
	}
	if (input.timing === "defer" && !input.atTaskBoundary) {
		return verdict("suppress", "no calm boundary yet (not post-turn, task-boundary, or idle)");
	}
	return verdict(
		"fire",
		input.atTaskBoundary
			? "subtask boundary reached at or past the meter trigger"
			: `calm boundary (${input.timing}) at or past the meter trigger`,
	);
}

/**
 * Session counters for the post-compact hook: every verdict is counted, and
 * `resetSession` (wired to session_compact / session_start) zeroes them so a
 *describe() always answers for the current session, never a previous one.
 */
export class AgencyMeter {
	private fires = 0;
	private suppressions = 0;
	private lastReason: string | null = null;

	observe(verdict: AgencyVerdict): AgencyVerdict {
		if (verdict.action === "fire") this.fires += 1;
		else this.suppressions += 1;
		this.lastReason = verdict.reason;
		return verdict;
	}

	counts(): { fires: number; suppressions: number; lastReason: string | null } {
		return { fires: this.fires, suppressions: this.suppressions, lastReason: this.lastReason };
	}

	describe(): string {
		return `fires ${this.fires} · suppressions ${this.suppressions}${this.lastReason ? ` · last: ${this.lastReason}` : ""}`;
	}

	resetSession(): void {
		this.fires = 0;
		this.suppressions = 0;
		this.lastReason = null;
	}
}
