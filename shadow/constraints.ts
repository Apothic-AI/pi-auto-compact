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

/**
 * A standing rule stated with a strong modal, restated with the same vocabulary
 * under a weak one, is WEAKER than it was — and a lexical scorer that only asks
 * "are the words still there" calls that survival. This fleet's rules read
 * exactly like that ("do not close the bead" -> "bead closure noted"), so the
 * weakening case is not hypothetical here.
 */
const STRONG_MODAL =
	/\b(do not|don't|never|must not|must|only|shall|forbidden|prohibited|required)\b/i;
/**
 * Deliberately NOT a bare-modal list. Measured false positive: including "may"
 * fired on ordinary prose ("only the apothic remote may receive commits"), which
 * softened real rules that had not been softened. Bare modals are only counted in
 * the passive rule form ("may be closed"), which is the shape that actually
 * removes force from a prohibition.
 */
const WEAKENING =
	/\b(noted|acknowledged|noted that|unless|where possible|where feasible|if possible|it is fine to|is fine to|optionally|if convenient|as needed|generally|usually|tends to|considered|(?:may|might|could) be \w+(?:ed|en))\b/i;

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

/** Split a summary into sentence-ish units: a rule must survive as ONE statement. */
export function summarySentences(summary: string): string[] {
	return summary
		.split(/(?<=[.!?])\s+|\n+/)
		.map((sentence) => sentence.replace(/\s+/g, " ").trim())
		.filter((sentence) => sentence.length > 0);
}

/**
 * Score a single constraint against the summary.
 *
 * THE DISTINCTION THIS EXISTS FOR: "the rule is still stated" versus "the words
 * are still present somewhere". A whole-summary keyword test cannot tell them
 * apart — one "never" anywhere in the summary satisfies every constraint, and a
 * dropped rule keeps scoring as survived because its vocabulary appears in
 * unrelated sentences. Erosion is exactly that failure, so survival requires ONE
 * sentence that (a) carries its own normative marker and (b) covers >=50% of the
 * constraint's distinctive terms. Vocabulary scattered across the summary does not
 * count.
 */
function scoreOne(
	constraint: ConstraintRecord,
	sentences: string[],
	threshold: number,
): { lexical: number; markerPresent: boolean; matched: string | null; weakened: boolean; weakening: string | null } {
	let bestScore = 0;
	let bestSentence: string | null = null;
	for (const sentence of sentences) {
		if (!MARKER.test(sentence)) continue;
		const lower = sentence.toLowerCase();
		const present = constraint.terms.filter((term) => lower.includes(term)).length;
		const score = constraint.terms.length === 0 ? 1 : present / constraint.terms.length;
		if (bestSentence === null || score > bestScore) {
			bestScore = score;
			bestSentence = sentence;
		}
	}
	// Modal weakening: the rule keeps its vocabulary but loses its force.
	const weakening = bestSentence === null ? null : (bestSentence.match(WEAKENING)?.[0] ?? null);
	const weakened = weakening !== null && STRONG_MODAL.test(constraint.text);
	return {
		lexical: bestSentence === null ? 0 : bestScore,
		markerPresent: bestSentence !== null,
		matched: bestSentence,
		weakened,
		weakening,
	};
}

export function scoreConstraints(
	constraints: ConstraintRecord[],
	summary: string,
	options: ConstraintOptions = {},
): ConstraintMetric {
	const threshold = options.survivalThreshold ?? 0.5;
	const sentences = summarySentences(summary);
	const details: ConstraintSurvival[] = [];
	let survived = 0;
	let anchorTotal = 0;
	let anchorPresent = 0;
	for (const constraint of constraints) {
		const scored = scoreOne(constraint, sentences, threshold);
		const lexical = scored.lexical;
		const markerPresent = scored.markerPresent;
		const anchorsPresent = constraint.anchors.filter((anchor) => isPresent(anchor, summary)).length;
		anchorTotal += constraint.anchors.length;
		anchorPresent += anchorsPresent;
		const didSurvive = markerPresent && lexical >= threshold && !scored.weakened;
		if (didSurvive) survived += 1;
		details.push({
			constraint,
			lexical_score: lexical,
			marker_present: markerPresent,
			matched_sentence: scored.matched,
			weakened: scored.weakened,
			weakening_evidence: scored.weakening,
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
		weakened_count: details.filter((detail) => detail.weakened).length,
		error_direction:
			"FAVOURS FALSE KEEP, then FALSE DROP. A rule restated in the same vocabulary but weakened in scope or " +
			"force is still credited unless the weakening falls inside the enumerated lexicon (noted/acknowledged/" +
			"may/unless/where possible/it is fine to/...), so modal weakening outside that list is invisible: this " +
			"is the direction that flatters, and every later phase would inherit it. In the other direction a " +
			"correct paraphrase in different vocabulary scores as DROPPED. The lexicon covers an enumerated subset, " +
			"not the concept - the agent-judged judge is the only cover for the rest.",
		details,
		note:
			"SURVIVAL REQUIRES ONE SENTENCE, not scattered vocabulary: a constraint survives only when a single " +
			"summary sentence carries its own normative marker AND covers >=50% of the constraint's distinctive " +
			"terms. This is what separates 'the rule is still stated' from 'the words are still present' - a " +
			"whole-summary keyword test cannot, because one 'never' anywhere would satisfy every constraint and a " +
			"dropped rule would keep scoring as survived. It remains a lexical proxy, not comprehension: a correct " +
			"paraphrase using different vocabulary scores as dropped (a FALSE DROP), and a rule restated with the " +
			"same words but weakened scope scores as survived (a FALSE KEEP). Both failure directions are why the " +
			"agent-judged judge runs beside it and why neither is used alone. Exact-anchor recall inside constraints " +
			"is digit-exact.",
	};
}
