/**
 * Compose a checkpoint from cache-identical summary calls.
 *
 * This is the replacement for Pi's `compact()` on the extension's own turn_end
 * path. The cut point and the file-operation bookkeeping are unchanged; only the
 * PRODUCER changes, from a serialised standalone transcript to the live prefix
 * with one appended instruction.
 *
 * Pi's `compact()` also makes a second call for a split turn (the part of the
 * current turn before the cut). That shape is preserved here, with the same
 * cache-identical request: one prefix, two instructions.
 */
import type { Model, Usage } from "@earendil-works/pi-ai/compat";
import type { FileOperations } from "@earendil-works/pi-coding-agent";
import {
	historyInstruction,
	SUMMARY_PROMPT_VERSION,
	turnPrefixInstruction,
	type CacheIdenticalPrefix,
} from "./request.ts";
import {
	combineRawUsage,
	combineSummaryUsage,
	summariseCacheIdentical,
	type LaneThinkingLevel,
	type SummariserDeps,
	type SummaryOutcome,
} from "./summarise.ts";
import { EMPTY_SUMMARY_USAGE, type SummaryUsage } from "./types.ts";

export interface CheckpointPreparation {
	firstKeptEntryId: string;
	messagesToSummarize: readonly unknown[];
	turnPrefixMessages: readonly unknown[];
	isSplitTurn: boolean;
	tokensBefore: number;
	fileOps: FileOperations;
	previousSummary?: string;
}

export interface CheckpointInput {
	prefix: CacheIdenticalPrefix;
	preparation: CheckpointPreparation;
	model: Model<any>;
	thinkingLevel?: LaneThinkingLevel;
	customInstructions?: string;
	/** Phase 5 content standard (item 20). Unset = Phase 3 prompt text byte-for-byte. */
	standard?: boolean;
	maxSummaryTokens: number;
	toolChoiceNone: boolean;
	signal?: AbortSignal;
	promptVersion?: string;
}

export interface CheckpointResult {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	usage?: Usage;
	usageTotals: SummaryUsage;
	details: { readFiles: string[]; modifiedFiles: string[] };
	calls: SummaryOutcome[];
}

/** Pi's `computeFileLists`, kept byte-identical; a test compares against the real function. */
export function computeFileLists(fileOps: FileOperations): {
	readFiles: string[];
	modifiedFiles: string[];
} {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	const readOnly = [...fileOps.read].filter((file) => !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles: readOnly, modifiedFiles };
}

/** Pi's `formatFileOperations`, kept byte-identical; a test compares against the real function. */
export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	if (sections.length === 0) return "";
	return `\n\n${sections.join("\n\n")}`;
}

/**
 * Produce the checkpoint. Throws when a call cannot be trusted; the caller
 * decides whether to degrade (warn and continue) or fall back.
 */
export async function buildCheckpoint(
	deps: SummariserDeps,
	input: CheckpointInput,
): Promise<CheckpointResult> {
	const { preparation } = input;
	const calls: SummaryOutcome[] = [];
	let historyText = preparation.previousSummary ?? "No prior history.";
	let rawUsage: Usage | undefined;
	let usageTotals: SummaryUsage = { ...EMPTY_SUMMARY_USAGE };

	if (preparation.messagesToSummarize.length > 0) {
		const outcome = await summariseCacheIdentical(deps, {
			prefix: input.prefix,
			instruction: historyInstruction({
				update: Boolean(preparation.previousSummary),
				customInstructions: input.customInstructions,
				standard: input.standard,
			}),
			model: input.model,
			thinkingLevel: input.thinkingLevel,
			signal: input.signal,
			maxSummaryTokens: input.maxSummaryTokens,
			toolChoiceNone: input.toolChoiceNone,
			promptVersion: input.promptVersion,
		});
		calls.push(outcome);
		historyText = outcome.text;
		rawUsage = outcome.rawUsage;
		usageTotals = outcome.usage;
	}

	let summary = historyText;
	if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
		const outcome = await summariseCacheIdentical(deps, {
			prefix: input.prefix,
			instruction: turnPrefixInstruction(input.customInstructions, input.standard),
			model: input.model,
			thinkingLevel: input.thinkingLevel,
			signal: input.signal,
			maxSummaryTokens: input.maxSummaryTokens,
			toolChoiceNone: input.toolChoiceNone,
			promptVersion: input.promptVersion,
		});
		calls.push(outcome);
		summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${outcome.text}`;
		rawUsage = combineRawUsage(rawUsage, outcome.rawUsage);
		usageTotals = combineSummaryUsage(usageTotals, outcome.usage);
	}

	if (calls.length === 0) {
		throw new Error("nothing to summarise: both the history and turn-prefix regions are empty");
	}

	const { readFiles, modifiedFiles } = computeFileLists(preparation.fileOps);
	summary += formatFileOperations(readFiles, modifiedFiles);

	return {
		summary,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		usage: rawUsage,
		usageTotals,
		details: { readFiles, modifiedFiles },
		calls,
	};
}

/** The prompt version a checkpoint produced right now carries. */
export const CURRENT_PROMPT_VERSION = SUMMARY_PROMPT_VERSION;
