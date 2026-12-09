/**
 * Phase 2 measurement: what does BATCHED MASKING actually cost or save?
 *
 * Runs on the SAME population as the Phase 0 baseline (`shadow/runs/20261209T010259Z`):
 * five recorded fleet transcripts that each contain a real compaction. Nothing is
 * applied, nothing is generated, no provider is called - this arm is deterministic
 * arithmetic over measurements the baseline already made.
 *
 * THE TWO ARMS, and why they are priced differently:
 *
 *   1. MASK + SUMMARY. Pi requests `cacheRetention: none` for the summarisation call, and
 *      the baseline MEASURED that: 637,384 input tokens, `cacheRead: 0`. So every token
 *      removed from the summariser's input is a FULL-PRICE saving, with no cache
 *      assumption anywhere. This is the honest, assumption-free number.
 *
 *   2. MASK ONLY (no summary). Here the batch moves the prompt prefix, so it pays a
 *      one-time full-price resend of everything after the earliest edited entry, then
 *      saves the cached price of the reclaimed tokens on every later turn. That DOES
 *      depend on what a cache hit is worth, and the two sources disagree by ~10x:
 *        - the price sheet says cached_input = 2% of input  (a 98% discount);
 *        - Phase 0's BILLING measurement found the pin charges 91.2% of the fresh price
 *          for a cached token, i.e. an 8.8% discount.
 *      Both are reported. Quoting only the flattering one would be the exact error the
 *      phase brief warns about.
 *
 * Run: node shadow/measure-masking.ts [--prices shadow/prices-deepseek-flash.json]
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager, buildSessionProjection } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MASKING_CONFIG,
	applyPlanToEntries,
	applyPlanToMessages,
	planMasking,
	type MaskingConfig,
} from "../extensions/masking.ts";
import { serialiseRegion } from "./text.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Prices } from "./cost.ts";

const BASELINE_REPORT = "shadow/runs/20261209T010259Z/report.json";
const DEFAULT_PRICES = "shadow/prices-deepseek-flash.json";
/** The realised cache discount Phase 0 measured from BILLING on this pin. */
const MEASURED_DISCOUNT = 0.088;
/** What the price sheet's cache_ratio=0.02 implies, reported only for contrast. */
const SHEET_DISCOUNT = 0.98;

interface TranscriptRow {
	path: string;
	tokens_before: number;
	tokens_after_summary: number;
	summary_input_tokens: number | null;
	summary_chars_before: number;
	summary_chars_after_mask: number;
	mask_edits: number;
	mask_reclaimed_tokens: number;
	bust_tokens: number;
	saved_summary_input_chars: number;
	saved_summary_input_tokens: number;
	skipped_reasons: Record<string, number>;
	notes: string[];
}

function loadPrices(path: string): Prices {
	const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Prices>;
	if (typeof raw.input !== "number" || typeof raw.cached_input !== "number" || typeof raw.output !== "number") {
		throw new Error(`prices file must carry numeric input, cached_input and output: ${path}`);
	}
	return { input: raw.input, cached_input: raw.cached_input, output: raw.output, source: raw.source ?? path };
}

function parseArgs(argv: string[]): { prices: string; out: string | null; baseline: string } {
	let prices = DEFAULT_PRICES;
	let out: string | null = null;
	let baseline = BASELINE_REPORT;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]!;
		const next = () => argv[++index] ?? "";
		if (arg === "--prices") prices = next();
		else if (arg === "--out") out = next();
		else if (arg === "--baseline") baseline = next();
	}
	return { prices, out, baseline };
}

function countByReason(plan: { skipped: { reason: string }[] }): Record<string, number> {
	const out: Record<string, number> = {};
	for (const skip of plan.skipped) {
		const key = skip.reason.replace(/\d+/g, "N").replace(/\(.*\)/, "").trim();
		out[key] = (out[key] ?? 0) + 1;
	}
	return out;
}

function main(): void {
	const args = parseArgs(process.argv.slice(2));
	const prices = loadPrices(args.prices);
	const baseline = JSON.parse(readFileSync(args.baseline, "utf8")) as {
		transcripts: {
			path: string;
			preparation: { tokens_before: number; messages_to_summarize: number; keep_recent_tokens: number } | null;
			metrics: { cost: { tokens_after: number | null; summarisation_usage: { input: number } | null } | null } | null;
		}[];
	};
	const config: MaskingConfig = { ...DEFAULT_MASKING_CONFIG, enabled: true };

	const rows: TranscriptRow[] = [];
	for (const row of baseline.transcripts) {
		const notes: string[] = [];
		const preparation = row.preparation;
		const summaryUsage = row.metrics?.cost?.summarisation_usage ?? null;
		if (!preparation) {
			notes.push("no preparation in the baseline; skipped");
			continue;
		}
		const sessionManager = SessionManager.open(row.path);
		const projection = buildSessionProjection(sessionManager.getBranch() as never);
		const spillDir = join("shadow", "spill-not-written"); // planning only: this arm writes nothing
		const plan = planMasking(projection.entries, { spillDir, config });
		// The summariser's input, serialised by PI'S OWN serialiser (it truncates every tool
		// result to 2000 chars), so this compares like with like against the baseline.
		// applyPlanToEntries is exercised too: a plan that changed the projection's LENGTH
		// would mean an entry was dropped, which is the pairing defect, not a saving.
		// The baseline's summarised region is the first N messages of the projection, where
		// N is what Pi's preparation asked for. Reconstructed from the same projection:
		const toSummarise = projection.messages.slice(0, preparation.messages_to_summarize);
		const maskedProjection = applyPlanToEntries(projection.entries, plan);
		const toSummariseMasked = applyPlanToMessages(toSummarise as never, plan) as AgentMessage[];
		const charsBefore = serialiseRegion(toSummarise).length;
		const charsAfter = serialiseRegion(toSummariseMasked).length;

		const summaryInputTokens =
			summaryUsage?.input ?? Math.ceil(charsBefore / 4); // fallback: Pi's own chars/4 estimator

		rows.push({
			path: row.path.split("/").slice(-1)[0] ?? row.path,
			tokens_before: preparation.tokens_before,
			tokens_after_summary: row.metrics?.cost?.tokens_after ?? 0,
			summary_input_tokens: summaryUsage?.input ?? null,
			summary_chars_before: charsBefore,
			summary_chars_after_mask: charsAfter,
			mask_edits: plan.edits.length,
			mask_reclaimed_tokens: plan.reclaimedTokens,
			bust_tokens: plan.bustTokens,
			saved_summary_input_chars: Math.max(0, charsBefore - charsAfter),
			saved_summary_input_tokens: Math.max(0, Math.ceil(charsBefore / 4) - Math.ceil(charsAfter / 4)),
			skipped_reasons: countByReason(plan),
			notes: notes.concat(
				maskedProjection.length === projection.entries.length
					? []
					: ["projection length changed - that would be a defect"],
			),
		});
	}

	const sum = (pick: (row: TranscriptRow) => number): number => rows.reduce((total, row) => total + pick(row), 0);

	const totalEdits = sum((row) => row.mask_edits);
	const totalReclaimed = sum((row) => row.mask_reclaimed_tokens);
	const totalSavedSummaryTokens = sum((row) => row.saved_summary_input_tokens);

	// ---- arm 1: mask + summary. Full-price input, no cache assumption. -------------
	// The baseline's summary call used `summary_input_tokens` at the sheet's INPUT price
	// with cacheRead 0. Masking removes characters from that same request.
	const summaryInputTokens = baseline.transcripts.reduce(
		(total, row) => total + (row.metrics?.cost?.summarisation_usage?.input ?? 0),
		0,
	);
	const summaryOutputTokens = 64_738; // measured in the baseline; masking does not change it
	const baselineSummaryCost = (summaryInputTokens * prices.input + summaryOutputTokens * prices.output) / 1_000_000;
	const maskedSummaryTokens = Math.max(0, summaryInputTokens - totalSavedSummaryTokens);
	const maskedSummaryCost = (maskedSummaryTokens * prices.input + summaryOutputTokens * prices.output) / 1_000_000;
	const armOneSaving = baselineSummaryCost - maskedSummaryCost;

	// ---- arm 2: mask only. Prefix moves; payback depends on the cache discount. -----
	const perTurnSaving = (tokens: number, discount: number): number =>
		(tokens * (1 - discount) * prices.input) / 1_000_000;
	const bustCost = (tokens: number, discount: number): number => (tokens * discount * prices.input) / 1_000_000;
	const measureArmTwo = (discount: number) => {
		// The baseline's own prefix-bust term used the SHEET ratio. Recompute it at this
		// discount so both arms speak the same price language.
		const bust = rows.reduce((total, row) => total + bustCost(row.bust_tokens, discount), 0);
		const saving = perTurnSaving(totalReclaimed, discount);
		const reclaimedAfterSummary = rows.reduce(
			(total, row) => total + Math.max(0, row.tokens_before - row.tokens_after_summary),
			0,
		);
		return {
			discount,
			bust_cost_usd: bust,
			per_turn_saving_usd: saving,
			break_even_turns: saving > 0 ? bust / saving : null,
			// Context the mask permanently removes, for scale.
			reclaimed_tokens: totalReclaimed,
			context_removed_vs_summary_tokens: reclaimedAfterSummary,
		};
	};
	const armTwoMeasured = measureArmTwo(MEASURED_DISCOUNT);
	const armTwoSheet = measureArmTwo(SHEET_DISCOUNT);

	const report = {
		schema: 1,
		generated_utc: new Date().toISOString(),
		arm: "phase2-masking",
		population: {
			transcripts: rows.length,
			source: args.baseline,
			note: "the SAME five recorded transcripts as the Phase 0 baseline; nothing generated, nothing applied",
		},
		applies_nothing: {
			provider_calls: 0,
			summary_calls: 0,
			writes: 0,
			note: "planning only: spills are never written and no session file is opened for writing",
		},
		prices: { source: prices.source, input: prices.input, cached_input: prices.cached_input, output: prices.output },
		arm_1_mask_with_summary: {
			determinism: "deterministic",
			cache_hit_basis:
				"provider-reported: the baseline measured cacheRead 0 on the summarisation call (Pi requests cacheRetention=none), " +
				"so this arm needs NO cache assumption - every removed input token is a full-price saving",
			summary_input_tokens_baseline: summaryInputTokens,
			summary_input_tokens_masked: maskedSummaryTokens,
			summary_input_tokens_saved: totalSavedSummaryTokens,
			summary_input_saving_fraction:
				summaryInputTokens > 0 ? totalSavedSummaryTokens / summaryInputTokens : null,
			summary_output_tokens: summaryOutputTokens,
			baseline_summary_cost_usd: baselineSummaryCost,
			masked_summary_cost_usd: maskedSummaryCost,
			saving_usd: armOneSaving,
			saving_fraction: baselineSummaryCost > 0 ? armOneSaving / baselineSummaryCost : null,
			limits: [
				"Pi's serialiser truncates every tool result to 2000 chars before summarising, so masking a huge result can save at most ~2000 chars of summariser input. That cap is why this saving is a few percent, not the tens of percent a raw token count would suggest.",
				"Output tokens are held at the measured baseline value: a smaller input may produce a shorter summary, which would save more, but that is not measured here and is not claimed.",
				"Nothing is applied: this is the cost of the summary call alone, priced from measured token counts.",
				"THE SAVING IS A FLOOR, NOT A POINT. Saved tokens are computed with Pi's own chars/4 estimator (the same one Pi uses to decide compaction). The baseline MEASURED 637,384 summary input tokens against 506,402 chars/4 for the serialised region - a ratio of 1.259 - but that excess is part fixed prompt overhead (not removed by masking) and part tokeniser density (which WOULD scale the saving), and this instrument cannot separate the two. So $0.000503 is a lower bound; the true figure is between it and ~1.26x it.",
			],
		},
		arm_2_mask_only: {
			determinism: "deterministic arithmetic over measured token counts, but PRICE-DEPENDENT",
			cache_hit_basis:
				"payback depends on what a cache hit is worth, and the two available sources disagree ~10x. Both are reported; " +
				"the measured one is from Phase 0's BILLING check, not from a price sheet.",
			measured: armTwoMeasured,
			sheet: armTwoSheet,
			note:
				"measured = Phase 0 billing found a cached token bills at 91.2% of the fresh price (8.8% discount). " +
				"sheet = the price sheet's cache_ratio 0.02 implies a 98% discount. On the measured route a mask-only batch " +
				"pays back far FASTER, because busting loses only 8.8% of each busted token while reclaiming saves 91.2% per turn.",
		},
		totals: {
			mask_edits: totalEdits,
			mask_reclaimed_tokens: totalReclaimed,
			skipped: rows.reduce(
				(acc, row) => {
					for (const [reason, count] of Object.entries(row.skipped_reasons)) {
						acc[reason] = (acc[reason] ?? 0) + count;
					}
					return acc;
				},
				{} as Record<string, number>,
			),
		},
		transcripts: rows,
	};

	const lines: string[] = [];
	lines.push("# Phase 2 measurement: batched masking on the Phase 0 population");
	lines.push("");
	lines.push(`- transcripts: ${rows.length} (${args.baseline})`);
	lines.push(`- prices: ${prices.source}`);
	lines.push(`- provider calls: **0** · writes: **0** · applied: **nothing**`);
	lines.push("");
	lines.push("## Arm 1 — mask alongside the summary (NO cache assumption)");
	lines.push("");
	lines.push(
		`| summary input | ${summaryInputTokens.toLocaleString()} → ${maskedSummaryTokens.toLocaleString()} tokens (saved ${totalSavedSummaryTokens.toLocaleString()}, ${
			summaryInputTokens > 0 ? ((totalSavedSummaryTokens / summaryInputTokens) * 100).toFixed(2) : "0.00"
		}%) |`,
	);
	lines.push(`| summary cost | $${baselineSummaryCost.toFixed(6)} → $${maskedSummaryCost.toFixed(6)} |`);
	lines.push(`| **saving** | **$${armOneSaving.toFixed(6)}** (${(armOneSaving * 100 / (baselineSummaryCost || 1)).toFixed(2)}%) |`);
	lines.push("");
	lines.push("Basis: the baseline MEASURED `cacheRead: 0` on the summarisation call, so every removed");
	lines.push("input token is a full-price saving. No cache ratio is assumed anywhere in this arm.");
	lines.push("");
	lines.push("**This saving is a FLOOR.** Saved tokens use Pi's chars/4 estimator; the baseline measured");
	lines.push("637,384 real input tokens against 506,402 chars/4 for the same serialised region (ratio 1.259),");
	lines.push("but that excess mixes fixed prompt overhead (not removable) with tokeniser density (which would");
	lines.push("scale the saving). This instrument cannot separate them, so the truth is between 1.00x and 1.26x");
	lines.push("of the figure below, and the lower end is what is quoted.");
	lines.push("");
	lines.push("## Arm 2 — mask only, no summary");
	lines.push("");
	lines.push("| basis | discount | prefix bust | saving/turn | break-even |");
	lines.push("|---|---|---|---|---|");
	for (const [label, arm] of [["measured (billing)", armTwoMeasured], ["sheet (cache_ratio)", armTwoSheet]] as const) {
		lines.push(
			`| ${label} | ${(arm.discount * 100).toFixed(1)}% | $${arm.bust_cost_usd.toFixed(6)} | $${arm.per_turn_saving_usd.toFixed(6)} | ${
				arm.break_even_turns === null ? "n/a" : `${arm.break_even_turns.toFixed(2)} turns`
			} |`,
		);
	}
	lines.push("");
	lines.push(`Reclaimed by masking: **${totalReclaimed.toLocaleString()} tokens** across ${totalEdits} edits.`);
	lines.push("");
	lines.push("## Per transcript");
	lines.push("");
	lines.push("| transcript | tokens before | edits | reclaimed | summary chars saved | bust tokens |");
	lines.push("|---|---|---|---|---|---|");
	for (const row of rows) {
		lines.push(
			`| ${row.path} | ${row.tokens_before.toLocaleString()} | ${row.mask_edits} | ${row.mask_reclaimed_tokens.toLocaleString()} | ${row.saved_summary_input_chars.toLocaleString()} | ${row.bust_tokens.toLocaleString()} |`,
		);
	}
	lines.push("");
	lines.push("## What this does NOT measure");
	lines.push("");
	lines.push("- Realised cache hit on the turns AFTER a mask-only batch: that needs a live lane.");
	lines.push("- Summary quality under masked input: a smaller summary is cheaper, not necessarily better.");
	lines.push("- Any model other than the one the baseline ran.");

	const markdown = lines.join("\n") + "\n";
	console.log(markdown);
	if (args.out) {
		mkdirSync(args.out, { recursive: true });
		writeFileSync(`${args.out}/report.json`, `${JSON.stringify(report, null, 2)}\n`, "utf8");
		writeFileSync(`${args.out}/REPORT.md`, markdown, "utf8");
		console.error(`wrote ${args.out}`);
	}
}

main();
