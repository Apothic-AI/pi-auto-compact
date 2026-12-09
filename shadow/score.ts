/**
 * Metric aggregation. Every function here pools a stated population and returns a
 * statistic with its unit attached. A zero-population metric is null, never 0:
 * "no anchors were extracted" and "no anchor survived" must never read alike.
 */
import { isPresent } from "./anchors.ts";
import { CATEGORY_ORDER } from "./anchors.ts";
import type {
	Anchor,
	AnchorRecall,
	ConstraintMetric,
	ExactValueMetric,
	RecurringMetric,
	SupersessionMetric,
} from "./types.ts";

export function recurringMetric(anchors: Anchor[], summary: string, threshold = 3): RecurringMetric {
	const recurring = anchors.filter((anchor) => anchor.count >= threshold);
	const oneshot = anchors.filter((anchor) => anchor.count < threshold);
	const recurringPresent = recurring.filter((anchor) => isPresent(anchor, summary)).length;
	const oneshotPresent = oneshot.filter((anchor) => isPresent(anchor, summary)).length;
	const recurringRate = recurring.length === 0 ? null : recurringPresent / recurring.length;
	const oneshotRate = oneshot.length === 0 ? null : oneshotPresent / oneshot.length;
	return {
		determinism: "deterministic",
		recurrence_threshold: threshold,
		recurring_population: recurring.length,
		recurring_recall_summary: recurringRate,
		oneshot_population: oneshot.length,
		oneshot_recall_summary: oneshotRate,
		delta: recurringRate === null || oneshotRate === null ? null : recurringRate - oneshotRate,
		error_direction:
			"FAVOURS FALSE DROP, like exact-value recall (same presence test, partitioned by frequency). Its risk is " +
			"inference rather than measurement: a positive delta means repeated detail is retained more often, not " +
			"that frequency caused the retention - both subpopulations come from the same summary.",
		note:
			"Recurring detail = an exact value occurring >= " +
			threshold +
			" times in the compacted region. The delta (recurring minus one-shot recall) says whether the summary " +
			"preferentially keeps repeated detail or treats frequency as noise.",
	};
}

export function mergeExactValue(metrics: ExactValueMetric[]): ExactValueMetric {
	const byCategory = new Map<string, AnchorRecall>();
	let corrupted = 0;
	for (const metric of metrics) {
		corrupted += metric.corrupted_total;
		for (const recall of metric.categories) {
			const existing = byCategory.get(recall.category);
			if (!existing) {
				byCategory.set(recall.category, { ...recall, missed: [...recall.missed], corruptedValues: [...recall.corruptedValues] });
				continue;
			}
			existing.total += recall.total;
			existing.present += recall.present;
			existing.corrupted += recall.corrupted;
			existing.missed.push(...recall.missed);
			existing.corruptedValues.push(...recall.corruptedValues);
		}
	}
	const categories = CATEGORY_ORDER.map((category) => byCategory.get(category)).filter(
		(recall): recall is AnchorRecall => recall !== undefined,
	);
	const total = categories.reduce((sum, recall) => sum + recall.total, 0);
	const present = categories.reduce((sum, recall) => sum + recall.present, 0);
	const contextRates = metrics
		.map((metric) => metric.recall_context)
		.filter((value): value is number => value !== null);
	return {
		determinism: "deterministic",
		population: total,
		unit: "anchors",
		recall_summary: total === 0 ? null : present / total,
		recall_context: contextRates.length === 0 ? null : contextRates.reduce((a, b) => a + b, 0) / contextRates.length,
		corrupted_total: corrupted,
		categories,
		error_direction: metrics[0]?.error_direction ?? "NOT STATED",
		note:
			"Pooled across transcripts: population = distinct exact values in every compacted region. " +
			"recall_context is the mean per-transcript recall of summary + kept tail and is informational only.",
	};
}

export function mergeConstraints(metrics: ConstraintMetric[]): ConstraintMetric {
	const details = metrics.flatMap((metric) => metric.details);
	const survived = details.filter((detail) => detail.survived).length;
	const lexical = details.map((detail) => detail.lexical_score).sort((a, b) => a - b);
	const anchorTotal = metrics.reduce((sum, metric) => sum + metric.exact_anchor_population, 0);
	const anchorPresent = metrics.reduce(
		(sum, metric) => sum + (metric.exact_anchor_recall === null ? 0 : metric.exact_anchor_recall * metric.exact_anchor_population),
		0,
	);
	return {
		determinism: "deterministic",
		population: details.length,
		unit: "constraints",
		survival_rate: details.length === 0 ? null : survived / details.length,
		median_lexical: lexical.length === 0 ? null : lexical[Math.floor(lexical.length / 2)]!,
		p25_lexical: lexical.length === 0 ? null : lexical[Math.floor(lexical.length * 0.25)]!,
		exact_anchor_population: anchorTotal,
		exact_anchor_recall: anchorTotal === 0 ? null : anchorPresent / anchorTotal,
		weakened_count: details.filter((detail) => detail.weakened).length,
		error_direction: metrics[0]?.error_direction ?? "NOT STATED",
		details,
		note: "Pooled across transcripts; same definitions as the per-transcript metric.",
	};
}

export function mergeSupersession(metrics: SupersessionMetric[]): SupersessionMetric {
	const details = metrics.flatMap((metric) => metric.details);
	const activePresent = details.filter((detail) => detail.active_present).length;
	const resurrected = details.filter((detail) => detail.superseded_resurrected.length > 0).length;
	const multihop = details.filter((detail) => detail.chain.values.length >= 3);
	const multihopActive = multihop.filter((detail) => detail.active_present).length;
	const multihopResurrected = multihop.filter((detail) => detail.superseded_resurrected.length > 0).length;
	return {
		determinism: "deterministic",
		population: details.length,
		unit: "chains",
		active_present_rate: details.length === 0 ? null : activePresent / details.length,
		resurrection_rate: details.length === 0 ? null : resurrected / details.length,
		multihop_population: multihop.length,
		multihop_active_present_rate: multihop.length === 0 ? null : multihopActive / multihop.length,
		multihop_resurrection_rate: multihop.length === 0 ? null : multihopResurrected / multihop.length,
		error_direction: metrics[0]?.error_direction ?? "NOT STATED",
		details,
		note: "Pooled across transcripts; same definitions as the per-transcript metric.",
	};
}

export function formatRate(value: number | null): string {
	return value === null ? "NOT MEASURED" : `${(value * 100).toFixed(1)}%`;
}
