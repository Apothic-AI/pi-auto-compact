/**
 * Paired continuation: the SAME probe set answered from full history and from the
 * shadow summary, from the same starting state.
 *
 * Both arms receive exactly the text Pi's summariser saw: `serializeConversation`
 * truncates each tool result to 2000 characters, and using that same text in both
 * arms isolates the summary as the only difference. Probes are batched (one request
 * per arm) to keep the measurement affordable; each answer is scored digit-exact.
 *
 * DETERMINISM: the generation is model-driven (agent-judged pipeline), the SCORING
 * is deterministic string matching. Reported, never merge-gating.
 */
import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { Model } from "@earendil-works/pi-ai/compat";
import { presenceRegex } from "./anchors.ts";
import type { Anchor, ContinuationAnswer, ContinuationMetric, ContinuationProbe } from "./types.ts";

const REDACTED = "\u3010REDACTED\u3011";

export interface ProbeOptions {
	/** Maximum probes per transcript (cost bound). */
	maxProbes?: number;
	/** Characters of context kept around the redacted value. */
	lineChars?: number;
}

/** Build probes from anchors, one per selected anchor, spread across categories. */
export function buildProbes(regionText: string, anchors: Anchor[], options: ProbeOptions = {}): ContinuationProbe[] {
	const maxProbes = options.maxProbes ?? 10;
	const lineChars = options.lineChars ?? 400;
	const lines = regionText.split("\n");
	// Category round-robin so a probe set is not all file paths.
	const buckets = new Map<string, Anchor[]>();
	for (const anchor of anchors) {
		if (anchor.category === "url") continue;
		const list = buckets.get(anchor.category) ?? [];
		list.push(anchor);
		buckets.set(anchor.category, list);
	}
	const order = ["bead", "sha", "branch", "port", "number", "path"];
	const probes: ContinuationProbe[] = [];
	let round = 0;
	while (probes.length < maxProbes) {
		let added = false;
		for (const category of order) {
			const list = buckets.get(category);
			if (!list || round >= list.length) continue;
			const anchor = list[round]!;
			const line = findLine(lines, anchor);
			if (!line) continue;
			const redactedLine = line.split(anchor.value).join(REDACTED).slice(0, lineChars);
			if (!redactedLine.includes(REDACTED)) continue;
			probes.push({
				id: `${anchor.category}:${anchor.value}`,
				anchor,
				prompt: redactedLine,
				expected: anchor.value,
			});
			added = true;
			if (probes.length >= maxProbes) break;
		}
		if (!added) break;
		round += 1;
	}
	return probes;
}

function findLine(lines: string[], anchor: Anchor): string | null {
	// Recover the containing line from the stored offsets without re-scanning the
	// whole text: walk forward to the newline sentinel.
	let offset = 0;
	for (const line of lines) {
		const end = offset + line.length;
		if (anchor.last >= offset && anchor.last <= end && line.includes(anchor.value)) return line.trim();
		offset = end + 1;
	}
	const fallback = lines.find((line) => line.includes(anchor.value));
	return fallback ? fallback.trim() : null;
}

function questionBlock(probes: ContinuationProbe[]): string {
	const items = probes
		.map((probe, index) => `${index + 1}. ${probe.prompt}`)
		.join("\n");
	return [
		"Each numbered line below comes from a transcript. The marker " + REDACTED + " replaced ONE exact value.",
		"Restore the exact original value for every line. Reproduce it character for character; do not paraphrase,",
		"normalise, translate or invent. If you do not know a value, write UNKNOWN.",
		"",
		"Answer with one line per item, in the form: <number>: <exact value>",
		"",
		items,
	].join("\n");
}

/**
 * IMPORTANT: this must be a runtime-bound completion (ModelRuntime.completeSimple),
 * not the bare pi-ai \`completeSimple\`: the bare function needs model.apiKey to be
 * populated, and a model read from models.json carries its key in the provider
 * config instead. Measured: bare completeSimple answered "No API key for provider",
 * which produced empty answers and a false 0%/0% paired-continuation result.
 */
export type CompleteFn = typeof completeSimple;

function answerText(response: { content: unknown[] }): string {
	return response.content
		.map((block) => {
			const text = (block as { text?: unknown }).text;
			return typeof text === "string" ? text : "";
		})
		.join("\n");
}

function parseAnswers(text: string, count: number): string[] {
	const out: string[] = new Array(count).fill("");
	const regex = /^\s*(\d{1,2})\s*[:.)-]\s*(.+)$/gm;
	for (const match of text.matchAll(regex)) {
		const index = Number(match[1]) - 1;
		if (index >= 0 && index < count) out[index] = match[2]!.trim();
	}
	return out;
}

function lineHasExact(line: string, anchor: Anchor): boolean {
	const regex = presenceRegex(anchor);
	regex.lastIndex = 0;
	return regex.test(line);
}

export interface ContinuationDeps {
	model: Model<string>;
	complete: CompleteFn;
	maxOutputTokens?: number;
	signal?: AbortSignal;
}

export async function runContinuation(
	deps: ContinuationDeps,
	regionText: string,
	summary: string,
	probes: ContinuationProbe[],
): Promise<ContinuationMetric> {
	const systemPrompt =
		"You are answering questions about a transcript. Answer only with the requested exact values.";
	const questions = questionBlock(probes);
	const maxTokens = Math.max(512, probes.length * 60);
	const ask = async (contextBlock: string): Promise<string> => {
		const response = await deps.complete(
			deps.model,
			{
				systemPrompt,
				messages: [
					{ role: "user", content: [{ type: "text", text: `${contextBlock}\n\n${questions}` }] },
				],
			} as never,
			{ maxTokens, signal: deps.signal, cacheRetention: "none" } as never,
		);
		return answerText(response as { content: unknown[] });
	};

	const fullAnswer = await ask(`# Transcript\n${regionText}`);
	const compactedAnswer = await ask(`# Checkpoint summary of the transcript\n${summary}`);
	const fullParsed = parseAnswers(fullAnswer, probes.length);
	const compactedParsed = parseAnswers(compactedAnswer, probes.length);

	const answers: ContinuationAnswer[] = probes.map((probe, index) => {
		const fullLine = fullParsed[index] ?? "";
		const compactedLine = compactedParsed[index] ?? "";
		return {
			probe,
			full_answer: fullLine,
			compacted_answer: compactedLine,
			full_correct: lineHasExact(fullLine, probe.anchor),
			compacted_correct: lineHasExact(compactedLine, probe.anchor),
		};
	});

	const both = answers.filter((answer) => answer.full_correct && answer.compacted_correct).length;
	const fullOnly = answers.filter((answer) => answer.full_correct && !answer.compacted_correct).length;
	const compactedOnly = answers.filter((answer) => !answer.full_correct && answer.compacted_correct).length;
	const neither = answers.length - both - fullOnly - compactedOnly;

	return {
		determinism: "agent-judged",
		probes: probes.length,
		unit: "probes",
		full_arm_exact: probes.length === 0 ? null : (both + fullOnly) / probes.length,
		compacted_arm_exact: probes.length === 0 ? null : (both + compactedOnly) / probes.length,
		both,
		full_only: fullOnly,
		compacted_only: compactedOnly,
		neither,
		answers,
		note:
			"Paired design: identical probes, identical system prompt, identical serialised transcript text (including " +
			"Pi's 2000-char tool-result truncation) in the full arm. Generation is model-driven; scoring is exact token " +
			"matching per answer line. Reported, not merge-gating.",
	};
}
