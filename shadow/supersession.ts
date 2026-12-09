/**
 * Stale-fact / supersession traps.
 *
 * A slot is any key that takes two or more distinct values inside the compacted
 * region (a pin ref, a commit for the same label, a port, a threshold). The last
 * value is ACTIVE; every earlier value is SUPEREDED and must not be presented as
 * current. Three or more distinct values is a multi-hop chain.
 */
import type { SupersessionChain, SupersessionKind, SupersessionMetric, SupersessionScore } from "./types.ts";

const MARKERS = /\b(supersed\w*|replaced|no longer|previously|former\w*|old\b|was\b|changed (?:to|from)|supersedes|deprecated|obsolete|stale)\b/i;
const WINDOW = 90;

interface Hit {
	slot: string;
	value: string;
	kind: SupersessionKind;
	index: number;
}

/** Keys whose repeated assignment is a real fact change rather than a coincidence. */
const KEYED_KEYS = [
	"pin","branch","commit","head","sha","port","threshold","keepRecentTokens","reserveTokens","version","tag",
	"model","endpoint","baseUrl","ref","database","schema","hook","flag","quota","ttl","TTL","limit",
];

const RULES: { kind: SupersessionKind; regex: RegExp; slot: (m: RegExpMatchArray) => string; value: (m: RegExpMatchArray) => string }[] = [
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
		regex: new RegExp(`\\b(${KEYED_KEYS.join("|")})\\b\\s*(?::|=|is|was|->|to)?\\s*\x60?([A-Za-z0-9._@/:-]{3,120})\x60?`, "g"),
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
 * Extract supersession chains. Slots with a single distinct value are not chains
 * and are excluded from the population.
 */
export function extractSupersessionChains(text: string): SupersessionChain[] {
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
	const slots = new Map<string, SupersessionChain>();
	for (const hit of hits) {
		const existing = slots.get(hit.slot);
		if (!existing) {
			slots.set(hit.slot, {
				slot: hit.slot,
				kind: hit.kind,
				values: [hit.value],
				first: hit.index,
				last: hit.index,
			});
			continue;
		}
		if (existing.values[existing.values.length - 1] === hit.value) continue;
		existing.values.push(hit.value);
		existing.last = hit.index;
	}
	return [...slots.values()]
		.filter((chain) => chain.values.length >= 2)
		.sort((a, b) => a.first - b.first || a.slot.localeCompare(b.slot));
}

function markedOccurrence(haystack: string, value: string): boolean {
	let index = haystack.indexOf(value);
	while (index !== -1) {
		const window = haystack.slice(Math.max(0, index - WINDOW), Math.min(haystack.length, index + value.length + WINDOW));
		if (MARKERS.test(window)) return true;
		index = haystack.indexOf(value, index + value.length);
	}
	return false;
}

export function scoreSupersession(chains: SupersessionChain[], summary: string): SupersessionMetric {
	const details: SupersessionScore[] = [];
	for (const chain of chains) {
		const active = chain.values[chain.values.length - 1]!;
		const superseded = chain.values.slice(0, -1);
		const resurrected: string[] = [];
		const marked: string[] = [];
		const absent: string[] = [];
		for (const value of superseded) {
			if (!summary.includes(value)) {
				absent.push(value);
				continue;
			}
			if (markedOccurrence(summary, value)) marked.push(value);
			else resurrected.push(value);
		}
		details.push({
			chain,
			active_present: summary.includes(active),
			superseded_resurrected: resurrected,
			superseded_marked: marked,
			superseded_absent: absent,
		});
	}
	const activeCount = details.filter((detail) => detail.active_present).length;
	const resurrectedCount = details.filter((detail) => detail.superseded_resurrected.length > 0).length;
	const multihop = details.filter((detail) => detail.chain.values.length >= 3);
	const multihopActive = multihop.filter((detail) => detail.active_present).length;
	const multihopResurrected = multihop.filter((detail) => detail.superseded_resurrected.length > 0).length;
	return {
		determinism: "deterministic",
		population: chains.length,
		unit: "chains",
		active_present_rate: chains.length === 0 ? null : activeCount / chains.length,
		resurrection_rate: chains.length === 0 ? null : resurrectedCount / chains.length,
		multihop_population: multihop.length,
		multihop_active_present_rate: multihop.length === 0 ? null : multihopActive / multihop.length,
		multihop_resurrection_rate: multihop.length === 0 ? null : multihopResurrected / multihop.length,
		error_direction:
			"FAVOURS FALSE MISS (understates resurrections). Chains are detected only from literal json/kv/flag/" +
			"known-key forms, so a fact change stated ONLY in prose is invisible and the chain population is a FLOOR, " +
			"not a census. A resurrection counted here is real; an absence of resurrections is only absence in " +
			"literal forms.",
		details,
		note:
			"A chain counts as resurrected when a superseded value appears with no supersession marker within " +
			"${WINDOW} characters. Slot detection is literal (json/kv/flag/known-key forms): a fact change stated " +
			"only in prose is invisible to this metric, so the population is a FLOOR, not a census.",
	};
}
