/**
 * Constraint survival.
 *
 * arXiv:2610.31778 found process-rule erosion is invisible to aggregate scores
 * and that standing/process rules drop several times more often than facts, so
 * this metric exists separately from exact-value recall.
 *
 * Deterministic part (gating): lexical survival of each constraint's distinctive
 * terms, marker survival, and digit-exact survival of anchors named inside the
 * constraint. Semantic survival is agent-judged and reported only.
 */
import { isPresent } from "./anchors.ts";
import type { Anchor, ConstraintMetric, ConstraintRecord, ConstraintSurvival } from "./types.ts";

const MARKER =
	/\b(must|must not|never|do not|don't|always|required?|only|shall|forbidden|prohibited|rule|rules|ground rule|standing|avoid|stop|refuse[sd]?|no\b[^.]{0,24}\ballowed)\b/i;

const STOPWORDS = new Set([
	"about","after","again","against","also","always","another","anything","because","before","being","between","both",
	"cannot","could","during","each","every","from","have","having","here","into","itself","just","keep","keeps",
	"like","made","make","many","might","must","never","only","other","over","same","should","since","some","still",
	"such","than","that","their","them","then","there","these","they","this","those","through","under","until","very",
	"what","when","where","which","while","will","with","within","without","would","your","yours","yourself","shall",
	"required","forbidden","prohibited","always","avoid","rule","rules","standing","ground","constraints","preferences",
]);

export interface ConstraintOptions {
	/** Distinctive terms retained per constraint (content words, not anchors). */
	termCap?: number;
	/** Lexical score at or above which a constraint counts as surviving. */
	survivalThreshold?: number;
}

function splitSentences(text: string): string[] {
	return text
		.split(/(?<=[.!?])\s+|\n{2,}|\n(?=[-*\d])/g)
		.map((sentence) => sentence.replace(/\s+/g, " ").trim())
		.filter((sentence) => sentence.length >= 12);
}

function contentTerms(sentence: string, cap: number): string[] {
	const words = sentence.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? [];
	const counts = new Map<string, number>();
	for (const word of words) {
		if (STOPWORDS.has(word)) continue;
		if (/^[0-9a-f]{7,40}$/.test(word)) continue;
		counts.set(word, (counts.get(word) ?? 0) + 1);
	}
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, cap)
		.map(([word]) => word);
}

/**
 * Extract normative sentences from user-role texts. Anchors are located inside
 * the sentences with the same deterministic extractor used everywhere else.
 */
export function extractConstraints(
	userTexts: string[],
	anchors: Anchor[],
	options: ConstraintOptions = {},
): ConstraintRecord[] {
	const termCap = options.termCap ?? 8;
	const records: ConstraintRecord[] = [];
	let index = 0;
	for (const text of userTexts) {
		for (const sentence of splitSentences(text)) {
			const marker = sentence.match(MARKER)?.[0];
			if (!marker) continue;
			// A question is not a constraint.
			if (sentence.endsWith("?")) continue;
			const inSentence = anchors.filter((anchor) => sentence.includes(anchor.value));
			records.push({
				index,
				text: sentence,
				marker: marker.toLowerCase(),
				anchors: inSentence,
				terms: contentTerms(sentence, termCap),
			});
			index += 1;
		}
	}
	return records;
}

export function scoreConstraints(
	constraints: ConstraintRecord[],
	summary: string,
	options: ConstraintOptions = {},
): ConstraintMetric {
	const threshold = options.survivalThreshold ?? 0.5;
	const details: ConstraintSurvival[] = [];
	let survived = 0;
	let anchorTotal = 0;
	let anchorPresent = 0;
	for (const constraint of constraints) {
		const lower = summary.toLowerCase();
		const termsPresent = constraint.terms.filter((term) => lower.includes(term)).length;
		const lexical = constraint.terms.length === 0 ? (MARKER.test(summary) ? 1 : 0) : termsPresent / constraint.terms.length;
		const markerPresent = MARKER.test(summary);
		const anchorsPresent = constraint.anchors.filter((anchor) => isPresent(anchor, summary)).length;
		anchorTotal += constraint.anchors.length;
		anchorPresent += anchorsPresent;
		const didSurvive = markerPresent && lexical >= threshold;
		if (didSurvive) survived += 1;
		details.push({
			constraint,
			lexical_score: lexical,
			marker_present: markerPresent,
			anchors_total: constraint.anchors.length,
			anchors_present: anchorsPresent,
			survived: didSurvive,
		});
	}
	const lexicalScores = details.map((detail) => detail.lexical_score).sort((a, b) => a - b);
	const median = lexicalScores.length === 0 ? null : lexicalScores[Math.floor(lexicalScores.length / 2)]!;
	const p25 = lexicalScores.length === 0 ? null : lexicalScores[Math.floor(lexicalScores.length * 0.25)]!;
	return {
		determinism: "deterministic",
		population: constraints.length,
		unit: "constraints",
		survival_rate: constraints.length === 0 ? null : survived / constraints.length,
		median_lexical: median,
		p25_lexical: p25,
		exact_anchor_population: anchorTotal,
		exact_anchor_recall: anchorTotal === 0 ? null : anchorPresent / anchorTotal,
		details,
		note:
			"Lexical survival is a deterministic proxy, not comprehension: a constraint survives when a normative " +
			"marker and >=50% of its distinctive content terms appear in the summary. Exact-anchor recall inside " +
			"constraints is digit-exact. Semantic survival needs an agent judge and is reported separately, never gating.",
	};
}
