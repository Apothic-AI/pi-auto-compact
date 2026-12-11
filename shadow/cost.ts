/**
 * Realised cache hit and effective cost.
 *
 * The fleet runs at a high prefix-cache hit rate, so "tokens saved" is not
 * "cost saved": a compaction that removes N tokens but breaks the prompt prefix
 * pays FULL price for the rebuilt prefix on the next request, and pays for the
 * summarisation call itself. This module reports the measured token numbers and,
 * only when a price sheet is supplied, the resulting money numbers.
 *
 * Nothing here is a price guess: with no price sheet every money field is null
 * and the report says so.
 */
import { readFileSync } from "node:fs";
import type { CostMetric, UsageSample } from "./types.ts";

export interface Prices {
	/** USD per 1M tokens. */
	input: number;
	cached_input: number;
	/** USD per 1M cache-weight tokens; omit for sheets that do not price cache writes. */
	cache_write_input?: number;
	output: number;
	source: string;
}

export interface CostInput {
	tokensBefore: number | null;
	tokensAfter: number | null;
	summaryTokens: number | null;
	usage: UsageSample | null;
	prices: Prices | null;
}

/** Load a price sheet from disk. Throws when a required rate is missing or non-numeric, so a measurement never silently prices at zero. */
export function loadPrices(path: string): Prices {
	const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Prices>;
	for (const key of ["input", "cached_input", "output"] as const) {
		const value = raw[key];
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			throw new Error(`prices file must carry a non-negative numeric ${key}: ${path}`);
		}
	}
	if (raw.cache_write_input !== undefined && (typeof raw.cache_write_input !== "number" || !Number.isFinite(raw.cache_write_input) || raw.cache_write_input < 0)) {
		throw new Error(`prices file cache_write_input must be non-negative when present: ${path}`);
	}
	return {
		input: raw.input!,
		cached_input: raw.cached_input!,
		...(raw.cache_write_input !== undefined ? { cache_write_input: raw.cache_write_input } : {}),
		output: raw.output!,
		source: raw.source ?? path,
	};
}

/** Sheet-priced cost for one usage sample, in USD. Cache writes price at cache_write_input when the sheet carries one, else 0 (the recorded measurement prefixes write no cache). */
export function sheetCostUsd(
	usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
	prices: Prices,
): number {
	return (
		usage.input * prices.input +
		usage.cacheRead * prices.cached_input +
		usage.cacheWrite * (prices.cache_write_input ?? 0) +
		usage.output * prices.output
	) / 1_000_000;
}

export function summarisationCacheHit(usage: UsageSample | null): number | null {
	if (!usage) return null;
	if (usage.input + usage.cacheRead <= 0) return null;
	return usage.cacheRead / (usage.input + usage.cacheRead);
}

export function computeCost(input: CostInput): CostMetric {
	const { tokensBefore, tokensAfter, summaryTokens, usage, prices } = input;
	const cacheHit = summarisationCacheHit(usage);
	let summarisationCost: number | null = null;
	let prefixBustCost: number | null = null;
	let amortisationTurns: number | null = null;

	if (prices && usage) {
		summarisationCost = sheetCostUsd(usage, prices);
	}
	if (prices && tokensAfter !== null) {
		// The rebuilt prefix is not in the provider's cache, so its first send pays
		// the full input price instead of the cached price.
		prefixBustCost = (tokensAfter * (prices.input - prices.cached_input)) / 1_000_000;
	}
	if (prices && tokensBefore !== null && tokensAfter !== null && summarisationCost !== null && usage) {
		const reclaimed = tokensBefore - tokensAfter;
		const perTurnSaving = (reclaimed * prices.cached_input) / 1_000_000;
		if (perTurnSaving > 0) {
			// Pay back the summarisation + first uncached prefix send, then every later
			// turn saves the difference at the cached rate.
			amortisationTurns = (summarisationCost + (prefixBustCost ?? 0)) / perTurnSaving;
		}
	}

	return {
		determinism: "deterministic",
		prices_source: prices?.source ?? null,
		tokens_before: tokensBefore,
		tokens_after: tokensAfter,
		tokens_reclaimed: tokensBefore !== null && tokensAfter !== null ? tokensBefore - tokensAfter : null,
		summary_tokens: summaryTokens,
		summarisation_usage: usage,
		summarisation_cache_hit: cacheHit,
		prefix_bust_cost: prefixBustCost,
		summarisation_cost: summarisationCost,
		amortisation_turns: amortisationTurns,
		error_direction:
			"ARITHMETIC, no sampling: token counts are provider-reported or Pi-projected, so there is no statistical " +
			"direction. The error lives in the inputs - prices come from one sheet at one instant, and " +
			"prefix_bust_cost assumes the ENTIRE post-compaction prefix is uncached on the next send (the worst " +
			"case), so amortisation_turns is an upper bound on payback, not an estimate of it.",
		note:
			"Token counts are provider/estimator measurements; cache hit is provider-reported for the summarisation " +
			"call only (Pi requests cacheRetention=none for summaries). Money fields are null unless a price sheet is " +
			"supplied, and amortisation_turns is the number of subsequent cached turns needed to repay the " +
			"summarisation call plus the forced uncached prefix send.",
	};
}
