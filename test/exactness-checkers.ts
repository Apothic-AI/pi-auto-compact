/**
 * DETERMINISTIC property checkers for the exactness layer.
 *
 * Each checker answers one acceptance property over an ARBITRARY text, so a test
 * can prove two things with the same code: that the production rendering
 * satisfies the property, and that a deliberately mutated rendering (a truncation,
 * a silent drop, an unmarked superseded value) FAILS it. A checker that cannot go
 * red is decoration, so every test file ships a mutant arm.
 */
import { createHash } from "node:crypto";
import type { AnchorIndex } from "../exactness/anchors.ts";
import type { Ledger } from "../exactness/ledger.ts";
import type { RecoveryInput } from "../exactness/render.ts";
import type { ResolvedChain } from "../exactness/types.ts";

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * PROPERTY (item 4): every carried value appears byte-identical, and every
 * uncarried value is counted by reason and category — emitted + dropped === total,
 * per category. A silent drop is the defect.
 */
export function anchorViolations(index: AnchorIndex, text: string): string[] {
	const violations: string[] = [];
	for (const anchor of index.anchors) {
		if (!text.includes(anchor.value)) {
			violations.push(`missing exact value [${anchor.category}] ${anchor.value}`);
		}
	}
	for (const category of Object.keys(index.totals) as (keyof AnchorIndex["totals"])[]) {
		const dropped = index.drops
			.filter((drop) => drop.category === category)
			.reduce((sum, drop) => sum + drop.count, 0);
		const accounted = index.emitted[category] + dropped;
		if (accounted !== index.totals[category]) {
			violations.push(
				`${category}: emitted ${index.emitted[category]} + dropped ${dropped} != total ${index.totals[category]}`,
			);
		}
	}
	const totalDropped = index.drops.reduce((sum, drop) => sum + drop.count, 0);
	if (totalDropped > 0) {
		if (!text.includes("dropped and counted (a drop is never silent)")) {
			violations.push("drop line missing: a drop must be recorded, not silent");
		}
		for (const drop of index.drops) {
			const pattern = new RegExp(`${escapeRegex(drop.category)} ${drop.count}(?![0-9])`);
			if (!pattern.test(text)) {
				violations.push(`drop count not rendered: ${drop.reason} ${drop.category} ${drop.count}`);
			}
		}
	}
	return violations;
}

/**
 * PROPERTY (item 5): quoted halves are byte-identical prefix/suffix slices of the
 * real message, every elided middle is counted and its count rendered, the ledger
 * is newest-first, and the budget is respected.
 */
export function ledgerViolations(
	ledger: Ledger,
	sources: readonly { messageIndex: number; text: string }[],
	text: string,
): string[] {
	const violations: string[] = [];
	let previousIndex = Number.POSITIVE_INFINITY;
	for (const entry of ledger.entries) {
		const source = sources.find((candidate) => candidate.messageIndex === entry.messageIndex);
		if (!source) {
			violations.push(`quoted message ${entry.messageIndex} is not in the region`);
			continue;
		}
		if (!source.text.startsWith(entry.head)) {
			violations.push(`message ${entry.messageIndex}: head is not a byte-identical prefix`);
		}
		if (entry.tail.length > 0 && !source.text.endsWith(entry.tail)) {
			violations.push(`message ${entry.messageIndex}: tail is not a byte-identical suffix`);
		}
		const expectedElided = source.text.length - entry.headChars - entry.tailChars;
		if (entry.elidedChars !== expectedElided) {
			violations.push(
				`message ${entry.messageIndex}: elided ${entry.elidedChars} != ${expectedElided} unaccounted characters`,
			);
		}
		if (entry.elidedChars > 0 && !text.includes(`[elided ${entry.elidedChars} characters verbatim]`)) {
			violations.push(`message ${entry.messageIndex}: elision of ${entry.elidedChars} not rendered`);
		}
		if (entry.messageIndex >= previousIndex) {
			violations.push(`ledger is not newest-first at message ${entry.messageIndex}`);
		}
		previousIndex = entry.messageIndex;
	}
	const used = ledger.entries.reduce((sum, entry) => sum + entry.headChars + entry.tailChars, 0);
	if (used > ledger.budgetChars) {
		violations.push(`ledger used ${used} chars of a ${ledger.budgetChars} char budget`);
	}
	for (const [reason, count] of Object.entries(ledger.excludedByReason ?? {})) {
		if (!new RegExp(`${escapeRegex(reason)} ${count}(?![0-9])`).test(text)) {
			violations.push(`excluded ${reason} count ${count} not rendered`);
		}
	}
	if (ledger.notQuoted > 0 && !text.includes(`not quoted (budget exhausted): ${ledger.notQuoted}`)) {
		violations.push(`not-quoted count ${ledger.notQuoted} not rendered`);
	}
	return violations;
}

/**
 * PROPERTY (item 6): the active value is carried as active, and every occurrence
 * of a superseded value is either on a line marked SUPERSEDED, inside the active
 * value (a genuine prefix match, not a resurrection), or inside a verbatim quote.
 *
 * A verbatim quote is HISTORY: it records what was said at the time, so an old
 * value inside one is not a claim about current state (item 5 requires those
 * quotes to be byte-identical, so their values cannot be rewritten). Every other
 * superseded occurrence must carry a marker.
 */
export function supersedeViolations(chains: readonly ResolvedChain[], text: string): string[] {
	const violations: string[] = [];
	if (chains.length === 0) return violations;
	const lines = text.split("\n");
	const exempt: boolean[] = [];
	let inVerbatim = false;
	for (const [index, line] of lines.entries()) {
		if (line.startsWith("[verbatim ")) inVerbatim = true;
		exempt[index] = inVerbatim;
		if (line.startsWith("[end verbatim ")) inVerbatim = false;
	}
	for (const chain of chains) {
		if (!text.includes(`ACTIVE (seq ${chain.active.seq}`)) {
			violations.push(`slot ${chain.slot}: active sequence ${chain.active.seq} not rendered as active`);
		}
		if (!text.includes(chain.active.value)) {
			violations.push(`slot ${chain.slot}: active value ${chain.active.value} missing`);
		}
		for (const hop of chain.hops.slice(0, -1)) {
			const occurrences = lines.filter(
				(line, index) => line.includes(hop.value) && exempt[index] !== true,
			);
			if (occurrences.length === 0) continue; // absent is safe; the defect is presenting it as current
			for (const line of occurrences) {
				if (line.includes("SUPERSEDED")) continue;
				if (line.includes(chain.active.value)) continue;
				violations.push(
					`slot ${chain.slot}: superseded value ${hop.value} presented without a SUPERSEDED marker`,
				);
			}
		}
	}
	return violations;
}

/** PROPERTY (item 7): the footer names a real pointer and tells the reader not to guess. */
export function recoveryViolations(text: string, input: RecoveryInput): string[] {
	const violations: string[] = [];
	if (!text.includes("append-only")) violations.push("recovery footer does not state the originals are append-only");
	if (!text.includes("grep -F")) violations.push("recovery footer has no search instruction");
	if (!text.includes("do not guess")) violations.push("recovery footer does not forbid guessing");
	if (input.transcriptPath && !text.includes(input.transcriptPath)) {
		violations.push("recovery footer does not name the transcript path");
	}
	if (!input.transcriptPath && input.sessionId && !text.includes(input.sessionId)) {
		violations.push("recovery footer does not name the session id");
	}
	if (!input.transcriptPath && !input.sessionId && !text.includes("unavailable")) {
		violations.push("recovery footer does not say the pointer is unavailable");
	}
	if (input.firstKeptEntryId && !text.includes(input.firstKeptEntryId)) {
		violations.push("recovery footer does not name the first kept entry");
	}
	return violations;
}

/** PROPERTY (item 8): every handoff guard is present, by id, in the framing. */
export function guardViolations(text: string, guards: readonly { id: string }[]): string[] {
	const violations: string[] = [];
	for (const guard of guards) {
		if (!text.includes(`[${guard.id}]`)) violations.push(`handoff guard [${guard.id}] missing`);
	}
	return violations;
}
