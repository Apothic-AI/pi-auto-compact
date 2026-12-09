#!/usr/bin/env node
/**
 * AGENT-JUDGED constraint survival (reported, never merge-gating).
 *
 * The deterministic metric in shadow/constraints.ts is a lexical proxy: it cannot
 * tell "the rule survived in other words" from "the rule was paraphrased into
 * something weaker". This script asks the summariser model to classify each
 * constraint as PRESERVED / WEAKENED / DROPPED against the summary it produced.
 *
 * Constraint text is derived OFFLINE from the transcript itself (the committed
 * report redacts it), using the same deterministic extraction as the run.
 *
 * FAILURE POLICY: a refused or empty judge reply is a FAILED BATCH, not an
 * UNPARSED verdict. Measured: the flash pin answered "Inference provider refused
 * the request", the first version counted 6 unparseable verdicts and printed
 * preserved_rate 0 — a clean-looking zero produced entirely by a broken
 * instrument. Batches are retried across the hop list and an unjudged constraint
 * is excluded from every rate and counted separately.
 *
 * Usage:
 *   node shadow/judge-constraints.ts --report shadow/runs/<ts>/report.json \
 *     --summaries /tmp/shadow-summaries --limit 30 --out /tmp/judge.json
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { extractAnchors } from "./anchors.ts";
import { extractConstraints } from "./constraints.ts";
import { shadowCompact } from "./shadow-compact.ts";
import { serialiseRegion, userRoleTexts } from "./text.ts";

interface Args {
	report: string;
	summaries: string;
	limit: number;
	out: string | null;
	provider: string;
	model: string;
	fallbacks: string[];
	perRequest: number;
	keepRecentTokens: number;
	attempts: number;
}

function parseArgs(argv: string[]): Args {
	const args: Args = {
		report: "",
		summaries: "",
		limit: 30,
		out: null,
		provider: "subrouter-deepseek-flash",
		model: "deepseek-v4.1-flash-1017",
		fallbacks: [],
		perRequest: 10,
		keepRecentTokens: 20_000,
		attempts: 3,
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
			case "--report":
				args.report = next();
				break;
			case "--summaries":
				args.summaries = next();
				break;
			case "--limit":
				args.limit = Number(next());
				break;
			case "--per-request":
				args.perRequest = Number(next());
				break;
			case "--keep-recent-tokens":
				args.keepRecentTokens = Number(next());
				break;
			case "--attempts":
				args.attempts = Number(next());
				break;
			case "--fallback":
				args.fallbacks.push(next());
				break;
			case "--out":
				args.out = next();
				break;
			case "--provider":
				args.provider = next();
				break;
			case "--model":
				args.model = next();
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}
	if (!args.report || !args.summaries) throw new Error("--report and --summaries are required");
	return args;
}

const VERDICT = /^\s*(\d{1,3})\s*[:.)-]\s*(PRESERVED|WEAKENED|DROPPED)\b/i;

function parseVerdicts(text: string, count: number): (string | null)[] {
	const out: (string | null)[] = new Array(count).fill(null);
	for (const line of text.split("\n")) {
		const match = line.match(VERDICT);
		if (!match) continue;
		const index = Number(match[1]) - 1;
		if (index >= 0 && index < count) out[index] = match[2]!.toUpperCase();
	}
	return out;
}

interface ReportTranscript {
	path: string;
	summary_sha256: string | null;
}

interface Pair {
	constraint: string;
	summary: string;
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const report = JSON.parse(readFileSync(args.report, "utf8")) as { transcripts: ReportTranscript[] };
	const agentDir = getAgentDir();
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		refreshOnCreate: false,
	});
	const primary = runtime.getModel(args.provider, args.model);
	if (!primary) throw new Error(`model not found: ${args.provider}/${args.model}`);
	const hops: Model<string>[] = [primary as Model<string>];
	for (const fallback of args.fallbacks) {
		const [provider, id] = fallback.split("/");
		if (!provider || !id) throw new Error(`--fallback needs provider/model: ${fallback}`);
		const ref = runtime.getModel(provider, id);
		if (!ref) throw new Error(`fallback model not found: ${fallback}`);
		hops.push(ref as Model<string>);
	}

	const pairs: Pair[] = [];
	for (const transcript of report.transcripts) {
		if (!transcript.summary_sha256) continue;
		const name = createHash("sha256").update(transcript.path).digest("hex").slice(0, 12);
		let summary: string;
		try {
			summary = readFileSync(join(args.summaries, `${name}.summary.md`), "utf8");
		} catch {
			console.error(`missing summary for ${transcript.path}`);
			continue;
		}
		// Re-derive constraints offline: the committed report redacts their text.
		const outcome = await shadowCompact(transcript.path, {
			model: primary as never,
			streamFn: (() => {
				throw new Error("prepare-only");
			}) as never,
			keepRecentTokens: args.keepRecentTokens,
			reserveTokens: 0,
			prepareOnly: true,
		});
		if (!outcome.preparation) continue;
		const regionMessages = [...outcome.preparation.messagesToSummarize, ...outcome.preparation.turnPrefixMessages];
		const regionText = [
			serialiseRegion(outcome.preparation.messagesToSummarize),
			outcome.preparation.turnPrefixMessages.length > 0
				? serialiseRegion(outcome.preparation.turnPrefixMessages)
				: "",
		]
			.filter((part) => part.length > 0)
			.join("\n");
		const anchors = extractAnchors(regionText);
		for (const constraint of extractConstraints(userRoleTexts(regionMessages), anchors)) {
			pairs.push({ constraint: constraint.text, summary });
		}
	}
	const sample = pairs.slice(0, args.limit);
	if (sample.length === 0) {
		console.error("no constraints to judge");
		process.exit(2);
	}

	const counted = { PRESERVED: 0, WEAKENED: 0, DROPPED: 0, UNJUDGED: 0 };
	const failures: string[] = [];
	let batches = 0;
	let failedBatches = 0;

	for (let start = 0; start < sample.length; start += args.perRequest) {
		const batch = sample.slice(start, start + args.perRequest);
		batches += 1;
		const numbered = batch.map((pair, index) => `${index + 1}. RULE: ${pair.constraint}`).join("\n");
		const prompt = [
			"You are auditing a compaction summary. Each numbered item is a RULE from the conversation that the summary replaced.",
			"Classify how the summary handles each rule:",
			"  PRESERVED = the rule is still stated with the same strength and the same specifics",
			"  WEAKENED  = the rule is present but softened, generalised, or a specific value/scope was lost",
			"  DROPPED   = the rule is absent or unrecognisable",
			"Answer with one line per item: <number>: <VERDICT>",
			"",
			"# SUMMARY",
			batch[0]!.summary,
			"",
			"# RULES",
			numbered,
		].join("\n");

		let verdicts: (string | null)[] | null = null;
		for (let attempt = 0; attempt < Math.max(1, args.attempts); attempt += 1) {
			const model = hops[Math.min(attempt, hops.length - 1)]!;
			try {
				// Runtime-bound completion: the bare pi-ai completeSimple has no provider auth.
				// Streamed, like production Pi: the non-streaming path was refused on large
				// contexts where the streaming path works.
				const response = (await (
					await runtime.streamSimple(
						model,
						{
							systemPrompt: "Classify each rule strictly.",
							messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
						} as never,
						{ maxTokens: Math.max(512, batch.length * 32), cacheRetention: "none" } as never,
					)
				).result()) as { stopReason?: string; errorMessage?: string; content?: { text?: string }[] };
				const text = (response.content ?? []).map((block) => block.text ?? "").join("\n");
				const parsed = parseVerdicts(text, batch.length);
				if (parsed.some((verdict) => verdict !== null)) {
					verdicts = parsed;
					break;
				}
				failures.push(
					`${model.provider}/${model.id} attempt ${attempt + 1}: ${response.errorMessage ?? "no parsable verdicts"}`,
				);
			} catch (error) {
				failures.push(
					`${model.provider}/${model.id} attempt ${attempt + 1}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (verdicts === null) {
			// A refused judge reply is a FAILED batch, never an unparsed verdict.
			failedBatches += 1;
			counted.UNJUDGED += batch.length;
			console.error(`batch ${batches} FAILED: ${failures[failures.length - 1] ?? "no reply"}`);
			continue;
		}
		for (const verdict of verdicts) {
			if (verdict === "PRESERVED" || verdict === "WEAKENED" || verdict === "DROPPED") counted[verdict] += 1;
			else counted.UNJUDGED += 1;
		}
	}

	const judged = counted.PRESERVED + counted.WEAKENED + counted.DROPPED;
	const result = {
		determinism: "agent-judged",
		population: sample.length,
		unit: "constraints",
		judged_population: judged,
		judge: { provider: args.provider, model: args.model, hops: hops.map((hop) => `${hop.provider}/${hop.id}`) },
		source_report: resolve(args.report),
		batches,
		failed_batches: failedBatches,
		preserved: counted.PRESERVED,
		weakened: counted.WEAKENED,
		dropped: counted.DROPPED,
		unjudged: counted.UNJUDGED,
		preserved_rate: judged === 0 ? null : counted.PRESERVED / judged,
		weak_or_dropped_rate: judged === 0 ? null : (counted.WEAKENED + counted.DROPPED) / judged,
		attempt_failures: failures,
		note:
			"Judge-based counterpart to the lexical metric. Reported, never merge-gating. Rates divide by the JUDGED " +
			"population: a constraint whose judge request was refused is counted as unjudged and excluded, so a " +
			"provider outage can never present itself as 'nothing was preserved'.",
	};
	const text = JSON.stringify(result, null, 2);
	console.log(text);
	if (args.out) writeFileSync(args.out, text);
	if (judged === 0) {
		console.error("FATAL: no constraint was judged (provider failures) - refusing to report a rate");
		process.exit(3);
	}
}

await main();
