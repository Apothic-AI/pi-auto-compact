/**
 * The cache-identical summarisation request shape (Phase 3, item 13).
 *
 * WHAT MAKES IT CACHE-IDENTICAL
 *   The request is the live request's message list, UNCHANGED, plus exactly one
 *   appended user message carrying the summarisation instruction. Same system
 *   message (which carries the prompt and the tool declarations), same history,
 *   same tool schema. Nothing is serialised into a fresh transcript and
 *   `cacheRetention` is never forced to `none`.
 *
 * WHY THE TOOLS ARE NOT REBUILT HERE
 *   Pi's canonical request context is `{ messages: <projection messages>, tools:
 *   <executable tools> }`, and `normalizeContext` folds `tools` into a leading
 *   system message. The projection messages already declare the provider-visible
 *   loadout (AgentSession: "Messages declare the provider-visible loadout;
 *   context.tools keeps executable implementations"). Reusing the messages verbatim
 *   therefore keeps the tool declarations byte-identical, which is what the prefix
 *   cache hashes.
 *
 * MEASURED, NOT ASSUMED: the Phase 3 measurement child sent this shape to
 * DeepSeek V4.1 Flash and reported 97.69% cache hit on the appended-summarise
 * arm against 98.12% for a repeat continuation. The test beside this module pins
 * the structural property; the measurement file records the provider numbers.
 */
import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai/compat";
import { standardInstructionAddendum, standardSectionsBlock } from "./summary-standard.ts";

/**
 * Bump when the instruction text changes. A prepared candidate carries this
 * version, and a mismatch invalidates it: a summary produced under different
 * instructions must never be spliced as if it were produced under these.
 */
export const SUMMARY_PROMPT_VERSION = "pi-auto-compact/cache-identical/v1";

const CHECKPOINT_SECTIONS = [
	"## Original Request",
	"- [what the user asked for, and any constraints they stated]",
	"",
	"## Current Work",
	"- [what was being done immediately before this checkpoint]",
	"",
	"## Decisions and Constraints",
	"- [decisions made, with the reason; constraints that still bind]",
	"",
	"## Exact Values",
	"- [ids, paths, ports, numbers, SHAs, error strings — copy them exactly]",
	"",
	"## Files and Outputs",
	"- [files read or modified, artefacts produced]",
	"",
	"## Open Work and Next Step",
	"- [what remains, blockers, and the next concrete action]",
].join("\n");

const PREFIX_NOTE =
	"The most recent messages above will be retained verbatim after this checkpoint. " +
	"Concentrate the checkpoint on the earlier material, using the recent messages only to know what is current.";

/**
 * The instruction appended after the live history for a history summary.
 *
 * `update` is true when the conversation already begins with an earlier checkpoint.
 * The prior summary is visible in the live history as a compaction-summary message,
 * so it is not repeated here — repeating it would add tokens after the prefix for
 * no information the model does not already have.
 */
export function historyInstruction(input: {
	update: boolean;
	customInstructions?: string;
	standard?: boolean;
}): string {
	const body = input.update
		? "The conversation begins with an earlier checkpoint. UPDATE it: keep what is still true, add new progress, decisions, exact values and constraints, and mark anything this conversation shows to be superseded."
		: "Write the checkpoint from scratch.";
	const custom = input.customInstructions?.trim();
	return [
		"The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.",
		"Do NOT continue the conversation. Do NOT call any tools. Do NOT ask the user anything. Reply with the checkpoint text only.",
		"",
		body,
		"",
		PREFIX_NOTE,
		"",
		"Use these sections exactly:",
		input.standard ? standardSectionsBlock() : CHECKPOINT_SECTIONS,
		"",
		"Only state what is present in the conversation above. Do not infer or invent later work. Prefer exact copied values over paraphrases; an omission is safer than a plausible-looking wrong value.",
		...(input.standard ? ["", standardInstructionAddendum()] : []),
		...(custom ? ["", `Additional focus: ${custom}`] : []),
	].join("\n");
}

/** The instruction for the split-turn prefix summary Pi would otherwise make second. */
export function turnPrefixInstruction(customInstructions?: string, standard = false): string {
	const custom = customInstructions?.trim();
	return [
		"The messages above are an ongoing conversation. A checkpoint will be placed after the EARLIER part of the current turn; the later messages are kept verbatim and do not need to be reconstructed.",
		"Create a concise checkpoint of the user's request and the progress shown above. Do NOT continue the conversation. Do NOT call any tools. Reply with the checkpoint text only.",
		"",
		"Use these sections exactly:",
		...(standard
			? [standardSectionsBlock()]
			: [
					"## Original Request",
					"[What did the user ask for?]",
					"",
					"## Progress So Far",
					"- [Key decisions and work completed in these messages]",
					"",
					"## Context Needed to Continue",
					"- [Information from these messages needed to understand the later work]",
					"",
				]),
		"Only summarize information explicitly present above. Do not infer or recreate later messages.",
		...(standard ? ["", standardInstructionAddendum()] : []),
		...(custom ? ["", `Additional focus: ${custom}`] : []),
	].join("\n");
}

/**
 * An immutable snapshot of the live request prefix.
 *
 * The array is COPIED. The live transcript keeps appending while a background
 * summary is in flight; the candidate must be judged against the bytes it was
 * actually produced from, not against a live reference that moved underneath it.
 */
export interface CacheIdenticalPrefix {
	readonly messages: readonly Message[];
	readonly digest: string;
	readonly messageCount: number;
}

/** Stable digest over messages. Used for the prefix and for per-entry checks. */
export function digestJson(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function snapshotPrefix(messages: readonly Message[]): CacheIdenticalPrefix {
	const copy = [...messages];
	return { messages: copy, digest: digestJson(copy), messageCount: copy.length };
}

/** The provider request: the unchanged prefix plus exactly one appended instruction. */
export function buildSummaryMessages(
	prefix: CacheIdenticalPrefix,
	instruction: string,
	now: number = Date.now(),
): Message[] {
	return [
		...prefix.messages,
		{
			role: "user",
			content: [{ type: "text", text: instruction }],
			timestamp: now,
		},
	];
}

/**
 * Conservative estimate of the request size. JSON adds quotes/escapes, so this
 * OVER-estimates content tokens; that is the safe direction for a window gate.
 */
export function estimateRequestTokens(messages: readonly Message[]): number {
	let chars = 0;
	for (const message of messages) chars += JSON.stringify(message).length;
	return Math.ceil(chars / 4);
}

export interface WindowCap {
	/** Effective live trigger after the window cap, or the configured value. */
	threshold: number;
	capped: boolean;
	auxUsable: boolean;
	reason: string | null;
}

/**
 * Lower the live trigger when the configured summariser's window is smaller than
 * the lane's window (AUX FEASIBILITY). The summary request is the full live
 * prefix, so an aux window must hold the lane's whole context at the trigger —
 * otherwise no correct call exists.
 *
 * `auxUsable: false` means even the minimum legal trigger would not fit; the
 * caller falls back to the lane model for that call and records it. No middle
 * record is ever sampled or dropped to make a window fit.
 */
export function capThresholdForWindow(input: {
	configured: number;
	laneWindow: number;
	summariserWindow: number;
	headroomTokens: number;
	minThreshold: number;
}): WindowCap {
	const { configured, laneWindow, summariserWindow, headroomTokens, minThreshold } = input;
	if (!Number.isFinite(summariserWindow) || summariserWindow <= 0) {
		return { threshold: configured, capped: false, auxUsable: false, reason: "summariser window unavailable" };
	}
	if (!Number.isFinite(laneWindow) || laneWindow <= 0) {
		return { threshold: configured, capped: false, auxUsable: false, reason: "lane window unavailable" };
	}
	if (summariserWindow >= laneWindow) {
		return { threshold: configured, capped: false, auxUsable: true, reason: null };
	}
	const usable = summariserWindow - Math.max(0, headroomTokens);
	if (usable <= 0) {
		return {
			threshold: configured,
			capped: false,
			auxUsable: false,
			reason: `summariser window ${summariserWindow} is not larger than the ${headroomTokens}-token headroom`,
		};
	}
	const capPercent = Math.floor((usable / laneWindow) * 100);
	if (capPercent < minThreshold) {
		return {
			threshold: configured,
			capped: false,
			auxUsable: false,
			reason: `summariser window fits only ${capPercent}% of the lane window (< ${minThreshold}%)`,
		};
	}
	const threshold = Math.min(configured, capPercent);
	return {
		threshold,
		capped: threshold < configured,
		auxUsable: true,
		reason: threshold < configured ? `summariser window caps the live trigger at ${capPercent}%` : null,
	};
}
