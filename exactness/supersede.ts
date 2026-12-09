/**
 * Supersedes chains, resolved per hop.
 *
 * The failure this prevents, measured in Phase 0: SUPERSEDED VALUE PRESENTED AS
 * CURRENT 42.4% of chains. A summary that mentions the old pin next to the new
 * one, with no marker, does not just lose a fact — it asserts a stale one.
 *
 * A slot is any key that takes two or more distinct values inside the compacted
 * region (a pin ref, a commit for the same label, a port, a threshold). Values
 * are ordered by first appearance, the last is ACTIVE, and every earlier value is
 * carried TAGGED `SUPERSEDED` with its sequence number and the timestamp of the
 * message that carried it. Resolution is per hop and purely mechanical: no model
 * decides which value is current.
 *
 * LIMIT, stated because it bounds every claim made from this: chains are detected
 * only from literal json/kv/flag/known-key forms. A fact change stated only in
 * prose is invisible here, so the chain population is a FLOOR, not a census. An
 * absence of chains is not evidence that nothing changed.
 */
import type { ResolvedChain, SupersedeHop, SupersessionChain, SupersessionKind } from "./types.ts";
import { segmentAt, type Region } from "./region.ts";

const MARKERS =
	/\b(supersed\w*|replaced|no longer|previously|former\w*|old\b|was\b|changed (?:to|from)|supersedes|deprecated|obsolete|stale)\b/i;
/** Characters either side of an occurrence in which a supersession marker still counts. */
export const MARKER_WINDOW = 90;

interface Hit {
	slot: string;
	value: string;
	kind: SupersessionKind;
	index: number;
}

export interface SupersedeChain {
	slot: string;
	kind: SupersessionKind;
	/** Distinct values in first-appearance order, with the offset where each first appeared. */
	hops: { value: string; index: number }[];
	first: number;
	last: number;
}

/** Keys whose repeated assignment is a real fact change rather than a coincidence. */
const KEYED_KEYS = [
	"pin","branch","commit","head","sha","port","threshold","keepRecentTokens","reserveTokens","version","tag",
	"model","endpoint","baseUrl","ref","database","schema","hook","flag","quota","ttl","TTL","limit",
];

const RULES: {
	kind: SupersessionKind;
	regex: RegExp;
	slot: (m: RegExpMatchArray) => string;
	value: (m: RegExpMatchArray) => string;
}[] = [
	{
		kind: "json",
		regex: /"([A-Za-z_][\w.-]{1,40})"\s*:\s*"([^"\n]{2,120})"/g,
		slot: (m) => m[1]!.toLowerCase(),
		value: (m) => m[2]!,
	},
	{
		kind: "kv",
		regex: /\b([A-Za-z_][\w.-]{1,40})\s*=\s*([A-Za-z0-9._@/:-]{2,120})/g,
		slot: (m) => m[1]!.toLowerCase(),
		value: (m) => m[2]!,
	},
	{
		kind: "flag",
		regex: /--([a-z][\w-]{1,40})[= ]+([A-Za-z0-9._@/:-]{2,120})/g,
		slot: (m) => `flag:${m[1]!.toLowerCase()}`,
		value: (m) => m[2]!,
	},
	{
		kind: "keyed",
		regex: new RegExp(
			`\\b(${KEYED_KEYS.join("|")})\\b\\s*(?::|=|is|was|->|to)?\\s*\u0060?([A-Za-z0-9._@/:-]{3,120})\u0060?`,
			"g",
		),
		slot: (m) => m[1]!.toLowerCase(),
		value: (m) => m[2]!,
	},
	{
		kind: "keyed",
		regex: /(?:^|\s)([a-z][\w.-]{2,40}):\s*([A-Za-z0-9._@/-]{4,120})\s*$/gm,
		slot: (m) => m[1]!.toLowerCase(),
		value: (m) => m[2]!,
	},
];

function normaliseValue(value: string): string {
	return value.replace(/^[\u0060'"]+|[\u0060'".,;:)\]]+$/g, "");
}

/**
 * Extract supersede chains. Slots with a single distinct value are not chains and
 * are excluded from the population.
 */
export function extractSupersedeChains(text: string): SupersedeChain[] {
	const hits: Hit[] = [];
	for (const rule of RULES) {
		for (const match of text.matchAll(rule.regex)) {
			const value = normaliseValue(rule.value(match));
			if (value.length < 2) continue;
			// A bare word like "to" or "the" is not a value.
			if (!/[0-9]/.test(value) && !/[/._@:-]/.test(value) && value.length < 5) continue;
			hits.push({ slot: rule.slot(match), value, kind: rule.kind, index: match.index ?? 0 });
		}
	}
	hits.sort((a, b) => a.index - b.index);
	const slots = new Map<string, SupersedeChain>();
	for (const hit of hits) {
		const existing = slots.get(hit.slot);
		if (!existing) {
			slots.set(hit.slot, {
				slot: hit.slot,
				kind: hit.kind,
				hops: [{ value: hit.value, index: hit.index }],
				first: hit.index,
				last: hit.index,
			});
			continue;
		}
		if (existing.hops[existing.hops.length - 1]!.value === hit.value) continue;
		existing.hops.push({ value: hit.value, index: hit.index });
		existing.last = hit.index;
	}
	return [...slots.values()]
		.filter((chain) => chain.hops.length >= 2)
		.sort((a, b) => a.first - b.first || a.slot.localeCompare(b.slot));
}

/** Project to the measurement harness's shape so `shadow/` keeps one definition. */
export function toSupersessionChains(chains: readonly SupersedeChain[]): SupersessionChain[] {
	return chains.map((chain) => ({
		slot: chain.slot,
		kind: chain.kind,
		values: chain.hops.map((hop) => hop.value),
		first: chain.first,
		last: chain.last,
	}));
}

/** Attach sequence numbers and the timestamp of the message that carried each value. */
export function resolveChains(chains: readonly SupersedeChain[], region: Region): ResolvedChain[] {
	return chains.map((chain) => {
		const hops: SupersedeHop[] = chain.hops.map((hop, index) => ({
			seq: index + 1,
			value: hop.value,
			first: hop.index,
			last: hop.index,
			timestampMs: segmentAt(region, hop.index)?.timestampMs ?? null,
		}));
		return { slot: chain.slot, kind: chain.kind, hops, active: hops[hops.length - 1]! };
	});
}

/** True when an occurrence of `value` in `haystack` sits inside a supersession marker window. */
export function hasSupersessionMarker(haystack: string, value: string): boolean {
	let index = haystack.indexOf(value);
	while (index !== -1) {
		const window = haystack.slice(
			Math.max(0, index - MARKER_WINDOW),
			Math.min(haystack.length, index + value.length + MARKER_WINDOW),
		);
		if (MARKERS.test(window)) return true;
		index = haystack.indexOf(value, index + value.length);
	}
	return false;
}

export interface Resurrection {
	slot: string;
	value: string;
}

/**
 * Superseded values the summary mentions with no marker — i.e. presented as
 * current. Reported rather than repaired: the layer cannot rewrite a model's
 * summary, and Phase 5's gate is what verifies the summary itself.
 */
export function scanResurrections(chains: readonly SupersedeChain[], summary: string): Resurrection[] {
	const out: Resurrection[] = [];
	for (const chain of chains) {
		const superseded = chain.hops.slice(0, -1).map((hop) => hop.value);
		for (const value of superseded) {
			if (!summary.includes(value)) continue;
			if (hasSupersessionMarker(summary, value)) continue;
			out.push({ slot: chain.slot, value });
		}
	}
	return out;
}

/** ISO-8601 UTC seconds, or null. Never reads the clock: only message data. */
function isoOrNull(timestampMs: number | null): string | null {
	if (timestampMs === null || !Number.isFinite(timestampMs)) return null;
	return new Date(timestampMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function renderSupersedes(chains: readonly ResolvedChain[]): string {
	const lines: string[] = [];
	lines.push("### Supersedes chains (active value first; superseded values are NOT current)");
	lines.push(
		"Resolved mechanically from the order values appear in the compacted region. A value listed as " +
			"SUPERSEDED must never be used as the current value; if any other part of this checkpoint names a " +
			"different value for one of these slots, that mention is stale and the ACTIVE value below is current. " +
			"Verbatim quotes keep their original wording by design: they are history of what was said at the " +
			"time, not a statement of current state.",
	);
	if (chains.length === 0) {
		lines.push(
			"[no literal fact-change chain detected in the compacted region — this is a FLOOR, not evidence " +
				"that nothing changed]",
		);
		return lines.join("\n");
	}
	for (const chain of chains) {
		const when = isoOrNull(chain.active.timestampMs);
		lines.push(
			`- \u0060${chain.slot}\u0060 — ACTIVE (seq ${chain.active.seq}${
				when ? `, ${when}` : ""
			}): \u0060${chain.active.value}\u0060`,
		);
		const superseded = chain.hops.slice(0, -1).map((hop) => {
			const at = isoOrNull(hop.timestampMs);
			return `\u0060${hop.value}\u0060 (seq ${hop.seq}${at ? `, ${at}` : ""})`;
		});
		if (superseded.length > 0) {
			lines.push(`  SUPERSEDED — do not use: ${superseded.join(", ")}`);
		}
	}
	return lines.join("\n");
}
