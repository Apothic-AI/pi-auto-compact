/**
 * Shared fixtures for the Phase 3 curator tests.
 *
 * Deliberately explicit: every field a validity check reads is visible here, so a
 * forced-invalid arm changes exactly one thing and the reason it produces is
 * attributable to that field.
 */
import type { Message } from "@earendil-works/pi-ai/compat";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import type { CheckpointPreparation } from "../curator/checkpoint.ts";
import { snapshotPrefix, type CacheIdenticalPrefix } from "../curator/request.ts";
import { entryDigest } from "../curator/validity.ts";
import {
	EMPTY_SUMMARY_USAGE,
	type PreparedCandidate,
	type SummaryUsage,
} from "../curator/types.ts";

export function makeEntry(
	id: string,
	role: "user" | "assistant" | "toolResult",
	text: string,
): ProjectedSessionEntry {
	const message =
		role === "toolResult"
			? { role: "toolResult", toolCallId: `call-${id}`, toolName: "read", content: [{ type: "text", text }], timestamp: 1 }
			: { role, content: [{ type: "text", text }], timestamp: 1 };
	return {
		sourceEntry: { type: "message", id, message },
		messages: [message],
	} as unknown as ProjectedSessionEntry;
}

export function makeEntries(): ProjectedSessionEntry[] {
	return [
		makeEntry("e1", "user", "Do the work for swarm-test.1"),
		makeEntry("e2", "assistant", "Reading /home/bitnom/Code/x.ts"),
		makeEntry("e3", "user", "Now fix the failing test"),
		makeEntry("e4", "assistant", "Editing the file"),
		makeEntry("e5", "user", "and commit"),
	];
}

export function messagesOf(entries: readonly ProjectedSessionEntry[]): Message[] {
	return entries.flatMap((entry) => entry.messages as Message[]);
}

export function makePrefix(entries: readonly ProjectedSessionEntry[]): CacheIdenticalPrefix {
	return snapshotPrefix(messagesOf(entries));
}

export function makePreparation(
	entries: readonly ProjectedSessionEntry[],
	firstKeptEntryId = "e3",
): CheckpointPreparation {
	const keptIndex = entries.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	const region = keptIndex >= 0 ? entries.slice(0, keptIndex) : entries;
	return {
		firstKeptEntryId,
		messagesToSummarize: region.flatMap((entry) => entry.messages),
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 1234,
		fileOps: { read: new Set(["/home/bitnom/Code/x.ts"]), written: new Set(), edited: new Set() },
	};
}

export function makeCandidate(
	entries: readonly ProjectedSessionEntry[],
	overrides: Partial<PreparedCandidate> = {},
): PreparedCandidate {
	const preparation = makePreparation(entries, overrides.firstKeptEntryId ?? "e3");
	const keptIndex = entries.findIndex((entry) => entry.sourceEntry.id === preparation.firstKeptEntryId);
	const region = entries.slice(0, Math.max(0, keptIndex));
	const prefix = makePrefix(entries);
	return {
		id: 1,
		preparedAtMs: 1_000,
		generation: 1,
		modelKey: "p/m@high|p/m@high",
		promptVersion: "pi-auto-compact/cache-identical/v1",
		authFingerprint: "auth-1",
		prefixDigest: prefix.digest,
		prefixMessages: prefix.messageCount,
		estimatedRequestTokens: 100,
		region: region.map((entry) => ({ id: entry.sourceEntry.id, digest: entryDigest(entry) })),
		regionMessages: region.flatMap((entry) => entry.messages),
		firstKeptEntryId: preparation.firstKeptEntryId,
		firstKeptDigest: keptIndex >= 0 ? entryDigest(entries[keptIndex]!) : "missing",
		tokensBefore: preparation.tokensBefore,
		summary: "a prepared checkpoint",
		usage: { ...EMPTY_SUMMARY_USAGE },
		fileOps: { readFiles: [], modifiedFiles: [] },
		calls: 1,
		durationMs: 5,
		...overrides,
	};
}

export function usage(costUsd: number, input = 100, output = 10, cacheRead = 900): SummaryUsage {
	return {
		...EMPTY_SUMMARY_USAGE,
		input,
		output,
		cacheRead,
		totalTokens: input + output + cacheRead,
		costUsd,
		costSource: costUsd > 0 ? "billed" : "none",
	};
}

export function produced(summaryUsage: SummaryUsage, summary = "prepared summary") {
	return async () => ({
		summary,
		usage: summaryUsage,
		fileOps: { readFiles: [], modifiedFiles: [] },
		calls: 1,
		durationMs: 1,
	});
}
