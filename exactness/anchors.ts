/**
 * Deterministic extraction of exact values from a compacted region.
 *
 * DIGIT-EXACT is the whole point: a value a checkpoint renders plausibly but not
 * exactly is a failure, never partial credit. Every rule here is a literal
 * pattern so the same region always yields the same anchor set, and every
 * extracted `value` is a substring of the region (never synthesised, never
 * normalised) so it can be copied into the checkpoint byte-for-byte.
 *
 * The extractor is shared with the Phase 0 measurement harness: `shadow/anchors.ts`
 * re-exports it, so the population the harness scores and the population the
 * checkpoint emits cannot drift apart.
 *
 * NOT ANCHORED (deliberate, documented): quotas and limits are covered by the
 * `number` category (keyed forms such as `quota: 250 GB`, `threshold 78%`,
 * `TTL: 300`), not by a separate `quota` category. Two categories emitting the
 * same token would double-count one value in the population, which is the same
 * reason a port value is removed from `number` below.
 */
import type { Anchor, AnchorCategory } from "./types.ts";

export const CATEGORY_ORDER: AnchorCategory[] = [
	"bead",
	"sha",
	"branch",
	"path",
	"port",
	"pr",
	"number",
	"error",
	"url",
];

/** Per-category caps applied after frequency/recency ranking. */
export const DEFAULT_CAPS: Record<AnchorCategory, number> = {
	bead: 40,
	sha: 20,
	branch: 10,
	path: 25,
	port: 6,
	pr: 8,
	number: 15,
	error: 6,
	url: 6,
};

/**
 * An anchor longer than this is DROPPED and counted, never truncated: a value cut
 * mid-token still looks like a value, which is the failure mode this layer exists
 * to prevent.
 */
export const DEFAULT_MAX_VALUE_CHARS = 300;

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
/** PR / issue references keep the `#` when the region has one, so the value stays a substring. */
const PR_HASH = /\b(?:PR|pr|pull[- ]request|issue|issues)\s*(#\d{1,6})\b/g;
const PR_BARE = /\b(?:PR|pr|pull[- ]request|issue|issues)\s+(\d{1,6})\b/g;
/** An error string is the literal text after `SomeError:` — copied, never summarised. */
const ERROR_NAMED = /\b(?:(?:[A-Za-z_$][\w$.]*)?(?:Error|Exception))\b: [^\n]{1,160}/g;
const ERROR_CODE = /\bERR_[A-Z0-9_]{3,}\b/g;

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
	for (const m of text.matchAll(PR_HASH)) push(matches, "pr", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	for (const m of text.matchAll(PR_BARE)) push(matches, "pr", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	for (const m of text.matchAll(NUMBER_UNIT)) {
		const raw = m[0]!.trim();
		push(matches, "number", raw, m.index ?? 0);
	}
	for (const m of text.matchAll(NUMBER_KEYED)) push(matches, "number", m[1]!, (m.index ?? 0) + m[0].indexOf(m[1]!));
	for (const m of text.matchAll(ERROR_NAMED)) push(matches, "error", m[0], m.index ?? 0);
	for (const m of text.matchAll(ERROR_CODE)) push(matches, "error", m[0], m.index ?? 0);
	return matches;
}

export interface ExtractOptions {
	caps?: Partial<Record<AnchorCategory, number>>;
	/** Maximum anchors retained across all categories. */
	budget?: number;
	/** Values longer than this are dropped (and counted), never truncated. */
	maxValueChars?: number;
	/**
	 * Values that a supersedes chain has already replaced. They are NOT current, so
	 * they are excluded from the exact-value list (where a bare value reads as
	 * current) and carried by the supersedes section instead, marked SUPERSEDED.
	 * The exclusion is counted like every other drop.
	 */
	excludeValues?: ReadonlySet<string>;
}

export type AnchorDropReason = "length" | "superseded" | "cap" | "budget";

export interface AnchorDrop {
	reason: AnchorDropReason;
	category: AnchorCategory;
	count: number;
}

export interface AnchorIndex {
	/** Emitted anchors, ordered by category then rank. */
	anchors: Anchor[];
	/** Distinct candidate values per category, before any drop. */
	totals: Record<AnchorCategory, number>;
	/** Emitted count per category. */
	emitted: Record<AnchorCategory, number>;
	/** Every drop, by reason and category. `emitted + dropped === totals` per category. */
	drops: AnchorDrop[];
	maxValueChars: number;
}

function emptyCounts(): Record<AnchorCategory, number> {
	const out = {} as Record<AnchorCategory, number>;
	for (const category of CATEGORY_ORDER) out[category] = 0;
	return out;
}

/**
 * Extract anchors with full drop accounting.
 *
 * Deterministic: identical text yields an identical array and identical counts.
 * Ranking inside a category is frequency desc, then recency desc, then value asc;
 * budget truncation is interleaved across categories in CATEGORY_ORDER so no
 * single category starves the others.
 */
export function extractAnchorIndex(text: string, options: ExtractOptions = {}): AnchorIndex {
	const caps = { ...DEFAULT_CAPS, ...(options.caps ?? {}) };
	const budget = options.budget ?? 120;
	const maxValueChars = options.maxValueChars ?? DEFAULT_MAX_VALUE_CHARS;
	const excludeValues = options.excludeValues ?? new Set<string>();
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
	// A port number is the same token as a bare number: count it once, under `port`,
	// so the population is not inflated by double-categorising one value.
	const portValues = new Set(
		[...byKey.values()].filter((anchor) => anchor.category === "port").map((anchor) => anchor.value),
	);
	for (const [key, anchor] of byKey) {
		if (anchor.category === "number" && portValues.has(anchor.value)) byKey.delete(key);
	}

	const totals = emptyCounts();
	const drops: AnchorDrop[] = [];
	const addDrop = (reason: AnchorDropReason, category: AnchorCategory, count: number): void => {
		if (count <= 0) return;
		const existing = drops.find((drop) => drop.reason === reason && drop.category === category);
		if (existing) existing.count += count;
		else drops.push({ reason, category, count });
	};

	// Length first: an over-long value is not truncated, it is not carried at all.
	const candidatesByCategory = new Map<AnchorCategory, Anchor[]>();
	for (const category of CATEGORY_ORDER) candidatesByCategory.set(category, []);
	for (const anchor of byKey.values()) {
		totals[anchor.category] += 1;
		if (anchor.value.length > maxValueChars) {
			addDrop("length", anchor.category, 1);
			continue;
		}
		if (excludeValues.has(anchor.value)) {
			addDrop("superseded", anchor.category, 1);
			continue;
		}
		candidatesByCategory.get(anchor.category)!.push(anchor);
	}

	const capped: Anchor[] = [];
	for (const category of CATEGORY_ORDER) {
		const list = candidatesByCategory.get(category)!;
		list.sort((a, b) => b.count - a.count || b.last - a.last || a.value.localeCompare(b.value));
		const cap = caps[category] ?? list.length;
		if (list.length > cap) addDrop("cap", category, list.length - cap);
		capped.push(...list.slice(0, cap));
	}

	let anchors = capped;
	if (capped.length > budget) {
		const kept: Anchor[] = [];
		const ranks = new Map<AnchorCategory, number>();
		let added = true;
		while (added && kept.length < budget) {
			added = false;
			for (const category of CATEGORY_ORDER) {
				const list = capped.filter((anchor) => anchor.category === category);
				const rank = ranks.get(category) ?? 0;
				const next = list[rank];
				if (!next) continue;
				ranks.set(category, rank + 1);
				kept.push(next);
				added = true;
				if (kept.length >= budget) break;
			}
		}
		const keptSet = new Set(kept);
		for (const category of CATEGORY_ORDER) {
			const dropped = capped.filter((anchor) => anchor.category === category && !keptSet.has(anchor)).length;
			addDrop("budget", category, dropped);
		}
		anchors = kept;
	}

	const emitted = emptyCounts();
	for (const anchor of anchors) emitted[anchor.category] += 1;
	return { anchors, totals, emitted, drops, maxValueChars };
}

/**
 * Compatibility wrapper: the anchor array alone. The measurement harness scores
 * this population, so it must stay the same list the layer emits.
 */
export function extractAnchors(text: string, options: ExtractOptions = {}): Anchor[] {
	return extractAnchorIndex(text, options).anchors;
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
		case "pr":
			return anchor.value.startsWith("#")
				? new RegExp(`(?<![\\w#])${escaped}(?!\\d)`, "g")
				: new RegExp(`(?<![\\w#\\d])${escaped}(?!\\d)`, "g");
		case "number": {
			// A number anchor may carry a unit; the numeric core must not be part of a longer number.
			const core = anchor.value.match(/[\d][\d,]*(?:\.\d+)?/)?.[0] ?? anchor.value;
			const tail = anchor.value.slice(anchor.value.indexOf(core) + core.length);
			const coreEscaped = escapeRegex(core);
			const tailEscaped = escapeRegex(tail);
			return new RegExp(`(?<![\\d.,])${coreEscaped}${tailEscaped}(?![\\d,])`, "g");
		}
		case "error":
			return new RegExp(`(?<![\\w])${escaped}`, "g");
		case "url":
			return new RegExp(`${escaped}(?![\\w\/])`, "g");
	}
}

export function isPresent(anchor: Anchor, haystack: string): boolean {
	const regex = presenceRegex(anchor);
	regex.lastIndex = 0;
	return regex.test(haystack);
}
