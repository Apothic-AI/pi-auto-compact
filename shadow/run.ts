#!/usr/bin/env node
/**
 * Shadow-compaction measurement CLI.
 *
 * Runs Pi's own compaction against recorded lane transcripts WITHOUT applying
 * anything, then scores six metrics separately. See shadow/README.md for what it
 * can and cannot measure.
 *
 * Usage:
 *   node shadow/run.ts --dry-run                  # no provider calls
 *   node shadow/run.ts --limit 6 --continuation 8 --prices shadow/prices-deepseek-flash.json
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { extractAnchors, scoreExactValue } from "./anchors.ts";
import { extractConstraints, scoreConstraints } from "./constraints.ts";
import { buildProbes, runContinuation } from "./continuation.ts";
import { computeCost, type Prices } from "./cost.ts";
import { mergeConstraints, mergeExactValue, mergeSupersession, recurringMetric } from "./score.ts";
import { projectAfterCompaction, shadowCompact, sha256File } from "./shadow-compact.ts";
import { extractSupersessionChains, scoreSupersession } from "./supersession.ts";
import { serialiseRegion, userRoleTexts } from "./text.ts";
import type {
	AppliesNothingProof,
	ConstraintMetric,
	ContinuationMetric,
	CostMetric,
	ExactValueMetric,
	RecurringMetric,
	ShadowReport,
	SupersessionMetric,
	TranscriptReport,
	UsageSample,
} from "./types.ts";

export const HARNESS_VERSION = "0.1.0";

interface Args {
	transcripts: string[];
	sessionsDir: string;
	limit: number;
	maxFileBytes: number;
	maxRegionTokens: number;
	filters: string[];
	provider: string;
	model: string;
	thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	keepRecentTokens: number;
	reserveTokens: number;
	continuation: number;
	continuationMaxChars: number;
	attempts: number;
	fallbacks: string[];
	dryRun: boolean;
	out: string | null;
	emitSummaries: string | null;
	prices: string | null;
	quiet: boolean;
	/** Re-score existing summaries instead of generating them. */
	replaySummaries: string | null;
}

function parseArgs(argv: string[]): Args {
	const args: Args = {
		transcripts: [],
		sessionsDir: join(homedir(), ".pi/agent/sessions"),
		limit: 4,
		maxFileBytes: 40 * 1024 * 1024,
		maxRegionTokens: 160_000,
		filters: [],
		provider: "subrouter-deepseek-flash",
		model: "deepseek-v4.1-flash-1017",
		thinking: "off",
		keepRecentTokens: 20_000,
		reserveTokens: 0,
		continuation: 8,
		continuationMaxChars: 400_000,
		attempts: 3,
		fallbacks: [],
		dryRun: false,
		out: null,
		emitSummaries: null,
		prices: null,
		quiet: false,
		replaySummaries: null,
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
			case "--filter":
				args.filters.push(next());
				break;
			case "--max-file-bytes":
				args.maxFileBytes = Number(next());
				break;
			case "--max-region-tokens":
				args.maxRegionTokens = Number(next());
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
			case "--keep-recent-tokens":
				args.keepRecentTokens = Number(next());
				break;
			case "--reserve-tokens":
				args.reserveTokens = Number(next());
				break;
			case "--continuation":
				args.continuation = Number(next());
				break;
			case "--continuation-max-chars":
				args.continuationMaxChars = Number(next());
				break;
			case "--attempts":
				args.attempts = Number(next());
				break;
			case "--fallback":
				args.fallbacks.push(next());
				break;
			case "--dry-run":
				args.dryRun = true;
				break;
			case "--out":
				args.out = next();
				break;
			case "--emit-summaries":
				args.emitSummaries = next();
				break;
			case "--prices":
				args.prices = next();
				break;
			case "--quiet":
				args.quiet = true;
				break;
			case "--replay-summaries":
				args.replaySummaries = next();
				break;
			case "--help":
			case "-h":
				console.log(
					[
						"node shadow/run.ts [options]",
						"  --transcript <path>        add an explicit transcript (repeatable)",
						"  --sessions-dir <dir>       session root (default ~/.pi/agent/sessions)",
						"  --limit <n>                max transcripts (default 4)",
						"  --max-region-tokens <n>    skip transcripts above this compacted-region size (default 160000)",
						"  --filter <substring>       keep only transcripts containing this text (repeatable)",
						"  --provider/--model         summariser (default subrouter-deepseek-flash/deepseek-v4.1-flash-1017)",
						"  --thinking <level>         summariser thinking level (default off)",
						"  --keep-recent-tokens <n>   Pi compaction setting (default 20000)",
						"  --continuation <n>         paired-continuation probes per transcript, 0 disables (default 8)",
						"  --attempts <n>             attempts per transcript across the hop list (default 3)",
						"  --fallback <provider/model> fallback hop, repeatable (fleet chain order)",
						"  --dry-run                  prepare + extract anchors only; no provider calls",
						"  --prices <json>            {input,cached_input,output,source} USD per 1M tokens",
						"  --out <json>               write the machine-readable report",
						"  --emit-summaries <dir>     write summaries OUTSIDE the repo for inspection",
						"  --quiet                    suppress the markdown summary",
						"  --replay-summaries <dir>   re-score summaries already in <dir>; no provider calls",
					].join("\n"),
				);
				process.exit(0);
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}
	return args;
}

interface Candidate {
	path: string;
	bytes: number;
	mtimeMs: number;
}

/** Transcripts are selected BY CONTENT (the fleet compacted them), never by directory name. */
export function discoverTranscripts(args: Pick<Args, "transcripts" | "sessionsDir" | "limit" | "maxFileBytes" | "filters">): Candidate[] {
	if (args.transcripts.length > 0) {
		return args.transcripts.map((path) => {
			const info = statSync(path);
			return { path, bytes: info.size, mtimeMs: info.mtimeMs };
		});
	}
	const found: Candidate[] = [];
	const walk = (dir: string): void => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of entries) {
			const full = join(dir, name);
			let info: ReturnType<typeof statSync>;
			try {
				info = statSync(full);
			} catch {
				continue;
			}
			if (info.isDirectory()) {
				walk(full);
				continue;
			}
			if (!name.endsWith(".jsonl")) continue;
			if (info.size > args.maxFileBytes) continue;
			found.push({ path: full, bytes: info.size, mtimeMs: info.mtimeMs });
		}
	};
	walk(args.sessionsDir);
	const compactable = found.filter((candidate) => {
		try {
			const text = readFileSync(candidate.path, "utf8");
			if (!text.includes('"type":"compaction"')) return false;
			return args.filters.every((filter) => text.includes(filter));
		} catch {
			return false;
		}
	});
	compactable.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return compactable.slice(0, args.limit);
}

function loadPrices(path: string | null): Prices | null {
	if (!path) return null;
	const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Prices>;
	if (typeof raw.input !== "number" || typeof raw.output !== "number" || typeof raw.cached_input !== "number") {
		throw new Error(`prices file must carry numeric input, cached_input and output: ${path}`);
	}
	return {
		input: raw.input,
		cached_input: raw.cached_input,
		...(typeof raw.cache_write_input === "number" ? { cache_write_input: raw.cache_write_input } : {}),
		output: raw.output,
		source: raw.source ?? path,
	};
}

function usageSample(usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number } | undefined): UsageSample | null {
	if (!usage) return null;
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead ?? 0,
		cacheWrite: usage.cacheWrite ?? 0,
		totalTokens: usage.totalTokens ?? usage.input + usage.output,
	};
}

function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

function mergeRecurring(metrics: RecurringMetric[]): RecurringMetric {
	const recurringPopulation = metrics.reduce((sum, metric) => sum + metric.recurring_population, 0);
	const oneshotPopulation = metrics.reduce((sum, metric) => sum + metric.oneshot_population, 0);
	const recurringPresent = metrics.reduce((sum, metric) => sum + (metric.recurring_recall_summary ?? 0) * metric.recurring_population, 0);
	const oneshotPresent = metrics.reduce((sum, metric) => sum + (metric.oneshot_recall_summary ?? 0) * metric.oneshot_population, 0);
	const recurringRate = recurringPopulation === 0 ? null : recurringPresent / recurringPopulation;
	const oneshotRate = oneshotPopulation === 0 ? null : oneshotPresent / oneshotPopulation;
	return {
		determinism: "deterministic",
		recurrence_threshold: metrics[0]?.recurrence_threshold ?? 3,
		recurring_population: recurringPopulation,
		recurring_recall_summary: recurringRate,
		oneshot_population: oneshotPopulation,
		oneshot_recall_summary: oneshotRate,
		delta: recurringRate === null || oneshotRate === null ? null : recurringRate - oneshotRate,
		error_direction: metrics[0]?.error_direction ?? "NOT STATED",
		note: "Pooled: population-weighted across transcripts.",
	};
}

function mergeContinuation(metrics: ContinuationMetric[]): ContinuationMetric | null {
	if (metrics.length === 0) return null;
	const probes = metrics.reduce((sum, metric) => sum + metric.probes, 0);
	const both = metrics.reduce((sum, metric) => sum + metric.both, 0);
	const fullOnly = metrics.reduce((sum, metric) => sum + metric.full_only, 0);
	const compactedOnly = metrics.reduce((sum, metric) => sum + metric.compacted_only, 0);
	const neither = metrics.reduce((sum, metric) => sum + metric.neither, 0);
	return {
		determinism: "agent-judged",
		probes,
		unit: "probes",
		full_arm_exact: probes === 0 ? null : (both + fullOnly) / probes,
		compacted_arm_exact: probes === 0 ? null : (both + compactedOnly) / probes,
		both,
		full_only: fullOnly,
		compacted_only: compactedOnly,
		neither,
		answered_probes: metrics.reduce((sum, metric) => sum + metric.answered_probes, 0),
		attempt_failures: metrics.flatMap((metric) => metric.attempt_failures),
		attempts_total: metrics.reduce((sum, metric) => sum + metric.attempts_total, 0),
		attempts_refused: metrics.reduce((sum, metric) => sum + metric.attempts_refused, 0),
		first_refusal_input_chars: metrics.find((metric) => metric.first_refusal_input_chars !== null)?.first_refusal_input_chars ?? null,
		refusal_texts: metrics.flatMap((metric) => metric.refusal_texts),
		error_direction: metrics[0]?.error_direction ?? "NOT STATED",
		answers: metrics.flatMap((metric) => metric.answers),
		note: "Pooled across transcripts; one batched request per arm per transcript.",
	};
}

function mergeCost(metrics: CostMetric[]): CostMetric {
	const sum = (pick: (metric: CostMetric) => number | null): number | null => {
		const values = metrics.map(pick).filter((value): value is number => value !== null);
		return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
	};
	const usages = metrics.map((metric) => metric.summarisation_usage).filter((usage): usage is UsageSample => usage !== null);
	const usage: UsageSample | null =
		usages.length === 0
			? null
			: {
					input: usages.reduce((total, item) => total + item.input, 0),
					output: usages.reduce((total, item) => total + item.output, 0),
					cacheRead: usages.reduce((total, item) => total + item.cacheRead, 0),
					cacheWrite: usages.reduce((total, item) => total + item.cacheWrite, 0),
					totalTokens: usages.reduce((total, item) => total + item.totalTokens, 0),
				};
	const inputTotal = usage ? usage.input + usage.cacheRead : 0;
	return {
		determinism: "deterministic",
		prices_source: metrics[0]?.prices_source ?? null,
		tokens_before: sum((metric) => metric.tokens_before),
		tokens_after: sum((metric) => metric.tokens_after),
		tokens_reclaimed: sum((metric) => metric.tokens_reclaimed),
		summary_tokens: sum((metric) => metric.summary_tokens),
		summarisation_usage: usage,
		summarisation_cache_hit: usage && inputTotal > 0 ? usage.cacheRead / inputTotal : null,
		prefix_bust_cost: sum((metric) => metric.prefix_bust_cost),
		summarisation_cost: sum((metric) => metric.summarisation_cost),
		amortisation_turns: median(metrics.map((metric) => metric.amortisation_turns).filter((value): value is number => value !== null)),
		error_direction: metrics[0]?.error_direction ?? "NOT STATED",
		note: "Pooled: token fields summed; amortisation_turns is the median across transcripts.",
	};
}

function printMarkdown(report: ShadowReport, skipped: { path: string; reason: string }[]): void {
	const pct = (value: number | null): string => (value === null ? "NOT MEASURED" : `${(value * 100).toFixed(1)}%`);
	const num = (value: number | null): string => (value === null ? "NOT MEASURED" : String(value));
	const lines: string[] = [];
	lines.push("# Shadow compaction baseline");
	lines.push("");
	lines.push(`- harness ${report.harness.version}, generated ${report.generated_utc}`);
	lines.push(
		`- summariser: ${report.summariser ? `${report.summariser.provider}/${report.summariser.model} (thinking ${report.summariser.thinking})` : "none (dry run)"}`,
	);
	lines.push(
		`- applies-nothing proof: ${report.harness.applies_nothing_proof.unchanged ? "PASS (transcript digests unchanged)" : "FAIL"}`,
	);
	for (const disclosure of report.harness.stand_in_disclosures) lines.push(`- disclosure: ${disclosure}`);
	lines.push("");
	lines.push("## (a) Exact-value recall (deterministic)");
	lines.push(
		`population ${report.aggregate.exact_value.population} anchors · summary recall ${pct(report.aggregate.exact_value.recall_summary)} · corrupted ${report.aggregate.exact_value.corrupted_total}`,
	);
	for (const category of report.aggregate.exact_value.categories) {
		lines.push(
			`- ${category.category}: ${category.present}/${category.total} (${pct(category.total === 0 ? null : category.present / category.total)}), corrupted ${category.corrupted}`,
		);
	}
	lines.push("");
	lines.push("## (b) Recurring detail (deterministic)");
	lines.push(
		`- recurring (>=${report.aggregate.recurring.recurrence_threshold}x): ${report.aggregate.recurring.recurring_population} anchors at ${pct(report.aggregate.recurring.recurring_recall_summary)}`,
	);
	lines.push(`- one-shot: ${report.aggregate.recurring.oneshot_population} anchors at ${pct(report.aggregate.recurring.oneshot_recall_summary)}`);
	lines.push(
		`- delta: ${report.aggregate.recurring.delta === null ? "NOT MEASURED" : report.aggregate.recurring.delta.toFixed(3)}`,
	);
	lines.push("");
	lines.push("## (c) Constraint survival (deterministic)");
	lines.push(
		`- constraints ${report.aggregate.constraints.population} · survived ${pct(report.aggregate.constraints.survival_rate)} · median lexical ${report.aggregate.constraints.median_lexical === null ? "NOT MEASURED" : report.aggregate.constraints.median_lexical.toFixed(2)}`,
	);
	lines.push(
		`- exact anchors inside constraints: ${report.aggregate.constraints.exact_anchor_population} at ${pct(report.aggregate.constraints.exact_anchor_recall)}`,
	);
	lines.push("");
	lines.push("## (d) Paired continuation (agent-judged, not gating)");
	if (report.aggregate.continuation) {
		const cont = report.aggregate.continuation;
		lines.push(
			`- ${cont.probes} probes: full history ${pct(cont.full_arm_exact)} vs compacted ${pct(cont.compacted_arm_exact)} · both ${cont.both}, full-only ${cont.full_only}, compacted-only ${cont.compacted_only}, neither ${cont.neither}`,
		);
	} else {
		lines.push("- NOT MEASURED (disabled or no eligible transcript)");
	}
	lines.push("");
	lines.push("## (e) Cache hit and effective cost (deterministic)");
	const cost = report.aggregate.cost;
	lines.push(`- tokens before ${num(cost.tokens_before)} · after ${num(cost.tokens_after)} · reclaimed ${num(cost.tokens_reclaimed)}`);
	lines.push(
		`- summarisation usage (provider): ${cost.summarisation_usage ? JSON.stringify(cost.summarisation_usage) : "NOT MEASURED"} · cache hit ${pct(cost.summarisation_cache_hit)}`,
	);
	lines.push(
		`- prices ${cost.prices_source ?? "NOT SUPPLIED"} · summary cost ${num(cost.summarisation_cost)} · prefix-bust ${num(cost.prefix_bust_cost)} · amortisation turns ${num(cost.amortisation_turns)}`,
	);
	lines.push("");
	lines.push("## (f) Supersession traps (deterministic)");
	lines.push(
		`- chains ${report.aggregate.supersession.population} · active value present ${pct(report.aggregate.supersession.active_present_rate)} · superseded presented as current ${pct(report.aggregate.supersession.resurrection_rate)}`,
	);
	lines.push(
		`- multi-hop (>=3 values): ${report.aggregate.supersession.multihop_population} chains · active ${pct(report.aggregate.supersession.multihop_active_present_rate)} · resurrection ${pct(report.aggregate.supersession.multihop_resurrection_rate)}`,
	);
	lines.push("");
	lines.push("## Per transcript");
	for (const transcript of report.transcripts) {
		const prep = transcript.preparation;
		lines.push(
			`- ${transcript.path}: ${
				prep
					? `${prep.messages_to_summarize}+${prep.turn_prefix_messages} msgs, tokensBefore ${prep.tokens_before}, hop ${transcript.summariser_hop ?? "none"}, summary ${transcript.summary_chars} chars`
					: "NOT MEASURED"
			}`,
		);
	}
	if (skipped.length > 0) {
		lines.push("");
		lines.push("## Skipped");
		for (const item of skipped) lines.push(`- ${item.path}: ${item.reason}`);
	}
	console.log(lines.join("\n"));
}

async function resolveModel(args: Args): Promise<{ runtime: ModelRuntime; model: Model<string> }> {
	const agentDir = getAgentDir();
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		refreshOnCreate: false,
	});
	const model = runtime.getModel(args.provider, args.model);
	if (!model) throw new Error(`model not found: ${args.provider}/${args.model}`);
	return { runtime, model: model as Model<string> };
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const prices = loadPrices(args.prices);
	const candidates = discoverTranscripts(args);
	if (candidates.length === 0) {
		console.error("no transcripts found; pass --transcript <path>");
		process.exit(2);
	}

	let runtime: ModelRuntime | null = null;
	let model: Model<string> | null = null;
	const hops: { provider: string; model: string; modelRef: Model<string> }[] = [];
	if (!args.dryRun) {
		const resolved = await resolveModel(args);
		runtime = resolved.runtime;
		model = resolved.model;
		hops.push({ provider: args.provider, model: args.model, modelRef: resolved.model });
		for (const fallback of args.fallbacks) {
			const [provider, id] = fallback.split("/");
			if (!provider || !id) throw new Error(`--fallback needs provider/model: ${fallback}`);
			const ref = resolved.runtime.getModel(provider, id);
			if (!ref) throw new Error(`fallback model not found: ${fallback}`);
			hops.push({ provider, model: id, modelRef: ref as Model<string> });
		}
	}

	const reports: TranscriptReport[] = [];
	const skipped: { path: string; reason: string }[] = [];
	let proofsOk = true;

	for (const candidate of candidates) {
		const before = sha256File(candidate.path);
		// TRUE pre-provider heartbeat: shadowCompact() performs the summarisation call,
		// so without this line a slow or retrying summary is indistinguishable from a
		// hung process (measured: minutes of an empty log).
		console.error(`[${reports.length + 1}/${candidates.length}] prepare ${candidate.path}`);
		const attemptErrors: string[] = [];
		let hop: { provider: string; model: string } | null = args.dryRun ? null : (hops[0] ?? null);
		let outcome = await shadowCompact(candidate.path, {
			streamFn: (streamModel, context, options) =>
				(runtime as ModelRuntime).streamSimple(streamModel, context as never, options as never),
			model: (model ?? ({} as Model<string>)) as Model<string>,
			keepRecentTokens: args.keepRecentTokens,
			reserveTokens: args.reserveTokens,
			thinkingLevel: args.thinking,
			prepareOnly: args.dryRun || args.replaySummaries !== null,
		});
		// A summarisation can die at the provider (measured: upstream first stream event
		// timeout, no available channel, provider refusal). Attempts walk the hop list,
		// which is the fleet's own fallback behaviour, and every failure is recorded.
		// Replay and dry runs never re-enter the provider: a prepare-only outcome has a
		// null result by design, and without this guard the retry loop summarised for
		// real (measured: a "replay" that spent 10 minutes on provider calls).
		const generating = !args.dryRun && args.replaySummaries === null;
		for (let attempt = 1; generating && outcome.result === null && attempt < args.attempts; attempt += 1) {
			attemptErrors.push(`${hop?.provider ?? "?"}: ${outcome.failure ?? "unknown"}`);
			const nextHop = hops[Math.min(attempt, hops.length - 1)]!;
			outcome = await shadowCompact(candidate.path, {
				streamFn: (streamModel, context, options) =>
					(runtime as ModelRuntime).streamSimple(streamModel, context as never, options as never),
				model: nextHop.modelRef,
				keepRecentTokens: args.keepRecentTokens,
				reserveTokens: args.reserveTokens,
				thinkingLevel: args.thinking,
			});
			if (outcome.result !== null) hop = nextHop;
		}
		const after = sha256File(candidate.path);
		proofsOk = proofsOk && before === after;

		const preparation = outcome.preparation;
		if (!preparation) {
			skipped.push({ path: candidate.path, reason: outcome.failure ?? "no preparation" });
			continue;
		}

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

		const anchors = extractAnchors(regionText);
		console.error(
			`[${reports.length + 1}/${candidates.length}] summarised region=${regionText.length} chars ` +
				`anchors=${anchors.length} ` +
				`summary=${args.replaySummaries !== null ? "REPLAYED" : `${outcome.result?.summary.length ?? 0} chars`} ` +
				`hop=${hop?.provider ?? "dry-run"} failures=${attemptErrors.length} (continuation next)`,
		);
		const chains = extractSupersessionChains(regionText);
		const constraints = extractConstraints(userRoleTexts(regionMessages), anchors);

		let summary = outcome.result?.summary ?? null;
		let contextAfter = outcome.contextAfter;
		let tokensAfter = outcome.tokensAfter;
		if (args.replaySummaries !== null) {
			// Re-scoring mode: take the summary that was generated earlier and score it
			// with the CURRENT scorers, so a fixed metric can be re-measured without
			// paying the provider again. Nothing is generated and nothing is applied.
			const name = createHash("sha256").update(candidate.path).digest("hex").slice(0, 12);
			try {
				summary = readFileSync(join(args.replaySummaries, `${name}.summary.md`), "utf8");
				const projected = projectAfterCompaction(
					outcome.branch,
					{
						summary,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					},
				);
				tokensAfter = projected.tokens;
				contextAfter = projected.context;
			} catch (error) {
				skipped.push({
					path: candidate.path,
					reason: `replay: no summary in ${args.replaySummaries} (${error instanceof Error ? error.message : String(error)})`,
				});
				continue;
			}
		}
		let continuationFailure: string | null = null;
		if (summary !== null && args.emitSummaries) {
			mkdirSync(args.emitSummaries, { recursive: true });
			const name = createHash("sha256").update(candidate.path).digest("hex").slice(0, 12);
			writeFileSync(join(args.emitSummaries, `${name}.summary.md`), summary);
		}
		let exact: ExactValueMetric | null = null;
		let recurring: RecurringMetric | null = null;
		let constraintMetric: ConstraintMetric | null = null;
		let supersession: SupersessionMetric | null = null;
		let continuation: ContinuationMetric | null = null;
		let cost: CostMetric | null = null;

		if (summary !== null) {
			exact = scoreExactValue(anchors, summary, contextAfter);
			recurring = recurringMetric(anchors, summary);
			constraintMetric = scoreConstraints(constraints, summary);
			supersession = scoreSupersession(chains, summary);
			cost = computeCost({
				tokensBefore: preparation.tokensBefore,
				tokensAfter,
				summaryTokens: Math.ceil(summary.length / 4),
				usage: usageSample(outcome.result?.usage),
				prices,
			});
			if (args.continuation > 0 && model && runtime) {
				if (regionText.length > args.continuationMaxChars) {
					continuationFailure = `region ${regionText.length} chars exceeds --continuation-max-chars ${args.continuationMaxChars} (cost bound)`;
				}
				const probes =
					continuationFailure === null ? buildProbes(regionText, anchors, { maxProbes: args.continuation }) : [];
				if (probes.length > 0) {
					// A provider failure in one arm must not destroy the whole baseline: the
					// measurement is reported as NOT MEASURED with the provider's own message.
					try {
						continuation = await runContinuation(
							{
								models: hops.map((hop) => hop.modelRef),
								// Streamed, like production Pi: compaction's own summarisation
								// path calls streamFn(...).result(). Measured: the non-streaming
								// call was refused outright on ~100k-token contexts where the
								// streaming path is what the fleet actually uses.
								complete: (async (streamModel: unknown, context: unknown, options: unknown) =>
									(await runtime!.streamSimple(streamModel as never, context as never, options as never)).result()) as never,
								attempts: Math.max(2, args.attempts),
							},
							regionText,
							summary,
							probes,
						);
					} catch (error) {
						continuationFailure = error instanceof Error ? error.message : String(error);
						console.error(`  continuation NOT MEASURED: ${continuationFailure}`);
					}
				}
			}
			// Persist the summary BEFORE the continuation arm: it is evidence that the
			// summarisation succeeded, and continuation is the slowest step.
		}

		reports.push({
			path: candidate.path,
			sha256_before: before,
			sha256_after: after,
			entries: outcome.entries,
			entries_by_type: outcome.entriesByType,
			preparation: {
				tokens_before: preparation.tokensBefore,
				messages_to_summarize: preparation.messagesToSummarize.length,
				turn_prefix_messages: preparation.turnPrefixMessages.length,
				is_split_turn: preparation.isSplitTurn,
				first_kept_entry_id: preparation.firstKeptEntryId,
				previous_summary_chars: preparation.previousSummary?.length ?? 0,
				keep_recent_tokens: preparation.settings.keepRecentTokens,
				reserve_tokens: preparation.settings.reserveTokens,
			},
			summary_chars: summary?.length ?? null,
			summary_sha256: summary ? createHash("sha256").update(summary).digest("hex") : null,
			summary_failure: outcome.failure,
			continuation_failure: continuationFailure,
			summariser_hop: summary !== null && hop ? `${hop.provider}/${hop.model}` : null,
			attempt_errors: attemptErrors,
			region_chars: regionText.length,
			metrics: { exact_value: exact, recurring, constraints: constraintMetric, supersession, cost, continuation },
		});
		if (args.out) {
			// Write incrementally: a crash or provider failure later must not lose the
			// transcripts already measured.
			writeFileSync(
				args.out,
				JSON.stringify({ partial: true, generated_utc: new Date().toISOString(), transcripts: reports, skipped }, null, 2),
			);
		}
		console.error(
			`[${reports.length}/${candidates.length}] ${candidate.path}: region ${regionText.length} chars, ` +
				`summary ${summary ? `${summary.length} chars` : (outcome.failure ?? "none")}, anchors ${anchors.length}`,
		);
	}

	const measured = reports.filter((report) => report.metrics.exact_value !== null);
	const aggregate = {
		transcripts: measured.length,
		exact_value: mergeExactValue(measured.map((report) => report.metrics.exact_value!)),
		recurring: mergeRecurring(measured.map((report) => report.metrics.recurring!)),
		constraints: mergeConstraints(measured.map((report) => report.metrics.constraints!)),
		continuation: mergeContinuation(measured.map((report) => report.metrics.continuation).filter((item): item is ContinuationMetric => item !== null)),
		cost: mergeCost(measured.map((report) => report.metrics.cost!)),
		supersession: mergeSupersession(measured.map((report) => report.metrics.supersession!)),
	};

	const proof: AppliesNothingProof = {
		before: reports[0]?.sha256_before ?? "",
		after: reports[0]?.sha256_after ?? "",
		entries_before: reports[0]?.entries ?? 0,
		entries_after: reports[0]?.entries ?? 0,
		unchanged: proofsOk,
	};

	const report: ShadowReport = {
		schema: 1,
		generated_utc: new Date().toISOString(),
		harness: {
			version: HARNESS_VERSION,
			applies_nothing_proof: proof,
			stand_in_disclosures: [
				"Uses Pi's production prepareCompaction() and compact(); applies nothing (never calls appendCompaction).",
				"Substitutes the summariser model/stream function and the compaction settings.",
				"Recorded transcripts are REPLAYED, not live lanes: no threshold trigger, no prepareNextTurn timing, no extension hooks, no live system prompt or tool schema.",
				"Region text is Pi's own serialised summarisation input, including its 2000-char tool-result truncation.",
			],
		},
		summariser: args.dryRun || !model ? null : { provider: args.provider, model: args.model, thinking: args.thinking },
		transcripts: reports,
		aggregate,
	};

	// The committed artifact keeps per-probe correctness but NOT the raw answer or
	// expected text: those are transcript values and do not need to travel.
	const redacted = {
		...report,
		transcripts: report.transcripts.map((transcript) => ({
			...transcript,
			metrics: {
				...transcript.metrics,
				// Constraint sentences are transcript content: keep the scores and the
				// marker, drop the verbatim text from the committed artifact.
				constraints: transcript.metrics.constraints
					? {
							...transcript.metrics.constraints,
							details: transcript.metrics.constraints.details.map((detail) => ({
								...detail,
								constraint: { ...detail.constraint, text: "" },
							})),
						}
					: null,
				continuation: transcript.metrics.continuation
					? {
							...transcript.metrics.continuation,
							answers: transcript.metrics.continuation.answers.map((answer) => ({
								probe_id: answer.probe.id,
								category: answer.probe.anchor.category,
								full_correct: answer.full_correct,
								compacted_correct: answer.compacted_correct,
							})),
						}
					: null,
			},
		})),
	};
	const json = JSON.stringify({ ...redacted, skipped }, null, 2);
	if (args.out) {
		mkdirSync(join(args.out, ".."), { recursive: true });
		writeFileSync(args.out, json);
	}
	if (!args.quiet) printMarkdown(report, skipped);
	if (!proofsOk) {
		console.error("FATAL: a transcript file changed during the shadow run - refusing to report");
		process.exit(3);
	}
	if (args.out) console.error(`wrote ${args.out}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	await main();
}
