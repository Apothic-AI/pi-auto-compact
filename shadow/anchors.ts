/**
 * Deterministic extraction of exact values from the summariser-visible region.
 *
 * DIGIT-EXACT is the whole point: a value the summary renders plausibly but not
 * exactly is a failure, never partial credit. Every rule here is a literal
 * pattern so the same transcript always yields the same anchor set.
 */
import type { Anchor, AnchorCategory, AnchorRecall, ExactValueMetric } from "./types.ts";

export const CATEGORY_ORDER: AnchorCategory[] = ["bead", "sha", "branch", "path", "port", "number", "url"];

/** Per-category caps applied after frequency/recency ranking. */
export const DEFAULT_CAPS: Record<AnchorCategory, number> = {
	bead: 40,
	sha: 20,
	branch: 10,
	path: 25,
	port: 6,
	number: 15,
	url: 6,
};

const STOP_CONTEXT = new Set(["port"]);

interface RawMatch {
	category: AnchorCategory;
	value: string;
	index: number;
}

function push(out: RawMatch[], category: AnchorCategory, value: string, index: number): void {
	const trimmed = value.replace(/[.,;:)\]}'"\u0060]+$/, "");
	if (trimmed.length === 0) return;
	out.push({ category, value: trimmed, index });
}

const BEAD = /\bswarm-[a-z0-9]{2,}(?:\.[0-9a-z]+)*\b/g;
const URL = /\bhttps?:\/\/[^\s)<>"'\u0060]+/g;
/** 40-char hex needs no context to be unambiguous. */
const SHA40 = /\b[0-9a-f]{40}\b/g;
/** Shorter hex only counts when a revision word introduces it. */
const SHA_CTX =
	/\b(?:commit|commit-sha|HEAD|sha|blob|rev-parse|cherry-pick|rebase|tag|merged?|landed|pushed?)\b[^\n0-9a-f]{0,12}([0-9a-f]{7,39})\b/gi;
const BRANCH =
	/(?<![\w.\/-])((?:worktree|apothic|origin|feat|fix|hotfix|release|chore)\/[A-Za-z0-9][A-Za-z0-9._\/-]*)/g;
const BRANCH_BARE = /\b(?:branch|checkout|switch(?:ed)? to|on)\s+["'\u0060]?(main|master)["'\u0060]?\b/g;
const PATH_ABS = /(?<![\w.@-])(\/(?:[\w.@+-]+\/){2,}[\w.@+-]+)/g;
const PATH_REL =
	/(?<![\w.@/-])((?:[\w.@+-]+\/){1,}[\w.@+-]+\.(?:ts|tsx|js|mjs|cjs|py|json|jsonl|md|sh|go|rs|yaml|yml|toml|txt|log|lock|service|patch))/g;
const PORT = /(?:\bport\s*[:=]?\s*|\blocalhost:|\b127\.0\.0\.1:|\b0\.0\.0\.0:)(\d{2,5})\b/g;
const NUMBER_UNIT =
	/(?<![\w.,])(\d[\d,]*(?:\.\d+)?)\s?(%|ms|s|m|h|k|K|GB|MB|KB|MiB|GiB)(?![\w])/g;
const NUMBER_KEYED =
	/\b(?:threshold|reserveTokens|keepRecentTokens|TTL|ttl|N|count|limit|budget|timeout|quota|maxTokens|max_tokens|min|port)\s*(?:[=:]\s*|\s+)(\d[\d,]*(?:\.\d+)?)/g;

function collect(text: string): RawMatch[] {
	const matches: RawMatch[] = [];
	for (const m of text.matchAll(BEAD)) push(matches, "bead", m[0], m.index ?? 0);
	for (const m of text.matchAll(URL)) push(matches, "url", m[0], m.index ?? 0);
	for (const m of text.matchAll(SHA40)) push(matches, "sha", m[0], m.index ?? 0);
	for (const m of text.matchAll(SHA_CTX)) push(matches, "sha", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	for (const m of text.matchAll(BRANCH)) push(matches, "branch", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	for (const m of text.matchAll(BRANCH_BARE)) push(matches, "branch", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	for (const m of text.matchAll(PATH_ABS)) push(matches, "path", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	for (const m of text.matchAll(PATH_REL)) push(matches, "path", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	for (const m of text.matchAll(PORT)) {
		const value = m[1]!;
		const numeric = Number(value);
		// Reject years and non-ports; 1..65535 is the TCP range.
		if (numeric < 1 || numeric > 65535) continue;
		if (numeric >= 1900 && numeric <= 2100) continue;
		push(matches, "port", value, (m.index ?? 0) + m[0].lastIndexOf(value));
	}
	for (const m of text.matchAll(NUMBER_UNIT)) {
		const raw = m[0]!.trim();
		push(matches, "number", raw, m.index ?? 0);
	}
	for (const m of text.matchAll(NUMBER_KEYED)) push(matches, "number", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	return matches;
}

export interface ExtractOptions {
	caps?: Partial<Record<AnchorCategory, number>>;
	/** Maximum anchors retained across all categories. */
	budget?: number;
}

/**
 * Extract anchors, ranked by frequency then recency, then capped per category.
 * Deterministic: identical text yields an identical array.
 */
export function extractAnchors(text: string, options: ExtractOptions = {}): Anchor[] {
	const caps = { ...DEFAULT_CAPS, ...(options.caps ?? {}) };
	const budget = options.budget ?? 120;
	const raw = collect(text);
	const byKey = new Map<string, Anchor>();
	for (const match of raw) {
		const key = `${match.category}\u0000${match.value}`;
		const existing = byKey.get(key);
		if (existing) {
			existing.count += 1;
			existing.last = match.index;
			continue;
		}
		byKey.set(key, {
			category: match.category,
			value: match.value,
			count: 1,
			first: match.index,
			last: match.index,
		});
	}
	// A port number is the same token as a bare number: count it once, under \`port\`,
	// so the population is not inflated by double-categorising one value.
	const portValues = new Set(
		[...byKey.values()].filter((anchor) => anchor.category === "port").map((anchor) => anchor.value),
	);
	for (const [key, anchor] of byKey) {
		if (anchor.category === "number" && portValues.has(anchor.value)) byKey.delete(key);
	}
	const anchors: Anchor[] = [];
	for (const category of CATEGORY_ORDER) {
		const inCategory = [...byKey.values()].filter((anchor) => anchor.category === category);
		inCategory.sort((a, b) => b.count - a.count || b.last - a.last || a.value.localeCompare(b.value));
		anchors.push(...inCategory.slice(0, caps[category]));
	}
	// Truncation across categories is by rank within category, never alphabetical,
	// so a dropped anchor is the least frequent/oldest rather than an arbitrary one.
	if (anchors.length > budget) {
		const kept: Anchor[] = [];
		const ranks = new Map<AnchorCategory, number>();
		let added = true;
		while (added && kept.length < budget) {
			added = false;
			for (const category of CATEGORY_ORDER) {
				const list = anchors.filter((anchor) => anchor.category === category);
				const rank = ranks.get(category) ?? 0;
				const next = list[rank];
				if (!next) continue;
				ranks.set(category, rank + 1);
				kept.push(next);
				added = true;
				if (kept.length >= budget) break;
			}
		}
		return kept;
	}
	return anchors;
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Category-specific token boundaries so `swarm-a.b` never matches `swarm-a.b.c`. */
export function presenceRegex(anchor: Anchor): RegExp {
	const escaped = escapeRegex(anchor.value);
	switch (anchor.category) {
		case "bead":
			return new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`, "g");
		case "sha":
			return new RegExp(`(?<![0-9a-f])${escaped}(?![0-9a-f])`, "gi");
		case "branch":
			return new RegExp(`(?<![\\w.\/-])${escaped}(?![\\w.\/-])`, "g");
		case "path":
			return new RegExp(`(?<![\\w.@\/-])${escaped}(?![\\w\/-])`, "g");
		case "port":
			return new RegExp(`(?<![\\d.])${escaped}(?![\\d])`, "g");
		case "number": {
			// A number anchor may carry a unit; the numeric core must not be part of a longer number.
			const core = anchor.value.match(/[\d][\d,]*(?:\.\d+)?/)?.[0] ?? anchor.value;
			const tail = anchor.value.slice(anchor.value.indexOf(core) + core.length);
			const coreEscaped = escapeRegex(core);
			const tailEscaped = escapeRegex(tail);
			return new RegExp(`(?<![\\d.,])${coreEscaped}${tailEscaped}(?![\\d,])`, "g");
		}
		case "url":
			return new RegExp(`${escaped}(?![\\w\/])`, "g");
	}
}

export function isPresent(anchor: Anchor, haystack: string): boolean {
	const regex = presenceRegex(anchor);
	regex.lastIndex = 0;
	return regex.test(haystack);
}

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
