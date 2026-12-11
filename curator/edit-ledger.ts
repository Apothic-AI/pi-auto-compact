/**
 * Edit ledger (Phase 5, item 19): every applied edit is attributable and
 * reversible from the ledger alone.
 *
 * NO SILENT FAILURE: an edit entry records WHAT changed (before/after text
 * with sha256 digests), WHY (the gate verdict, shrink verdict, or hook plan
 * that authorised it) and WHERE IT CAME FROM (boundary + source message
 * indexes + attempt key). Reverting is a pure function of the entry: the
 * pre-edit state is `entry.before`, and both directions verify digests, so a
 * torn or tampered entry fails loudly instead of reverting to a guess.
 *
 * The ledger is append-only JSONL. A reverted entry is never deleted; the
 * revert produces a new entry (`revertOf`) so the history shows the edit,
 * its reversal, and the state at every point.
 */
import { createHash } from "node:crypto";

export interface EditLedgerConfig {
	/** Opt-in until Phase 6: unset means no Phase 5 edit attribution is written. */
	enabled: boolean;
}

export const DEFAULT_EDIT_LEDGER_CONFIG: EditLedgerConfig = { enabled: false };

export interface EditLedgerEntry {
	schema: 1;
	id: string;
	at: number;
	kind: string;
	boundary: string;
	what: string;
	why: string;
	attemptKey?: string;
	sourceMessageIndexes: number[];
	before: string;
	after: string;
	beforeDigest: string;
	afterDigest: string;
	revertOf?: string;
}

export function digestText(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface CreateEditInput {
	at: number;
	kind: string;
	boundary: string;
	what: string;
	why: string;
	before: string;
	after: string;
	attemptKey?: string;
	sourceMessageIndexes?: readonly number[];
	/** Explicit id for tests; otherwise derived deterministically from content. */
	id?: string;
	revertOf?: string;
}

export function createEditLedgerEntry(input: CreateEditInput): EditLedgerEntry {
	const beforeDigest = digestText(input.before);
	const afterDigest = digestText(input.after);
	const id =
		input.id ??
		`edit-${digestText(`${input.boundary}\u0000${input.kind}\u0000${input.at}\u0000${input.why}\u0000${beforeDigest}\u0000${afterDigest}`).slice(0, 16)}`;
	return {
		schema: 1,
		id,
		at: input.at,
		kind: input.kind,
		boundary: input.boundary,
		what: input.what,
		why: input.why,
		...(input.attemptKey !== undefined ? { attemptKey: input.attemptKey } : {}),
		sourceMessageIndexes: [...(input.sourceMessageIndexes ?? [])],
		before: input.before,
		after: input.after,
		beforeDigest,
		afterDigest,
		...(input.revertOf !== undefined ? { revertOf: input.revertOf } : {}),
	};
}

function assertEntry(entry: EditLedgerEntry): void {
	if (digestText(entry.before) !== entry.beforeDigest) {
		throw new Error(`edit ${entry.id} before digest mismatch: ledger entry is torn or tampered`);
	}
	if (digestText(entry.after) !== entry.afterDigest) {
		throw new Error(`edit ${entry.id} after digest mismatch: ledger entry is torn or tampered`);
	}
}

/** Apply an edit to `state`; throws unless state is exactly the entry's before. */
export function applyEditToState(state: string, entry: EditLedgerEntry): string {
	assertEntry(entry);
	if (state !== entry.before) {
		throw new Error(`edit ${entry.id} does not apply: current state is not the entry's before text`);
	}
	return entry.after;
}

/**
 * Revert one edit from the ledger. `state` must be exactly the entry's after
 * text; the result is the pre-edit state plus the revert record. This is the
 * reversibility arm: apply, read back, revert, and the state matches the
 * pre-edit state byte-for-byte.
 */
export function revertEditFromLedger(
	state: string,
	entries: readonly EditLedgerEntry[],
	id: string,
	at: number,
): { state: string; entry: EditLedgerEntry } {
	const found = entries.find((entry) => entry.id === id);
	if (!found) throw new Error(`edit ${id} not found in ledger`);
	assertEntry(found);
	if (state !== found.after) {
		throw new Error(`edit ${id} does not revert: current state is not the entry's after text`);
	}
	return {
		state: found.before,
		entry: createEditLedgerEntry({
			at,
			kind: "revert",
			boundary: found.boundary,
			what: `revert ${found.kind}: ${found.what}`,
			why: `reversal of ledger edit ${found.id}`,
			before: found.after,
			after: found.before,
			attemptKey: found.attemptKey,
			sourceMessageIndexes: found.sourceMessageIndexes,
			revertOf: found.id,
		}),
	};
}

export function serializeEditLedgerEntry(entry: EditLedgerEntry): string {
	return `${JSON.stringify(entry)}\n`;
}

/** Parse JSONL ledger text. A torn last line is skipped, never half-applied. */
export function parseEditLedgerEntries(text: string): EditLedgerEntry[] {
	const out: EditLedgerEntry[] = [];
	for (const line of text.split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			const parsed = JSON.parse(line) as EditLedgerEntry;
			if (
				parsed &&
				parsed.schema === 1 &&
				typeof parsed.id === "string" &&
				typeof parsed.before === "string" &&
				typeof parsed.after === "string" &&
				typeof parsed.beforeDigest === "string" &&
				typeof parsed.afterDigest === "string"
			) {
				out.push(parsed);
			}
		} catch {
			// A partially written line is not evidence; skip it.
		}
	}
	return out;
}
