#!/usr/bin/env node
/**
 * AGENT-JUDGED constraint survival (reported, never merge-gating).
 *
 * The deterministic metric in shadow/constraints.ts is a lexical proxy: it cannot
 * tell "the rule survived in different words" from "the rule was paraphrased into
 * something weaker". This script asks the summariser model to classify each
 * constraint as PRESERVED / WEAKENED / DROPPED against the summary it produced,
 * so the epic gets a second, judgment-based number beside the lexical one.
 *
 * Usage:
 *   node shadow/judge-constraints.ts --report /tmp/private-report.json \
 *     --summaries /tmp/shadow-summaries --limit 30 --out /tmp/judge.json
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { Model } from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";

interface Args {
	report: string;
	summaries: string;
	limit: number;
	out: string | null;
	provider: string;
	model: string;
	perRequest: number;
}

function parseArgs(argv: string[]): Args {
	const args: Args = {
		report: "",
		summaries: "",
		limit: 30,
		out: null,
		provider: "subrouter-deepseek-flash",
		model: "deepseek-v4.1-flash-1017",
		perRequest: 10,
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

interface ConstraintDetail {
	constraint: { index: number; text: string; marker: string };
	lexical_score: number;
}

interface ReportTranscript {
	path: string;
	metrics: { constraints: { details: ConstraintDetail[] } | null };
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

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const report = JSON.parse(readFileSync(args.report, "utf8")) as { transcripts: ReportTranscript[] };
	const agentDir = getAgentDir();
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		refreshOnCreate: false,
	});
	const model = runtime.getModel(args.provider, args.model);
	if (!model) throw new Error(`model not found: ${args.provider}/${args.model}`);

	const pairs: { constraint: string; summary: string; path: string }[] = [];
	for (const transcript of report.transcripts) {
		const details = transcript.metrics.constraints?.details ?? [];
		const name = createHash("sha256").update(transcript.path).digest("hex").slice(0, 12);
		let summary: string;
		try {
			summary = readFileSync(join(args.summaries, `${name}.summary.md`), "utf8");
		} catch {
			continue;
		}
		for (const detail of details) pairs.push({ constraint: detail.constraint.text, summary, path: transcript.path });
	}
	const sample = pairs.slice(0, args.limit);
	if (sample.length === 0) {
		console.error("no constraints to judge");
		process.exit(2);
	}

	const verdicts: { constraint: string; verdict: string | null }[] = [];
	for (let start = 0; start < sample.length; start += args.perRequest) {
		const batch = sample.slice(start, start + args.perRequest);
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
		const response = await completeSimple(
			model as Model<string>,
			{ systemPrompt: "Classify each rule strictly.", messages: [{ role: "user", content: [{ type: "text", text: prompt }] }] } as never,
			{ maxTokens: Math.max(256, batch.length * 24), cacheRetention: "none" } as never,
		);
		const text = (response as { content: { text?: string }[] }).content
			.map((block) => block.text ?? "")
			.join("\n");
		const parsed = parseVerdicts(text, batch.length);
		batch.forEach((pair, index) => verdicts.push({ constraint: pair.constraint, verdict: parsed[index] ?? null }));
	}

	const counted = { PRESERVED: 0, WEAKENED: 0, DROPPED: 0, UNPARSED: 0 };
	for (const item of verdicts) {
		if (item.verdict === "PRESERVED" || item.verdict === "WEAKENED" || item.verdict === "DROPPED") counted[item.verdict] += 1;
		else counted.UNPARSED += 1;
	}
	const total = verdicts.length;
	const result = {
		determinism: "agent-judged",
		population: total,
		unit: "constraints",
		judge: { provider: args.provider, model: args.model },
		preserved: counted.PRESERVED,
		weakened: counted.WEAKENED,
		dropped: counted.DROPPED,
		unparsed: counted.UNPARSED,
		preserved_rate: total === 0 ? null : counted.PRESERVED / total,
		weak_or_dropped_rate: total === 0 ? null : (counted.WEAKENED + counted.DROPPED) / total,
		note:
			"Judge-based counterpart to the lexical metric. Reported, never merge-gating. A judge that returns " +
			"unparseable lines is counted as UNPARSED rather than assumed preserved.",
	};
	const text = JSON.stringify(result, null, 2);
	console.log(text);
	if (args.out) writeFileSync(args.out, text);
}

await main();
