/**
 * Validity checks for a prepared-ahead candidate (Phase 3, item 14).
 *
 * A candidate is a summary of a COPY of the conversation at one instant. Between
 * that instant and the compaction boundary the world can move: a new session, a
 * model switch, a rotated pin, a context edit, an append-only growth. The splice
 * is allowed only when every one of those is proven unchanged.
 *
 * Each check is separate and named, because "invalid" with no reason cannot be
 * counted in the discarded-candidate budget. The tests force each field invalid
 * one at a time and assert that the specific reason fires; a check that has never
 * rejected anything is unproven.
 */
import type { Message } from "@earendil-works/pi-ai/compat";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { digestJson } from "./request.ts";
import type { InvalidationReason, PreparedCandidate, ValidityResult } from "./types.ts";

const TURN_START_ROLES = new Set(["user", "bashExecution", "custom", "branchSummary", "compactionSummary"]);

/** Content digest of one projected entry's source record. */
export function entryDigest(entry: ProjectedSessionEntry): string {
	return digestJson(entry.sourceEntry);
}

/**
 * A legal compaction cut point: an assistant message, or a message that starts a
 * turn. Pi never cuts at a tool result, because a call and its result must stay
 * together.
 */
export function isCutPointEntry(entry: ProjectedSessionEntry): boolean {
	return entry.messages.some(
		(message) => message.role === "assistant" || TURN_START_ROLES.has(message.role),
	);
}

export interface CandidateValidityInput {
	candidate: PreparedCandidate;
	generation: number;
	modelKey: string;
	promptVersion: string;
	authFingerprint: string | null;
	entries: readonly ProjectedSessionEntry[];
	llmMessages: readonly Message[];
	nowMs: number;
	maxAgeMs: number;
}

export interface ValidityOptions {
	/**
	 * Test-only mutation control: pretend a named check passed. This is how an
	 * acceptance arm proves the SAME candidate would have spliced without that
	 * check, so the rejection is attributable to the check and not to fixture noise.
	 */
	skip?: readonly InvalidationReason[];
}

export function validateCandidate(
	input: CandidateValidityInput,
	options: ValidityOptions = {},
): ValidityResult {
	const skipped = new Set(options.skip ?? []);
	const reasons: InvalidationReason[] = [];
	const details: string[] = [];
	const fail = (reason: InvalidationReason, detail: string): void => {
		if (skipped.has(reason)) return;
		reasons.push(reason);
		details.push(`${reason}: ${detail}`);
	};
	const { candidate } = input;

	if (input.nowMs - candidate.preparedAtMs > input.maxAgeMs) {
		fail(
			"age",
			`candidate is ${Math.round((input.nowMs - candidate.preparedAtMs) / 1000)}s old (> ${Math.round(input.maxAgeMs / 1000)}s)`,
		);
	}
	if (input.generation !== candidate.generation) {
		fail("session-generation", `candidate generation ${candidate.generation}, current ${input.generation}`);
	}
	if (input.modelKey !== candidate.modelKey) {
		fail("model", `candidate model ${candidate.modelKey}, current ${input.modelKey}`);
	}
	if (input.promptVersion !== candidate.promptVersion) {
		fail("prompt-version", `candidate prompt ${candidate.promptVersion}, current ${input.promptVersion}`);
	}
	if (
		candidate.authFingerprint === null ||
		input.authFingerprint === null ||
		candidate.authFingerprint !== input.authFingerprint
	) {
		fail(
			"auth",
			candidate.authFingerprint === null
				? "candidate has no auth fingerprint (unverifiable)"
				: input.authFingerprint === null
					? "current auth fingerprint is unreadable"
					: "auth/pin fingerprint changed",
		);
	}

	// Prefix equality covers every byte the summary call actually read: system
	// message, tool declarations, history. Append-only growth is allowed because the
	// candidate's bytes must remain a strict PREFIX of the current request.
	if (input.llmMessages.length < candidate.prefixMessages) {
		fail(
			"prefix",
			`current request has ${input.llmMessages.length} messages, candidate prefix had ${candidate.prefixMessages}`,
		);
	} else {
		const currentPrefix = input.llmMessages.slice(0, candidate.prefixMessages);
		if (digestJson(currentPrefix) !== candidate.prefixDigest) {
			fail("prefix", "the first " + candidate.prefixMessages + " request messages changed (context edit, mask or rewrite)");
		}
	}

	const indexById = new Map<string, { index: number; digest: string }>();
	input.entries.forEach((entry, index) => {
		indexById.set(entry.sourceEntry.id, { index, digest: entryDigest(entry) });
	});

	const kept = indexById.get(candidate.firstKeptEntryId);
	if (!kept) {
		fail("cut-point", `firstKeptEntryId ${candidate.firstKeptEntryId} is no longer present`);
	} else {
		// The first VISIBLE entry at or after the cut must itself be a legal cut point.
		// A cut may land on context-invisible metadata just before it, which is why this
		// walks forward instead of testing the entry at the cut index directly.
		let legal = false;
		for (let index = kept.index; index < input.entries.length; index++) {
			const entry = input.entries[index]!;
			if (entry.messages.length === 0) continue;
			legal = isCutPointEntry(entry);
			break;
		}
		if (!legal) fail("cut-point", `entry ${candidate.firstKeptEntryId} no longer starts at a legal cut`);
	}

	if (candidate.region.length === 0) {
		fail("uid-coverage", "candidate covers no entries");
	}
	for (const snapshot of candidate.region) {
		const current = indexById.get(snapshot.id);
		if (!current) {
			fail("uid-coverage", `entry ${snapshot.id} is no longer in the projected history`);
			continue;
		}
		if (current.digest !== snapshot.digest) {
			fail("uid-coverage", `entry ${snapshot.id} changed since the candidate was prepared`);
			continue;
		}
		if (kept && current.index >= kept.index) {
			fail("uid-coverage", `entry ${snapshot.id} is at or after the candidate cut`);
		}
	}

	return { valid: reasons.length === 0, reasons, details };
}
