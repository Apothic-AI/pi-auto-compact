#!/usr/bin/env node
/**
 * Phase 3, item 15 — summariser identity by measurement.
 *
 * Compares three checkpoint configurations on the same recorded transcripts:
 *   A  lane          the lane's own model, cache-identical request shape
 *   B  aux           a separately configured stronger model, same request shape
 *   C  deterministic-first  the lane summary + the Phase 1 deterministic appendix
 *      (the appendix costs zero model calls, so C costs the same as A)
 *
 * Scores exact-value recall, constraint survival and paired continuation, and
 * applies the decision rule pre-registered in the bead: adopt the CHEAPEST
 * configuration whose three scores are not worse than the best by more than
 * measurement noise.
 *
 * NOTHING IS APPLIED. The transcript is hashed before and after and the run
 * refuses to report if a live transcript changed underneath it.
 *
 * Usage:
 *   node shadow/measure-summariser.ts --limit 3 --continuation 3 \
 *     --out measurements/phase3-summariser/report.json
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AssistantMessage, Message, Model } from "@earendil-works/pi-ai/compat";
import { convertToLlm, getAgentDir, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { buildAppendix, DEFAULT_EXACTNESS_CONFIG } from "../exactness/index.ts";
import { extractAnchors, scoreExactValue } from "./anchors.ts";
import { extractConstraints, scoreConstraints } from "./constraints.ts";
import { buildProbes, runContinuation, type ContinuationDeps } from "./continuation.ts";
import { discoverTranscripts, HARNESS_VERSION } from "./run.ts";
import { loadPrices, sheetCostUsd, type Prices } from "./cost.ts";
import { projectAfterCompaction, shadowCompact, sha256File } from "./shadow-compact.ts";
import { serialiseRegion, userRoleTexts } from "./text.ts";
import type { Anchor, ConstraintMetric, ContinuationMetric, ExactValueMetric } from "./types.ts";
import { historyInstruction, snapshotPrefix, SUMMARY_PROMPT_VERSION } from "../curator/request.ts";
import { summariseCacheIdentical, type SummaryOutcome } from "../curator/summarise.ts";

interface Args {
	transcripts: string[];
	sessionsDir: string;
	limit: number;
	want: number;
	maxFileBytes: number;
	maxRegionTokens: number;
	continuation: number;
	filters: string[];
	provider: string;
	model: string;
	thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	auxProvider: string;
	auxModel: string;
	auxThinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	keepRecentTokens: number;
	reserveTokens: number;
	attempts: number;
	maxSummaryTokens: number;
	laneToolChoiceNone: boolean;
	auxToolChoiceNone: boolean;
	lanePrices: string | null;
	auxPrices: string | null;
	out: string | null;
}

function parseArgs(argv: string[]): Args {
	const args: Args = {
		transcripts: [],
		sessionsDir: join(homedir(), ".pi/agent/sessions"),
		limit: 3,
		want: 3,
		maxFileBytes: 40 * 1024 * 1024,
		maxRegionTokens: 40_000,
		continuation: 3,
		filters: [],
		provider: "subrouter-deepseek-flash",
		model: "deepseek-v4.1-flash-1017",
		thinking: "high",
		auxProvider: "subrouter-claude",
		auxModel: "claude-opus-5-5",
		auxThinking: "high",
		keepRecentTokens: 20_000,
		reserveTokens: 0,
		attempts: 2,
		maxSummaryTokens: 4096,
		laneToolChoiceNone: true,
		auxToolChoiceNone: true,
		lanePrices: null,
		auxPrices: null,
		out: null,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!;
		const next = (): string => {
			const value = argv[i + 1];
			if (value === undefined) throw new Error(`${arg} needs a value`);
			i += 1;
			return value;
		};
		switch (arg) {
			case "--transcript":
				args.transcripts.push(next());
				break;
			case "--sessions-dir":
				args.sessionsDir = next();
				break;
			case "--limit":
				args.limit = Number(next());
				break;
			case "--want":
				args.want = Number(next());
				break;
			case "--max-file-bytes":
				args.maxFileBytes = Number(next());
				break;
			case "--max-region-tokens":
				args.maxRegionTokens = Number(next());
				break;
			case "--continuation":
				args.continuation = Number(next());
				break;
			case "--filter":
				args.filters.push(next());
				break;
			case "--provider":
				args.provider = next();
				break;
			case "--model":
				args.model = next();
				break;
			case "--thinking":
				args.thinking = next() as Args["thinking"];
				break;
			case "--aux-provider":
				args.auxProvider = next();
				break;
			case "--aux-model":
				args.auxModel = next();
				break;
			case "--aux-thinking":
				args.auxThinking = next() as Args["auxThinking"];
				break;
			case "--keep-recent-tokens":
				args.keepRecentTokens = Number(next());
				break;
			case "--reserve-tokens":
				args.reserveTokens = Number(next());
				break;
			case "--attempts":
				args.attempts = Number(next());
				break;
			case "--max-summary-tokens":
				args.maxSummaryTokens = Number(next());
				break;
			case "--lane-tool-choice-none":
				args.laneToolChoiceNone = next() !== "false";
				break;
			case "--aux-tool-choice-none":
				args.auxToolChoiceNone = next() !== "false";
				break;
			case "--lane-prices":
				args.lanePrices = next();
				break;
			case "--aux-prices":
				args.auxPrices = next();
				break;
			case "--out":
				args.out = next();
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}
	return args;
}

interface ArmTranscriptScore {
	exact: ExactValueMetric;
	constraints: ConstraintMetric;
	continuation: ContinuationMetric | null;
	summaryChars: number;
	summaryCostUsd: number;
	summaryCostSource: string;
	summaryInputTokens: number;
	summaryCachedTokens: number;
	summaryOutputTokens: number;
	summaryTokensTotal: number;
	cacheHitRate: number | null;
	continuationCostUsd: number;
	error: string | null;
}

interface ArmAggregate {
	arm: "A_lane" | "B_aux" | "C_deterministic_first";
	exactPopulation: number;
	exactPresent: number;
	exactRecall: number | null;
	constraintPopulation: number;
	constraintSurvived: number;
	constraintSurvival: number | null;
	probes: number;
	compactedCorrect: number;
	compactedRate: number | null;
	fullCorrect: number;
	fullRate: number | null;
	summaryCostUsd: number;
	summaryCostSource: string;
	summaryInputTokens: number;
	summaryCachedTokens: number;
	summaryOutputTokens: number;
	summaryTokensTotal: number;
	cacheHitRate: number | null;
	continuationCostUsd: number;
}

const ARMS = ["A_lane", "B_aux", "C_deterministic_first"] as const;
type Arm = (typeof ARMS)[number];

function aggregate(records: { arm: Arm; score: ArmTranscriptScore | null }[]): Record<Arm, ArmAggregate> {
	const out = {} as Record<Arm, ArmAggregate>;
	for (const arm of ARMS) {
		const scores = records.filter((record) => record.arm === arm && record.score !== null).map((record) => record.score!);
		const exactPopulation = scores.reduce((sum, score) => sum + score.exact.population, 0);
		const exactPresent = scores.reduce(
			(sum, score) => sum + (score.exact.recall_summary === null ? 0 : score.exact.recall_summary * score.exact.population),
			0,
		);
		const constraintPopulation = scores.reduce((sum, score) => sum + score.constraints.population, 0);
		const constraintSurvived = scores.reduce(
			(sum, score) => sum + (score.constraints.survival_rate === null ? 0 : score.constraints.survival_rate * score.constraints.population),
			0,
		);
		const continuationScores = scores
			.map((score) => score.continuation)
			.filter((metric): metric is ContinuationMetric => metric !== null);
		const probes = continuationScores.reduce((sum, metric) => sum + metric.probes, 0);
		const compactedCorrect = continuationScores.reduce((sum, metric) => sum + metric.both + metric.compacted_only, 0);
		const fullCorrect = continuationScores.reduce((sum, metric) => sum + metric.both + metric.full_only, 0);
		const input = scores.reduce((sum, score) => sum + score.summaryInputTokens, 0);
		const cached = scores.reduce((sum, score) => sum + score.summaryCachedTokens, 0);
		const costSource = scores.some((s) => s.summaryCostSource === "billed") ? "billed" : scores.some((s) => s.summaryCostSource === "catalog") ? "catalog" : scores.some((s) => s.summaryCostSource === "sheet") ? "sheet" : "none";
		out[arm] = {
			arm,
			exactPopulation,
			exactPresent,
			exactRecall: exactPopulation === 0 ? null : exactPresent / exactPopulation,
			constraintPopulation,
			constraintSurvived,
			constraintSurvival: constraintPopulation === 0 ? null : constraintSurvived / constraintPopulation,
			probes,
			compactedCorrect,
			compactedRate: probes === 0 ? null : compactedCorrect / probes,
			fullCorrect,
			fullRate: probes === 0 ? null : fullCorrect / probes,
			summaryCostUsd: scores.reduce((sum, score) => sum + score.summaryCostUsd, 0),
			summaryCostSource: costSource,
			summaryInputTokens: input,
			summaryCachedTokens: cached,
			summaryOutputTokens: scores.reduce((sum, score) => sum + score.summaryOutputTokens, 0),
			summaryTokensTotal: scores.reduce(
				(sum, score) => sum + score.summaryInputTokens + score.summaryCachedTokens + score.summaryOutputTokens,
				0,
			),
			cacheHitRate: input + cached === 0 ? null : cached / (input + cached),
			continuationCostUsd: scores.reduce((sum, score) => sum + score.continuationCostUsd, 0),
		};
	}
	return out;
}

function rate(value: number | null): string {
	return value === null ? "NOT MEASURED" : `${(value * 100).toFixed(1)}%`;
}

function money(value: number): string {
	return `$${value.toFixed(6)}`;
}

function pctPoints(value: number): string {
	return `${(value * 100).toFixed(1)} pts`;
}

async function withRetry<T>(attempts: number, run: () => Promise<T>): Promise<T> {
	let last: unknown;
	for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
		try {
			return await run();
		} catch (error) {
			last = error;
			if (attempt + 1 < Math.max(1, attempts)) await new Promise((resolve) => setTimeout(resolve, 1500));
		}
	}
	throw last instanceof Error ? last : new Error(String(last));
}

function priceUsage(usage: SummaryOutcome["usage"], prices: Prices | null): SummaryOutcome["usage"] {
	if (usage.costUsd > 0 || !prices) return usage;
	return { ...usage, costUsd: sheetCostUsd(usage, prices), costSource: "sheet" as const };
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const runtime = await ModelRuntime.create({
		authPath: join(getAgentDir(), "auth.json"),
		modelsPath: join(getAgentDir(), "models.json"),
		refreshOnCreate: false,
	});
	const laneModel = runtime.getModel(args.provider, args.model) as Model<any> | undefined;
	if (!laneModel) throw new Error(`lane model not found: ${args.provider}/${args.model}`);
	const auxModel = runtime.getModel(args.auxProvider, args.auxModel) as Model<any> | undefined;
	if (!auxModel) throw new Error(`aux model not found: ${args.auxProvider}/${args.auxModel}`);

	const lanePrices = args.lanePrices ? loadPrices(args.lanePrices) : null;
	const auxPrices = args.auxPrices ? loadPrices(args.auxPrices) : null;

	const candidates = discoverTranscripts({
		transcripts: args.transcripts,
		sessionsDir: args.sessionsDir,
		limit: args.limit,
		maxFileBytes: args.maxFileBytes,
		filters: args.filters,
	});
	if (candidates.length === 0) throw new Error("no compacted transcripts found");

	const records: { arm: Arm; score: ArmTranscriptScore | null }[] = [];
	const transcripts: unknown[] = [];
	const skipped: { path: string; reason: string }[] = [];

	for (const candidate of candidates) {
		if (transcripts.length >= Math.max(1, args.want)) break;
		const before = sha256File(candidate.path);
		const outcome = await shadowCompact(candidate.path, {
			model: laneModel as never,
			streamFn: () => {
				throw new Error("prepare-only shadow run must never call the provider");
			},
			keepRecentTokens: args.keepRecentTokens,
			reserveTokens: args.reserveTokens,
			prepareOnly: true,
		});
		if (!outcome.preparation) {
			skipped.push({ path: candidate.path, reason: outcome.failure ?? "no preparation" });
			continue;
		}
		const preparation = outcome.preparation;
		const regionMessages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		const regionText = [
			serialiseRegion(preparation.messagesToSummarize),
			preparation.turnPrefixMessages.length > 0 ? serialiseRegion(preparation.turnPrefixMessages) : "",
		]
			.filter((part) => part.length > 0)
			.join("\n");
		const regionTokens = Math.ceil(regionText.length / 4);
		if (regionTokens > args.maxRegionTokens) {
			skipped.push({
				path: candidate.path,
				reason: `region ~${regionTokens} tokens exceeds --max-region-tokens ${args.maxRegionTokens}`,
			});
			continue;
		}

		const session = SessionManager.open(candidate.path);
		const projection = session.buildSessionProjection();
		const liveMessages = convertToLlm(projection.messages) as unknown as Message[];
		const prefix = snapshotPrefix(liveMessages);
		const anchors: Anchor[] = extractAnchors(regionText);
		const constraints = extractConstraints(userRoleTexts(regionMessages), anchors);
		const instruction = historyInstruction({ update: Boolean(preparation.previousSummary) });
		const probes = args.continuation > 0 ? buildProbes(regionText, anchors, { maxProbes: args.continuation }) : [];

		let laneSummary: SummaryOutcome | null = null;
		let auxSummary: SummaryOutcome | null = null;
		let laneError: string | null = null;
		let auxError: string | null = null;
		try {
			laneSummary = await withRetry(args.attempts, () =>
				summariseCacheIdentical(
					{
						streamSimple: (model, context, options) =>
							runtime.streamSimple(model as never, context as never, options as never),
					},
					{
						prefix,
						instruction,
						model: laneModel,
						thinkingLevel: args.thinking,
						maxSummaryTokens: args.maxSummaryTokens,
						toolChoiceNone: args.laneToolChoiceNone,
					},
				),
			);
		} catch (error) {
			laneError = error instanceof Error ? error.message : String(error);
		}
		try {
			auxSummary = await withRetry(args.attempts, () =>
				summariseCacheIdentical(
					{
						streamSimple: (model, context, options) =>
							runtime.streamSimple(model as never, context as never, options as never),
					},
					{
						prefix,
						instruction,
						model: auxModel,
						thinkingLevel: args.auxThinking,
						maxSummaryTokens: args.maxSummaryTokens,
						toolChoiceNone: args.auxToolChoiceNone,
					},
				),
			);
		} catch (error) {
			auxError = error instanceof Error ? error.message : String(error);
		}

		const appendix = laneSummary
			? buildAppendix({
					messages: regionMessages,
					summary: laneSummary.text,
					firstKeptEntryId: preparation.firstKeptEntryId,
					transcriptPath: candidate.path,
					config: DEFAULT_EXACTNESS_CONFIG,
				})
			: null;
		const checkpoints: { arm: Arm; text: string | null; summary: SummaryOutcome | null; error: string | null }[] = [
			{ arm: "A_lane", text: laneSummary?.text ?? null, summary: laneSummary, error: laneError },
			{ arm: "B_aux", text: auxSummary?.text ?? null, summary: auxSummary, error: auxError },
			{
				arm: "C_deterministic_first",
				text: laneSummary && appendix ? `${laneSummary.text}\n\n${appendix.text}` : null,
				summary: laneSummary,
				error: laneError,
			},
		];

		const transcriptRecord = {
			path: candidate.path,
			sha256_before: before,
			region_chars: regionText.length,
			region_tokens_est: regionTokens,
			probes: probes.length,
			anchors: anchors.length,
			constraints: constraints.length,
			previous_summary: Boolean(preparation.previousSummary),
			appendix_chars: appendix?.text.length ?? 0,
			arms: {} as Record<string, unknown>,
		};

		for (const checkpoint of checkpoints) {
			if (checkpoint.text === null) {
				records.push({ arm: checkpoint.arm, score: null });
				transcriptRecord.arms[checkpoint.arm] = { error: checkpoint.error };
				continue;
			}
			const projected = projectAfterCompaction(outcome.branch as never, {
				summary: checkpoint.text,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			});
			const exact = scoreExactValue(anchors, checkpoint.text, projected.context);
			const constraintMetric = scoreConstraints(constraints, checkpoint.text);
			let continuation: ContinuationMetric | null = null;
			let continuationCostUsd = 0;
			let continuationError: string | null = null;
			if (probes.length > 0) {
				try {
					const deps: ContinuationDeps = {
						models: [laneModel as never],
						complete: (async (model: unknown, context: unknown, options: unknown) => {
							const result = (await runtime.streamSimple(
								model as never,
								context as never,
								options as never,
							)) as { result(): Promise<AssistantMessage> };
							const response = await result.result();
							const reportedCost = response.usage?.cost?.total ?? 0;
							continuationCostUsd += reportedCost > 0 ? reportedCost : lanePrices && response.usage ? sheetCostUsd(response.usage, lanePrices) : 0;
							return response;
						}) as never,
						attempts: args.attempts,
					};
					continuation = await runContinuation(deps, regionText, checkpoint.text, probes);
				} catch (error) {
					continuationError = error instanceof Error ? error.message : String(error);
				}
			}
			const usage = priceUsage(checkpoint.summary!.usage, checkpoint.arm === "B_aux" ? auxPrices : lanePrices);
			const score: ArmTranscriptScore = {
				exact,
				constraints: constraintMetric,
				continuation,
				summaryChars: checkpoint.text.length,
				summaryCostUsd: usage.costUsd,
				summaryCostSource: usage.costSource,
				summaryInputTokens: usage.input,
				summaryCachedTokens: usage.cacheRead,
				summaryOutputTokens: usage.output,
				summaryTokensTotal: usage.input + usage.cacheRead + usage.output,
				cacheHitRate: checkpoint.summary!.cacheHitRate,
				continuationCostUsd,
				error: continuationError,
			};
			records.push({ arm: checkpoint.arm, score });
			transcriptRecord.arms[checkpoint.arm] = {
				exact_recall: exact.recall_summary,
				exact_population: exact.population,
				constraint_survival: constraintMetric.survival_rate,
				constraint_population: constraintMetric.population,
				continuation_compacted: continuation?.compacted_arm_exact ?? null,
				continuation_full: continuation?.full_arm_exact ?? null,
				continuation_probes: continuation?.probes ?? 0,
				summary_chars: checkpoint.text.length,
				summary_cost_usd: usage.costUsd,
				summary_cost_source: usage.costSource,
				summary_cache_hit: checkpoint.summary!.cacheHitRate,
				continuation_cost_usd: continuationCostUsd,
				error: continuationError,
			};
		}

		const after = sha256File(candidate.path);
		if (before !== after) {
			skipped.push({ path: candidate.path, reason: "transcript changed during the run; refusing its scores" });
			// Remove this transcript's scores (exactly three arms are appended per transcript):
			// a live file is not a stable measurement.
			records.splice(Math.max(0, records.length - 3), 3);
			continue;
		}
		transcripts.push(transcriptRecord);
		console.error(
			`[${transcripts.length}] ${candidate.path}: region ${regionTokens} tokens, anchors ${anchors.length}, probes ${probes.length}`,
		);
		if (args.out) {
			// Incremental evidence: a long provider run must not lose the transcripts it
			// already measured. The final write replaces this with the aggregate report.
			writeFileSync(
				args.out,
				JSON.stringify({ partial: true, generated_utc: new Date().toISOString(), transcripts, skipped }, null, 2),
			);
		}
	}

	const aggregates = aggregate(records);
	const best = {
		exact: Math.max(...ARMS.map((arm) => aggregates[arm].exactRecall ?? 0)),
		constraint: Math.max(...ARMS.map((arm) => aggregates[arm].constraintSurvival ?? 0)),
		continuation: Math.max(...ARMS.map((arm) => aggregates[arm].compactedRate ?? 0)),
	};
	const noise = {
		exact_recall_absolute: 0.05,
		constraint_survival_absolute: 0.05,
		continuation_probes_absolute: 1,
	};
	const probePopulation = Math.max(...ARMS.map((arm) => aggregates[arm].probes));
	const withinNoise = (arm: Arm): boolean => {
		const value = aggregates[arm];
		const exactOk = (value.exactRecall ?? 0) >= best.exact - noise.exact_recall_absolute;
		const constraintOk = (value.constraintSurvival ?? 0) >= best.constraint - noise.constraint_survival_absolute;
		const continuationOk =
			(value.compactedRate ?? 0) >= best.continuation - (probePopulation === 0 ? 0 : 1 / probePopulation);
		return exactOk && constraintOk && continuationOk;
	};
	// Cheapest first: A and C both pay one lane call (the appendix is free), B pays the aux.
	// The tie between A and C is broken by exact recall, which is what the appendix buys.
	const order: Arm[] = (["C_deterministic_first", "A_lane", "B_aux"] as Arm[]).sort((left, right) => {
		const leftCost = aggregates[left];
		const rightCost = aggregates[right];
		// The custom provider reports no billed cost, so USD cannot rank arms here.
		// Fall back to measured summary tokens and say so in the report.
		const leftUsd = leftCost.summaryCostUsd > 0 ? leftCost.summaryCostUsd : null;
		const rightUsd = rightCost.summaryCostUsd > 0 ? rightCost.summaryCostUsd : null;
		if (leftUsd !== null && rightUsd !== null) {
			const costDiff = leftUsd - rightUsd;
			if (costDiff !== 0) return costDiff;
		} else {
			const tokenDiff = leftCost.summaryTokensTotal - rightCost.summaryTokensTotal;
			if (tokenDiff !== 0) return tokenDiff;
		}
		return (rightCost.exactRecall ?? 0) - (leftCost.exactRecall ?? 0);
	});
	const eligible = order.filter(withinNoise);
	const choice = eligible[0] ?? order[0]!;
	const noData = transcripts.length === 0;
	const decision = {
		rule:
			"Adopt the CHEAPEST configuration whose exact-recall, constraint-survival and paired-continuation scores are not worse than the best by more than measurement noise.",
		noise,
		pre_registered_population:
			"transcripts with a Pi-computable cut point and a region under --max-region-tokens; probes are the paired-continuation population",
		best,
		within_noise: Object.fromEntries(ARMS.map((arm) => [arm, withinNoise(arm)])),
		chosen: noData ? null : choice,
		chosen_reason: noData
			? "NOT MEASURED: no transcript produced a computable preparation within the bounds; this run is not evidence for or against any configuration."
			: eligible.length > 0
				? `${choice} is the cheapest configuration within noise of the best on all three metrics.`
				: `No configuration was within noise of the best on all three metrics; ${choice} is the best-scoring configuration and must be reviewed before adoption.`,
	};

	const report = {
		schema: 1,
		harness: { name: "phase3-summariser-identity", version: HARNESS_VERSION },
		generated_utc: new Date().toISOString(),
		config: {
			lane: { provider: args.provider, model: args.model, thinking: args.thinking },
			aux: { provider: args.auxProvider, model: args.auxModel, thinking: args.auxThinking },
			prompt_version: SUMMARY_PROMPT_VERSION,
			request_shape: "live prefix unchanged + one appended instruction; tools present, execution denied",
			transcripts_requested: args.limit,
			keep_recent_tokens: args.keepRecentTokens,
			reserve_tokens: args.reserveTokens,
			max_region_tokens: args.maxRegionTokens,
			continuation_probes_per_transcript: args.continuation,
			max_summary_tokens: args.maxSummaryTokens,
			lane_tool_choice_none: args.laneToolChoiceNone,
			aux_tool_choice_none: args.auxToolChoiceNone,
			lane_prices: lanePrices?.source ?? args.lanePrices,
			aux_prices: auxPrices?.source ?? args.auxPrices,
		},
		decision,
		aggregates,
		transcripts,
		skipped,
		limitations: [
			"Recorded transcripts contain no system prompt or tool schema; the summary call here uses the recorded message prefix. Cache-hit numbers are therefore about the recorded prefix, not a live lane request.",
			"Continuation is agent-judged exact match on planted anchor questions, with the lane model as the answering model for every arm; it measures checkpoint state-value, not full lane behaviour.",
			"N is small and stated in transcripts/probes; differences within the noise thresholds are not evidence of a better configuration.",
			"C shares A's summary call; the appendix is deterministic and adds zero provider cost. Its exact-recall advantage is therefore a property of the deterministic layer, not of a stronger model.",
			"Cost is provider-reported when usage.cost.total is positive; a zero-reporting provider is priced from the supplied sheet and labelled costSource sheet, and ranking uses that estimate. NOT PRICED / costSource none means no provider cost and no sheet were available, never that the calls were free. Recorded-prefix cache hits vary by transcript and are not the live production cache-identical shape.",
		],
	};
	if (args.out) {
		mkdirSync(dirname(args.out), { recursive: true });
		writeFileSync(args.out, JSON.stringify(report, null, 2));
	}

	console.log("# Phase 3 summariser identity measurement\n");
	console.log(`Lane: ${args.provider}/${args.model} @ ${args.thinking}  ·  Aux: ${args.auxProvider}/${args.auxModel} @ ${args.auxThinking}`);
	console.log(`Prompt: ${SUMMARY_PROMPT_VERSION}  ·  transcripts ${transcripts.length}  ·  probes/transcript ${args.continuation}\n`);
	console.log("| arm | exact recall | constraint survival | paired continuation | summary cost | cache hit |");
	console.log("|---|---|---|---|---|---|");
	for (const arm of ARMS) {
		const value = aggregates[arm];
		console.log(
			`| ${arm} | ${rate(value.exactRecall)} (${value.exactPresent}/${value.exactPopulation}) | ${rate(value.constraintSurvival)} (${value.constraintSurvived}/${value.constraintPopulation}) | ${rate(value.compactedRate)} (${value.compactedCorrect}/${value.probes}) | ${value.summaryCostUsd > 0 ? money(value.summaryCostUsd) : "NOT PRICED"} · ${value.summaryTokensTotal} tok (${value.summaryCostSource}) | ${rate(value.cacheHitRate)} |`,
		);
	}
	console.log(`\nNoise: exact/constraint ${pctPoints(noise.exact_recall_absolute)}, continuation 1 probe of ${probePopulation}.`);
	console.log(`Best: exact ${rate(best.exact)}, constraint ${rate(best.constraint)}, continuation ${rate(best.continuation)}.`);
	console.log(`\nCHOICE: ${decision.chosen ?? "NOT MEASURED"}`);
	console.log(decision.chosen_reason);
	if (args.out) console.error(`\nwrote ${args.out}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	await main();
}
