#!/usr/bin/env node
/**
 * Measure the REALISED cost of discarded prepare-ahead candidates on a recorded
 * transcript, with real provider calls.
 *
 * The unit tests prove the accounting with synthetic usage. This script proves the
 * same path end-to-end: it prepares N summaries through the cache-identical
 * request, then forces each candidate invalid by changing the model identity, and
 * reads the controller's durable numbers. The discarded fraction is 1.0 BY
 * CONSTRUCTION here — this is a cost measurement, not a production discard rate.
 *
 * Nothing is applied; no session file is written.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Message, Model } from "@earendil-works/pi-ai/compat";
import { convertToLlm, getAgentDir, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { snapshotPrefix } from "../curator/request.ts";
import { PrepareAhead } from "../curator/prepare-ahead.ts";
import { summariseCacheIdentical, modelKeyOf } from "../curator/summarise.ts";
import {
	DEFAULT_PREPARE_AHEAD_CONFIG,
	SUMMARY_PROMPT_VERSION,
	type CheckpointPreparation,
	type PrepareAheadConfig,
} from "../curator/index.ts";
import { historyInstruction } from "../curator/request.ts";
import type { SummaryUsage } from "../curator/types.ts";
import { shadowCompact } from "./shadow-compact.ts";
import { loadPrices, sheetCostUsd, type Prices } from "./cost.ts";

const TRANSCRIPT =
	process.env.PREPARE_TRANSCRIPT ??
	"/home/bitnom/.pi/agent/sessions/--home-bitnom-.herdr-worktrees-pi-auto-compact-ft40-r-c6v4-masking--/2026-12-09T03-25-47-497Z_01a258d5-f868-76d4-89cc-5caae545f2ab.jsonl";
const CANDIDATES = Number(process.env.PREPARE_CANDIDATES ?? 3);
const OUT = process.env.PREPARE_OUT ?? "measurements/phase3-summariser/prepare-ahead-cost.json";
const PREPARE_PROVIDER = process.env.PREPARE_PROVIDER ?? "subrouter-deepseek-flash";
const PREPARE_MODEL = process.env.PREPARE_MODEL ?? "deepseek-v4.1-flash-1017";
const PREPARE_THINKING = (process.env.PREPARE_THINKING ?? "high") as "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const PREPARE_PRICES = process.env.PREPARE_PRICES ?? "";
const PREPARE_MAX_TOKENS = Number(process.env.PREPARE_MAX_TOKENS ?? 4096);
const PREPARE_TOOL_CHOICE_NONE = (process.env.PREPARE_TOOL_CHOICE_NONE ?? "true") !== "false";
let lastFailure: string | null = null;

async function waitForCandidate(controller: PrepareAhead, failure: () => string | null): Promise<void> {
	for (let i = 0; i < 1800; i++) {
		const why = failure();
		if (why) throw new Error(why);
		if (!controller.stats().inFlight && controller.stats().active) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`candidate did not arrive: ${JSON.stringify(controller.stats())}`);
}

const costSourcesSeen = new Set<string>();
function priceUsage(usage: SummaryUsage, prices: Prices | null): SummaryUsage {
	const priced = usage.costUsd > 0 || !prices ? usage : { ...usage, costUsd: sheetCostUsd(usage, prices), costSource: "sheet" as const };
	costSourcesSeen.add(priced.costSource);
	return priced;
}

async function main(): Promise<void> {
	const runtime = await ModelRuntime.create({
		authPath: join(getAgentDir(), "auth.json"),
		modelsPath: join(getAgentDir(), "models.json"),
		refreshOnCreate: false,
	});
	const model = runtime.getModel(PREPARE_PROVIDER, PREPARE_MODEL) as Model<any> | undefined;
	if (!model) throw new Error(`lane model not found: ${PREPARE_PROVIDER}/${PREPARE_MODEL}`);
	const prices = PREPARE_PRICES ? loadPrices(PREPARE_PRICES) : null;

	const outcome = await shadowCompact(TRANSCRIPT, {
		model: model as never,
		streamFn: () => {
			throw new Error("prepare-only run must not call the provider");
		},
		keepRecentTokens: 20_000,
		reserveTokens: 0,
		prepareOnly: true,
	});
	if (!outcome.preparation) throw new Error(outcome.failure ?? "no preparation");
	const preparation: CheckpointPreparation = {
		firstKeptEntryId: outcome.preparation.firstKeptEntryId,
		messagesToSummarize: outcome.preparation.messagesToSummarize,
		turnPrefixMessages: outcome.preparation.turnPrefixMessages,
		isSplitTurn: outcome.preparation.isSplitTurn,
		tokensBefore: outcome.preparation.tokensBefore,
		fileOps: outcome.preparation.fileOps as CheckpointPreparation["fileOps"],
		previousSummary: outcome.preparation.previousSummary,
	};
	const session = SessionManager.open(TRANSCRIPT);
	const projection = session.buildSessionProjection();
	const liveMessages = convertToLlm(projection.messages) as unknown as Message[];
	const prefix = snapshotPrefix(liveMessages);

	const config: PrepareAheadConfig = {
		...DEFAULT_PREPARE_AHEAD_CONFIG,
		enabled: true,
		marginPercent: 4,
		maxDiscarded: CANDIDATES,
		minTurnsBetweenPrepares: 0,
	};
	const controller = new PrepareAhead({
		config: () => config,
		now: () => Date.now(),
		log: (record) => {
			if (record.event === "failed") {
				lastFailure = record.detail ?? "background summary failed without a detail";
				console.error(`prepare failed: ${lastFailure}`);
			}
		},
	});
	const identity = `${modelKeyOf(model, PREPARE_THINKING)}|${modelKeyOf(model, PREPARE_THINKING)}`;
	const instruction = historyInstruction({ update: Boolean(preparation.previousSummary) });

	for (let index = 0; index < CANDIDATES; index++) {
		let discarded = false;
		for (let attempt = 0; attempt < 3 && !discarded; attempt++) {
			lastFailure = null;
			const started = controller.maybePrepare({
			percent: 75,
			threshold: 78,
			willContinue: true,
			completed: true,
			alreadyCompacting: false,
			turnIndex: index * 10,
			generation: 1,
			modelKey: identity,
			promptVersion: SUMMARY_PROMPT_VERSION,
			authFingerprint: "measurement-auth",
			nowMs: 1,
			prefix,
			entries: projection.entries,
			preparation,
			estimatedRequestTokens: 1,
			produce: async (signal) => {
				const summary = await summariseCacheIdentical(
					{
						streamSimple: (m, c, o) => runtime.streamSimple(m as never, c as never, o as never),
					},
					{
						prefix,
						instruction,
						model,
						thinkingLevel: PREPARE_THINKING,
						signal,
						maxSummaryTokens: PREPARE_MAX_TOKENS,
						toolChoiceNone: PREPARE_TOOL_CHOICE_NONE,
					},
				);
				return {
					summary: summary.text,
					usage: priceUsage(summary.usage, prices),
					rawUsage: summary.rawUsage,
					fileOps: { readFiles: [], modifiedFiles: [] },
					calls: 1,
					durationMs: summary.durationMs,
				};
			},
		});
			if (!started.started) throw new Error(`prepare ${index} did not start: ${started.skipped}`);
			try {
				await waitForCandidate(controller, () => lastFailure);
			} catch (error) {
				if (attempt === 2) throw error;
				console.error(`[${index + 1}/${CANDIDATES}] attempt ${attempt + 1} failed; retrying`);
				continue;
			}
			// FORCED INVALID: the model identity the candidate was prepared under no longer matches.
			const result = controller.take({
				generation: 1,
				modelKey: `${identity}|changed`,
				promptVersion: SUMMARY_PROMPT_VERSION,
				authFingerprint: "measurement-auth",
				entries: projection.entries,
				llmMessages: liveMessages,
				nowMs: Date.now(),
			});
			if (result.kind !== "discarded") throw new Error(`expected a discard, got ${result.kind}`);
			console.error(`[${index + 1}/${CANDIDATES}] discarded (${result.validity.reasons.join(",")})`);
			discarded = true;
		}
		if (!discarded) throw new Error(`prepare ${index} failed after 3 attempts: ${lastFailure}`);
	}

	const stats = controller.stats();
	const report = {
		schema: 1,
		generated_utc: new Date().toISOString(),
		transcript: TRANSCRIPT,
		candidate_count: CANDIDATES,
		provider: PREPARE_PROVIDER,
		model: PREPARE_MODEL,
		thinking: PREPARE_THINKING,
		prices_source: prices?.source ?? null,
		max_summary_tokens: PREPARE_MAX_TOKENS,
		tool_choice_none: PREPARE_TOOL_CHOICE_NONE,
		forced_invalid_reason: "model identity changed between prepare and splice",
		stats,
		realised: {
			discarded_cost_usd: stats.discardedCostUsd,
		cost_sources_seen: [...costSourcesSeen],
			discarded_tokens:
				stats.discardedInputTokens + stats.discardedCachedTokens + stats.discardedOutputTokens,
			discarded_input_tokens: stats.discardedInputTokens,
			discarded_cached_tokens: stats.discardedCachedTokens,
			discarded_output_tokens: stats.discardedOutputTokens,
			wasted_fraction: stats.wastedFraction,
			discard_rate: stats.discardRate,
			budget: config.maxDiscarded,
		},
		note:
			"Every candidate was deliberately invalidated, so a 100% discard rate is the CONSTRUCTION, not a production rate. " +
			"The number that matters is the measured cost of one discarded candidate and the controller's accounting of it.",
	};
	mkdirSync(dirname(OUT), { recursive: true });
	writeFileSync(OUT, JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report.realised, null, 2));
	console.error(`wrote ${OUT}`);
}

await main();
