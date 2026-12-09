/**
 * Exact-value recall scoring (Phase 0 measurement harness).
 *
 * The EXTRACTOR itself now lives in `exactness/anchors.ts` and is re-exported
 * here: the population this harness scores and the population the production
 * checkpoint emits must be the same list, or a Phase 1 gain could be measured
 * against a denominator Phase 0 never used. What stays here is scoring only.
 *
 * DIGIT-EXACT is the whole point: a value the summary renders plausibly but not
 * exactly is a failure, never partial credit.
 */
import type { Anchor, AnchorCategory, AnchorRecall, ExactValueMetric } from "./types.ts";
import { CATEGORY_ORDER, isPresent } from "../exactness/anchors.ts";

export { CATEGORY_ORDER, DEFAULT_CAPS, extractAnchors, isPresent, presenceRegex } from "../exactness/anchors.ts";

/**
 * Near-miss detection: a same-category value that shares the anchor's identity
 * prefix but is not the anchor. That is the "plausible but wrong" failure mode,
 * which is strictly worse than an omission.
 */
export function findNearMiss(anchor: Anchor, haystack: string): string | null {
	if (anchor.category === "bead") {
		const stem = anchor.value.replace(/\.[0-9a-z]+$/, "");
		const regex = /\bswarm-[a-z0-9]+(?:\.[0-9a-z]+)*\b/g;
		for (const m of haystack.matchAll(regex)) {
			const value = m[0]!;
			if (value === anchor.value) continue;
			if (value.startsWith(stem + ".")) return value;
		}
		return null;
	}
	if (anchor.category === "sha") {
		const head = anchor.value.slice(0, 7);
		const regex = /\b[0-9a-f]{7,40}\b/gi;
		for (const m of haystack.matchAll(regex)) {
			const value = m[0]!.toLowerCase();
			if (value === anchor.value.toLowerCase()) continue;
			if (value.startsWith(head)) return value;
		}
		return null;
	}
	if (anchor.category === "number") {
		const core = anchor.value.match(/\d[\d,]*(?:\.\d+)?/)?.[0];
		if (!core) return null;
		const unit = anchor.value.slice(anchor.value.indexOf(core) + core.length).trim();
		const regex = /\b\d[\d,]*(?:\.\d+)?\s?(?:%|ms|s|m|h|k|K|GB|MB|KB|MiB|GiB)?\b/g;
		for (const m of haystack.matchAll(regex)) {
			const value = m[0]!.trim();
			const otherCore = value.match(/\d[\d,]*(?:\.\d+)?/)?.[0];
			if (!otherCore || otherCore === core) continue;
			const otherUnit = value.slice(value.indexOf(otherCore) + otherCore.length).trim();
			if (unit && otherUnit !== unit) continue;
			if (!unit && !otherUnit) {
				// Bare numbers: a same-length, one-digit edit is a plausible-but-wrong value.
				if (otherCore.length !== core.length) continue;
				let diffs = 0;
				for (let i = 0; i < core.length; i += 1) if (core[i] !== otherCore[i]) diffs += 1;
				if (diffs === 1) return value;
				continue;
			}
			if (Math.abs(Number(otherCore.replace(/,/g, "")) - Number(core.replace(/,/g, ""))) <= 1) return value;
		}
		return null;
	}
	return null;
}

export function scoreExactValue(
	anchors: Anchor[],
	summary: string,
	contextAfterCompaction: string,
	determinism: ExactValueMetric["determinism"] = "deterministic",
): ExactValueMetric {
	const categories: AnchorRecall[] = [];
	for (const category of CATEGORY_ORDER) {
		const list = anchors.filter((anchor) => anchor.category === category);
		if (list.length === 0) continue;
		const recall: AnchorRecall = {
			category,
			total: list.length,
			present: 0,
			corrupted: 0,
			missed: [],
			corruptedValues: [],
		};
		for (const anchor of list) {
			if (isPresent(anchor, summary)) {
				recall.present += 1;
				continue;
			}
			recall.missed.push(anchor.value);
			const near = findNearMiss(anchor, summary);
			if (near) {
				recall.corrupted += 1;
				recall.corruptedValues.push({ expected: anchor.value, found: near });
			}
		}
		categories.push(recall);
	}
	const total = categories.reduce((sum, recall) => sum + recall.total, 0);
	const present = categories.reduce((sum, recall) => sum + recall.present, 0);
	const corrupted = categories.reduce((sum, recall) => sum + recall.corrupted, 0);
	const contextPresent = anchors.filter((anchor) => isPresent(anchor, contextAfterCompaction)).length;
	return {
		determinism,
		population: total,
		unit: "anchors",
		recall_summary: total === 0 ? null : present / total,
		recall_context: anchors.length === 0 ? null : contextPresent / anchors.length,
		corrupted_total: corrupted,
		categories,
		error_direction:
			"FAVOURS FALSE DROP. Presence is an exact token match, so a value that is present in a different but " +
			"still-correct form scores as MISSED (understating recall). It cannot report a value as present when it " +
			"is absent. The reverse error - a plausible-but-wrong value standing in for the right one - is counted " +
			"SEPARATELY as corrupted rather than merged into recall, because a wrong value is worse than an omission.",

		note:
			"Deterministic scoring of a model-produced summary: identical summary text scores identically. " +
			"Corrupted counts misses where a same-category near-miss value (same bead stem, same SHA prefix, " +
			"one-digit number delta) appears instead. Categories without a near-miss rule count plain misses only.",
	};
}
