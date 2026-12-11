/**
 * Epistemic stance machinery (Phase 5, item 20).
 *
 * A summary hardens uncertainty into fact when a hedged claim ("maybe the pin
 * is X") is restated without its hedge. This module is the deterministic half
 * of the defence: it extracts hedged claims from the region and checks whether
 * a candidate summary carries them in an asserted section instead of the
 * UNVERIFIED section. The prompt half (telling the model to route uncertain
 * material to UNVERIFIED) lives in `request.ts`; this module proves the
 * routing happened.
 */

import { flattenRegion } from "../exactness/region.ts";

export const UNVERIFIED_HEADING = "## UNVERIFIED";

const HEDGE =
	/\b(maybe|might|possibly|presumably|probably|i think|i believe|unverified|unconfirmed|not sure|uncertain|unclear|could be|may be|assumed|assuming|appears? to be|seems? like|suspect(?:ed|s)?)\b/i;

export interface UncertainItem {
	/** The hedged sentence, verbatim from the region. */
	text: string;
	messageIndex: number;
	timestampMs: number | null;
	reason: string;
}

function splitSentences(text: string): string[] {
	return text
		.split(/(?<=[.!?])\s+|\n+/)
		.map((sentence) => sentence.replace(/\s+/g, " ").trim())
		.filter((sentence) => sentence.length >= 12);
}

const STOP = new Set([
	"about","after","again","against","also","always","another","anything","because","before","being","between","both",
	"cannot","could","during","each","every","from","have","having","here","into","itself","just","keep","keeps",
	"like","made","make","many","might","must","never","only","other","over","same","should","since","some","still",
	"such","than","that","their","them","then","there","these","they","this","those","through","under","until","very",
	"what","when","where","which","while","will","with","within","without","would","your","maybe","possibly",
	"presumably","probably","think","believe","seems","appears","suspect","unclear","uncertain","assumed","assuming",
]);

/** Distinctive content terms of a sentence (long words, hex ids and paths count most). */
export function distinctiveTerms(text: string): string[] {
	const words = text.toLowerCase().match(/[a-z0-9][a-z0-9_./:@-]{3,}/g) ?? [];
	const terms: string[] = [];
	for (const word of words) {
		if (STOP.has(word)) continue;
		if (!terms.includes(word)) terms.push(word);
	}
	return terms;
}

/**
 * Hedged claims in the region, in order, deduplicated. Only user and assistant
 * text counts: a tool result containing "might" is data about the tool, not an
 * uncertain assertion by a speaker.
 */
export function extractUncertainItems(
	messages: readonly unknown[],
	options: { maxItems?: number } = {},
): UncertainItem[] {
	const maxItems = Math.max(1, Math.floor(options.maxItems ?? 20) || 20);
	const region = flattenRegion(messages);
	const items: UncertainItem[] = [];
	const seen = new Set<string>();
	for (const segment of region.segments) {
		if (segment.role !== "user" && segment.role !== "assistant") continue;
		if (segment.kind !== "text") continue;
		for (const sentence of splitSentences(segment.text)) {
			const match = sentence.match(HEDGE);
			if (!match) continue;
			if (sentence.endsWith("?")) continue;
			const key = sentence.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			items.push({
				text: sentence,
				messageIndex: segment.messageIndex,
				timestampMs: segment.timestampMs,
				reason: `hedge "${match[0]}"`,
			});
			if (items.length >= maxItems) return items;
		}
	}
	return items;
}

/** Split a summary into the UNVERIFIED section body and everything asserted outside it. */
export function splitUnverifiedSection(summary: string): { unverified: string; asserted: string } {
	const lines = summary.split("\n");
	let start = -1;
	let end = lines.length;
	for (let i = 0; i < lines.length; i += 1) {
		if (/^##\s+UNVERIFIED\b/i.test(lines[i]!.trim())) {
			start = i;
			break;
		}
	}
	if (start === -1) return { unverified: "", asserted: summary };
	for (let i = start + 1; i < lines.length; i += 1) {
		if (/^##\s+/.test(lines[i]!.trim())) {
			end = i;
			break;
		}
	}
	const unverified = lines.slice(start + 1, end).join("\n");
	const asserted = [...lines.slice(0, start), ...lines.slice(end)].join("\n");
	return { unverified, asserted };
}

export interface HardenedUncertainty {
	item: UncertainItem;
	matchedTerms: string[];
	termCount: number;
}

/**
 * Uncertain items whose distinctive terms appear in ASSERTED sections. An item
 * carried only in UNVERIFIED is correctly routed; the same terms asserted
 * elsewhere mean the hedge was dropped somewhere — the exact hardening this
 * rule exists to catch. Threshold: >=60% of distinctive terms present.
 */
export function findHardenedUncertainty(
	summary: string,
	items: readonly UncertainItem[],
	options: { termThreshold?: number } = {},
): HardenedUncertainty[] {
	const threshold = options.termThreshold ?? 0.6;
	const { asserted } = splitUnverifiedSection(summary);
	const lower = asserted.toLowerCase();
	const out: HardenedUncertainty[] = [];
	for (const item of items) {
		const terms = distinctiveTerms(item.text);
		if (terms.length === 0) continue;
		const matched = terms.filter((term) => lower.includes(term));
		if (matched.length / terms.length >= threshold) {
			out.push({ item, matchedTerms: matched, termCount: terms.length });
		}
	}
	return out;
}
