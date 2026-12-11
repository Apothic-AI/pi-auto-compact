/**
 * Shadow mode (Phase 6, swarm-c6v4.8, item 23).
 *
 * When explicitly enabled in pi-auto-compact.json (`shadow.enabled: true`),
 * a compaction or mask batch that WOULD otherwise apply is instead logged
 * as a proposal and NOTHING is applied: no compaction entry is appended, no
 * session entry is edited, no spill file is written, and the transcript is
 * byte-identical afterwards. The extension intercepts at the would-apply
 * point of each boundary, records the proposal here, and declines.
 *
 * Unset or disabled, this module is never called and behaviour is exactly
 * the Phase 5 build (d4e20b6). This is the canary instrument: it exists so
 * a limited set of lanes can produce the evidence fleet-wide default-on
 * would need, without any lane's transcript actually changing.
 *
 * SCORES: exact-value recall (with the corrupted near-miss count) and
 * constraint survival are computed with the SAME deterministic scorers the
 * Phase 0 harness uses (shadow/anchors.ts, shadow/constraints.ts), over
 * the same anchor population the acceptance gate uses (exactness anchors
 * with superseded values excluded). A null score means the population was
 * empty: NOT MEASURED, never a fabricated zero.
 *
 * BOUNDED LOG: proposals append to one JSONL file. When the file reaches
 * `maxLogBytes` it rotates once to `<file>.1` (overwritten), so the
 * destination stays bounded at roughly 2x the cap. Summaries longer than
 * MAX_SUMMARY_CHARS are truncated in the record (the full sha256 is kept,
 * so the truncation is detectable, never silent).
 *
 * PRIVACY: no credentials are ever recorded here. Usage token counts are
 * numbers; auth material is never passed in.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { extractAnchorIndex } from "../exactness/anchors.ts";
import { flattenRegion, userTexts } from "../exactness/region.ts";
import { extractSupersedeChains } from "../exactness/supersede.ts";
import { scoreExactValue } from "../shadow/anchors.ts";
import { extractConstraints, scoreConstraints } from "../shadow/constraints.ts";

export interface ShadowConfig {
	/** Master switch. False (the default) means Phase 5 behaviour exactly. */
	enabled: boolean;
	/** Directory for pi-auto-compact-shadow.jsonl; null = the agent dir. Relative = under the agent dir. */
	logDir: string | null;
	/** Rotation cap in bytes for the shadow log (one .1 backup is kept). */
	maxLogBytes: number;
}

export const DEFAULT_SHADOW_CONFIG: ShadowConfig = {
	enabled: false,
	logDir: null,
	maxLogBytes: 1_000_000,
};

export const SHADOW_LOG_FILENAME = "pi-auto-compact-shadow.jsonl";
/** Summaries longer than this are truncated in the log record (sha256 kept). */
export const MAX_SUMMARY_CHARS = 100_000;

export function normaliseShadowConfig(raw: unknown, fallback: ShadowConfig): ShadowConfig {
	const source = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const enabled = typeof source.enabled === "boolean" ? source.enabled : fallback.enabled;
	const logDir =
		typeof source.logDir === "string" && source.logDir.trim().length > 0 ? source.logDir.trim() : fallback.logDir;
	const numeric =
		typeof source.maxLogBytes === "number" && Number.isFinite(source.maxLogBytes)
			? source.maxLogBytes
			: fallback.maxLogBytes;
	return {
		enabled,
		logDir,
		maxLogBytes: Math.round(Math.min(10_000_000, Math.max(1024, numeric))),
	};
}

/** Resolve the shadow log file, mirroring resolveSpillDir's agent-dir-relative rule. */
export function resolveShadowLogFile(agentDir: string, config: ShadowConfig): string {
	if (!config.logDir) return join(agentDir, SHADOW_LOG_FILENAME);
	return isAbsolute(config.logDir)
		? join(config.logDir, SHADOW_LOG_FILENAME)
		: join(agentDir, config.logDir, SHADOW_LOG_FILENAME);
}

export interface ShadowScores {
	anchorPopulation: number;
	anchorsPresent: number;
	/** null when the anchor population is 0 (NOT MEASURED, never 0). */
	exactRecall: number | null;
	/** Same-category near-miss standing in for a missed value. 0 is a real zero here. */
	corrupted: number;
	constraintPopulation: number;
	constraintsSurvived: number;
	/** null when the constraint population is 0 (NOT MEASURED, never 0). */
	constraintSurvival: number | null;
	weakenedCount: number;
}

/**
 * Score a would-apply checkpoint with the Phase 0 scorers. Anchors are
 * scored on the FULL checkpoint text (what would be applied, appendix
 * included - the gate's population); constraints are scored on the MODEL
 * summary, exactly as the gate scores them, so appendix vocabulary cannot
 * inflate survival.
 */
export function buildShadowScores(input: {
	summaryText: string;
	modelSummaryText?: string;
	regionMessages: readonly unknown[];
}): ShadowScores {
	const modelText = input.modelSummaryText ?? input.summaryText;
	const region = flattenRegion(input.regionMessages);
	const chains = extractSupersedeChains(region.text);
	const supersededValues = new Set(chains.flatMap((chain) => chain.hops.slice(0, -1).map((hop) => hop.value)));
	const index = extractAnchorIndex(region.text, { excludeValues: supersededValues });
	const exact = scoreExactValue(index.anchors as never, input.summaryText, input.summaryText);
	const anchorsPresent = exact.recall_summary === null ? 0 : Math.round(exact.recall_summary * exact.population);
	const constraints = extractConstraints(
		userTexts(input.regionMessages).map((text) => text.text),
		index.anchors as never,
	);
	const scored = scoreConstraints(constraints, modelText);
	return {
		anchorPopulation: exact.population,
		anchorsPresent,
		exactRecall: exact.recall_summary,
		corrupted: exact.corrupted_total,
		constraintPopulation: scored.population,
		constraintsSurvived: scored.details.filter((detail) => detail.survived).length,
		constraintSurvival: scored.survival_rate,
		weakenedCount: scored.details.filter((detail) => detail.weakened).length,
	};
}

export interface ShadowGateRecord {
	enabled: boolean;
	/** null when the gate is disabled or produced no verdict (reported, not a pass). */
	accepted: boolean | null;
	reason: string | null;
	failures: string[];
}

export interface ShadowFailureRecord {
	enabled: boolean;
	/** null when no shrink verdict was computed. */
	ok: boolean | null;
	reason: string | null;
	breakEvenTurns?: number | null;
}

export interface ShadowMaskEditInput {
	targetId: string;
	toolName: string;
	kind: string;
	reclaimedTokens: number;
	originalTokens: number;
	stubTokens: number;
	sha256: string;
	spillPath: string | null;
}

export interface ShadowProposalInput {
	boundary: string;
	kind: "compaction" | "mask-only" | "ingest-cap" | "preflight";
	at?: number;
	firstKeptEntryId?: string | null;
	isSplitTurn?: boolean | null;
	turnIndex?: number | null;
	tokensBefore?: number | null;
	triggerTokens?: number | null;
	contextWindow?: number | null;
	modelKey?: string | null;
	attemptKey?: string | null;
	transcriptPath?: string | null;
	/** The full checkpoint text that would have been applied. */
	summary?: string | null;
	/** The model summary before deterministic appendices. Defaults to summary. */
	modelSummaryText?: string | null;
	regionMessages?: readonly unknown[];
	estimatedTokensAfter?: number | null;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number } | null;
	maskEdits?: ShadowMaskEditInput[];
	gate?: ShadowGateRecord | null;
	failure?: ShadowFailureRecord | null;
	agency?: { enabled: boolean; tier: string | null } | null;
	extra?: Record<string, unknown>;
}

export interface ShadowProposal {
	version: 1;
	at: number;
	boundary: string;
	kind: ShadowProposalInput["kind"];
	/** Always false: shadow mode applies nothing, by construction. */
	applied: false;
	firstKeptEntryId: string | null;
	isSplitTurn: boolean | null;
	turnIndex: number | null;
	tokensBefore: number | null;
	triggerTokens: number | null;
	contextWindow: number | null;
	modelKey: string | null;
	attemptKey: string | null;
	transcriptPath: string | null;
	summary: string | null;
	summaryChars: number;
	summarySha256: string | null;
	summaryTruncatedChars: number;
	modelSummarySha256: string | null;
	estimatedTokensAfter: number | null;
	estimatedReclaimed: number | null;
	usage: ShadowProposalInput["usage"];
	scores: ShadowScores | null;
	gate: ShadowGateRecord | null;
	failure: ShadowFailureRecord | null;
	agency: ShadowProposalInput["agency"];
	maskEdits: ShadowMaskEditInput[];
	/** Spill files are never written in shadow mode. */
	maskSpillWritten: false;
	extra: Record<string, unknown> | null;
}

export function buildShadowProposal(input: ShadowProposalInput): ShadowProposal {
	const summary = input.summary ?? null;
	const modelText = input.modelSummaryText ?? summary;
	const scores =
		summary !== null && input.regionMessages && input.regionMessages.length > 0
			? buildShadowScores({
					summaryText: summary,
					modelSummaryText: modelText ?? undefined,
					regionMessages: input.regionMessages,
				})
			: null;
	const truncated = summary !== null && summary.length > MAX_SUMMARY_CHARS;
	return {
		version: 1,
		at: input.at ?? Date.now(),
		boundary: input.boundary,
		kind: input.kind,
		applied: false,
		firstKeptEntryId: input.firstKeptEntryId ?? null,
		isSplitTurn: input.isSplitTurn ?? null,
		turnIndex: input.turnIndex ?? null,
		tokensBefore: input.tokensBefore ?? null,
		triggerTokens: input.triggerTokens ?? null,
		contextWindow: input.contextWindow ?? null,
		modelKey: input.modelKey ?? null,
		attemptKey: input.attemptKey ?? null,
		transcriptPath: input.transcriptPath ?? null,
		summary: summary === null ? null : truncated ? summary.slice(0, MAX_SUMMARY_CHARS) : summary,
		summaryChars: summary?.length ?? 0,
		summarySha256: summary === null ? null : createHash("sha256").update(summary, "utf8").digest("hex"),
		summaryTruncatedChars: summary === null ? 0 : Math.max(0, summary.length - MAX_SUMMARY_CHARS),
		modelSummarySha256:
			modelText === null || modelText === undefined
				? null
				: createHash("sha256").update(modelText, "utf8").digest("hex"),
		estimatedTokensAfter: input.estimatedTokensAfter ?? null,
		estimatedReclaimed:
			input.tokensBefore != null && input.estimatedTokensAfter != null
				? input.tokensBefore - input.estimatedTokensAfter
				: null,
		usage: input.usage ?? null,
		scores,
		gate: input.gate ?? null,
		failure: input.failure ?? null,
		agency: input.agency ?? null,
		maskEdits: input.maskEdits ?? [],
		maskSpillWritten: false,
		extra: input.extra ?? null,
	};
}

/**
 * Append one proposal as a JSON line, rotating once at the cap. Rotation
 * overwrites the single .1 backup, so the destination is bounded at
 * roughly 2x maxLogBytes no matter how long shadow mode runs.
 */
export function appendShadowLog(
	filePath: string,
	proposal: ShadowProposal,
	maxLogBytes: number,
): { written: true; rotated: boolean; filePath: string } {
	mkdirSync(dirname(filePath), { recursive: true });
	let rotated = false;
	try {
		const stats = statSync(filePath);
		if (stats.size >= maxLogBytes) {
			rmSync(`${filePath}.1`, { force: true });
			renameSync(filePath, `${filePath}.1`);
			rotated = true;
		}
	} catch {
		// No file yet: nothing to rotate.
	}
	appendFileSync(filePath, `${JSON.stringify(proposal)}\n`, "utf8");
	return { written: true, rotated, filePath };
}

/** Read shadow proposals back. A missing file is an empty population, not an error; torn lines are skipped. */
export function readShadowProposals(filePath: string): ShadowProposal[] {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return [];
	}
	const out: ShadowProposal[] = [];
	for (const line of raw.split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			const parsed = JSON.parse(line) as ShadowProposal;
			if (parsed && parsed.version === 1 && typeof parsed.boundary === "string") out.push(parsed);
		} catch {
			// A partially written line is not a proposal; skip it.
		}
	}
	return out;
}
