/**
 * Verbatim instruction ledger.
 *
 * A summary paraphrases; an instruction that is paraphrased loses its force (and
 * a paraphrase of "do not close the bead" can read as permission to close it).
 * So the checkpoint carries the operator's and leader's own words from the
 * compacted region, copied byte-for-byte, newest first, with every elision
 * marked by its exact character count.
 *
 * SYNTHETIC ROWS ARE EXCLUDED, deterministically: injected context blocks,
 * system reminders, skill expansions and compaction continuation framing are not
 * a human speaking, so quoting them as "instructions" would invent authority
 * they do not have. A row is excluded only when the marker STARTS the trimmed
 * text — a real brief that merely mentions `<pi_context>` mid-sentence is kept.
 */
import type { UserText } from "./region.ts";

export type ScaffoldReason =
	| "injected-context"
	| "compaction-summary"
	| "skill-expansion"
	| "system-reminder"
	| "empty";

/** Markers must START the trimmed message to classify it; see the module comment. */
const SCAFFOLD_STARTS: { reason: ScaffoldReason; markers: string[] }[] = [
	{
		reason: "injected-context",
		markers: [
			"<pi_context>",
			"<project_context>",
			"<available_skills>",
			"<current_datetime>",
			"<english_to_operator>",
			"<negate_caveman>",
			"<upstream_pi_rule>",
		],
	},
	{
		reason: "compaction-summary",
		markers: ["<summary>", "This session is being continued", "The conversation above was compacted"],
	},
	{
		reason: "skill-expansion",
		markers: ["# Skill:", "<skill "],
	},
	{
		reason: "system-reminder",
		markers: ["<system-reminder>", "<codemode_reminder>", "<todo_reminder>"],
	},
];

export function classifyScaffold(text: string): ScaffoldReason | null {
	const trimmed = text.trimStart();
	if (trimmed.trim().length === 0) return "empty";
	for (const rule of SCAFFOLD_STARTS) {
		for (const marker of rule.markers) {
			if (trimmed.startsWith(marker)) return rule.reason;
		}
	}
	return null;
}

export interface LedgerEntry {
	messageIndex: number;
	timestampMs: number | null;
	originalChars: number;
	/** Characters quoted from the start of the message, byte-identical prefix. */
	headChars: number;
	/** Characters quoted from the end of the message, byte-identical suffix. */
	tailChars: number;
	/** originalChars - headChars - tailChars. Zero means the message was quoted whole. */
	elidedChars: number;
	head: string;
	tail: string;
	/** 1-based position in the ledger, newest first. */
	rank: number;
}

export interface LedgerExclusion {
	messageIndex: number;
	reason: ScaffoldReason;
}

export interface Ledger {
	entries: LedgerEntry[];
	excluded: LedgerExclusion[];
	excludedByReason: Partial<Record<ScaffoldReason, number>>;
	/** Real messages found in the region, before budgeting. */
	realMessages: number;
	/** Real messages not quoted because the budget was exhausted. */
	notQuoted: number;
	chars: number;
	budgetChars: number;
}

export interface LedgerOptions {
	/** Total characters of quoted content across all messages. */
	budgetChars?: number;
	/** Maximum characters quoted from a single message. */
	perMessageChars?: number;
	/** Share of `perMessageChars` taken from the start of an elided message. */
	headRatio?: number;
}

export const DEFAULT_LEDGER_BUDGET = 6000;
export const DEFAULT_PER_MESSAGE_CHARS = 2000;

function cutAtLine(text: string, index: number, direction: "before" | "after"): number {
	if (direction === "before") {
		const found = text.lastIndexOf("\n", Math.max(0, index - 1));
		return found > 0 ? found : index;
	}
	const found = text.indexOf("\n", index);
	return found === -1 ? index : found;
}

/**
 * Split a message into a byte-identical head and tail around a counted elision.
 * Cuts prefer line boundaries so the retained halves end on a whole line, and
 * never overlap: `head.length + tail.length <= limit`.
 */
export function elideMessage(
	text: string,
	limit: number,
	headRatio = 0.6,
): { head: string; tail: string; elidedChars: number } {
	if (text.length <= limit) return { head: text, tail: "", elidedChars: 0 };
	const headLimit = Math.max(1, Math.floor(limit * headRatio));
	const tailLimit = Math.max(0, limit - headLimit);
	let headEnd = cutAtLine(text, headLimit, "before");
	if (headEnd < 1) headEnd = headLimit;
	let tailStart = tailLimit > 0 ? cutAtLine(text, text.length - tailLimit, "after") : text.length;
	if (tailStart < headEnd) tailStart = text.length - tailLimit;
	if (tailStart < headEnd) tailStart = headEnd;
	const head = text.slice(0, headEnd);
	const tail = tailStart < text.length ? text.slice(tailStart) : "";
	return { head, tail, elidedChars: text.length - head.length - tail.length };
}

/**
 * Build the ledger. Newest first, deterministic, with every omission counted:
 * a scaffold row, a message that does not fit the budget, and an elided middle
 * are all reported rather than quietly dropped.
 */
export function buildLedger(userMessages: readonly UserText[], options: LedgerOptions = {}): Ledger {
	const budgetChars = options.budgetChars ?? DEFAULT_LEDGER_BUDGET;
	const perMessageChars = options.perMessageChars ?? DEFAULT_PER_MESSAGE_CHARS;
	const headRatio = options.headRatio ?? 0.6;
	const excluded: LedgerExclusion[] = [];
	const excludedByReason: Partial<Record<ScaffoldReason, number>> = {};
	const real: UserText[] = [];
	for (const message of userMessages) {
		const reason = classifyScaffold(message.text);
		if (reason) {
			excluded.push({ messageIndex: message.messageIndex, reason });
			excludedByReason[reason] = (excludedByReason[reason] ?? 0) + 1;
			continue;
		}
		real.push(message);
	}

	const entries: LedgerEntry[] = [];
	let chars = 0;
	let notQuoted = 0;
	// Newest first: the last message in the region is the most recent instruction.
	for (let index = real.length - 1; index >= 0; index -= 1) {
		const message = real[index]!;
		const remaining = budgetChars - chars;
		if (remaining <= 0) {
			notQuoted += 1;
			continue;
		}
		const allowance = Math.min(perMessageChars, remaining);
		const elided = elideMessage(message.text, allowance, headRatio);
		if (elided.head.length === 0 && elided.tail.length === 0) {
			notQuoted += 1;
			continue;
		}
		chars += elided.head.length + elided.tail.length;
		entries.push({
			messageIndex: message.messageIndex,
			timestampMs: message.timestampMs,
			originalChars: message.text.length,
			headChars: elided.head.length,
			tailChars: elided.tail.length,
			elidedChars: elided.elidedChars,
			head: elided.head,
			tail: elided.tail,
			rank: entries.length + 1,
		});
	}

	return {
		entries,
		excluded,
		excludedByReason,
		realMessages: real.length,
		notQuoted,
		chars,
		budgetChars,
	};
}

/** ISO-8601 UTC seconds, or null. Never reads the clock: only message data. */
export function isoOrNull(timestampMs: number | null): string | null {
	if (timestampMs === null || !Number.isFinite(timestampMs)) return null;
	return new Date(timestampMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function renderLedger(ledger: Ledger): string {
	const lines: string[] = [];
	lines.push("### Verbatim instructions from the compacted region (newest first)");
	lines.push(
		"Copied byte-for-byte from operator and leader messages; every elision is marked with its exact " +
			"character count. WHERE THESE WORDS CONFLICT WITH THE SUMMARY ABOVE, THESE WORDS WIN.",
	);
	if (ledger.entries.length === 0) {
		lines.push("[no real user/leader message in the compacted region]");
	}
	for (const entry of ledger.entries) {
		const when = isoOrNull(entry.timestampMs) ?? "timestamp unavailable";
		const shown = entry.headChars + entry.tailChars;
		const elision =
			entry.elidedChars > 0 ? `${shown} kept, ${entry.elidedChars} elided` : "complete";
		lines.push(
			`[verbatim ${entry.rank}/${ledger.entries.length} · ${when} · ${entry.originalChars} chars, ${elision}]`,
		);
		lines.push(entry.head);
		if (entry.elidedChars > 0) {
			lines.push(`[elided ${entry.elidedChars} characters verbatim]`);
			lines.push(entry.tail);
		}
		lines.push(`[end verbatim ${entry.rank}/${ledger.entries.length}]`);
	}
	const excludedParts = Object.entries(ledger.excludedByReason)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([reason, count]) => `${reason} ${count}`);
	lines.push(
		`excluded as synthetic/scaffold (counted, not quoted): ${
			excludedParts.length > 0 ? excludedParts.join(", ") : "none"
		}`,
	);
	lines.push(
		`quoted ${ledger.entries.length} of ${ledger.realMessages} real message(s), ${ledger.chars} chars of a ` +
			`${ledger.budgetChars} char budget; not quoted (budget exhausted): ${ledger.notQuoted}`,
	);
	return lines.join("\n");
}
