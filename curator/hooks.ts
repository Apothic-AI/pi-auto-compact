/**
 * Hook surface plans (Phase 5, item 21).
 *
 * What the Pi extension API actually exposes (measured from pi 1.6.0 source
 * in node_modules/@earendil-works/pi-coding-agent/dist — see DECISIONS.md):
 *
 * - pre-compact: `session_before_compact` returns only
 *   `{ cancel?, compaction? }` (types.d.ts:1157) — there is NO field to inject
 *   preservation instructions into Pi's own prompt. Injection is therefore
 *   done the only legal way: through the `customInstructions` argument of the
 *   `compact()` call this extension already makes itself, and through the
 *   appended instruction on the cache-identical path. Archive-to-disk needs
 *   no API at all and is done directly.
 * - post-compact: `session_compact` is a notification (no result type), so
 *   counter reset is local state, and authoritative-state re-injection uses
 *   `pi.sendMessage` (types.d.ts:1303) — the only post-hoc delivery channel.
 * - summarise-time: `compact()` accepts a `signal` and Pi serialises the
 *   summarisation prompt itself, so a deadline is an AbortController on our
 *   side of the call and an output budget is a `maxTokens` clamp on the
 *   stream options we hand Pi's `streamFn`. Both are wired in the extension.
 * - plan-time: `session_before_tree` returns
 *   `{ customInstructions?, replaceInstructions?, label? }`
 *   (types.d.ts:1161), so a branch-summary plan can legally be augmented.
 *   Augmentation APPENDS; it never replaces the caller's instructions and
 *   never breaks the scheme.
 * - summariser-model tier: `summariserChoice` already resolves lane/aux;
 *   the tier lever (agency.ts) selects between lane, aux, and the rk68
 *   configured summariser without naming any model in code.
 *
 * Everything here is opt-in (`enabled` false by default) and best-effort at
 * the extension boundary: a hook fault must never break a compaction.
 */
import { extractAnchors } from "../exactness/anchors.ts";
import { flattenRegion } from "../exactness/region.ts";
import { extractSupersedeChains } from "../exactness/supersede.ts";
import { normaliseTier, type SummariserTier } from "./agency.ts";
import { standardInstructionAddendum } from "./summary-standard.ts";

export interface HooksConfig {
	/** Opt-in until Phase 6: unset means no Phase 5 hook fires. */
	enabled: boolean;
	/** Pre-compact archive directory (relative to the agent dir). null = no archive. */
	archiveDir: string | null;
	/** Summarise-time deadline in ms. 0 = no deadline imposed by the hook. */
	summariseDeadlineMs: number;
	/** Summarise-time output budget in tokens. 0 = no clamp. */
	summariseMaxOutputTokens: number;
	/** Plan-time: augment session_before_tree custom instructions. */
	planAugment: boolean;
	/** Post-compact: reset counters and re-inject authoritative state via sendMessage. */
	postCompact: boolean;
	/** Static summariser tier when the agency rubric is not consulted. */
	summariserTier: SummariserTier;
}

export const DEFAULT_HOOKS_CONFIG: HooksConfig = {
	enabled: false,
	archiveDir: null,
	summariseDeadlineMs: 0,
	summariseMaxOutputTokens: 0,
	planAugment: false,
	postCompact: false,
	summariserTier: "lane",
};

export function normaliseHooksConfig(raw: unknown, fallback: HooksConfig): HooksConfig {
	const source = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const num = (value: unknown, base: number, min: number, max: number): number =>
		typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : base;
	return {
		enabled: typeof source.enabled === "boolean" ? source.enabled : fallback.enabled,
		archiveDir:
			typeof source.archiveDir === "string" && source.archiveDir.trim().length > 0
				? source.archiveDir.trim()
				: fallback.archiveDir,
		summariseDeadlineMs: Math.round(num(source.summariseDeadlineMs, fallback.summariseDeadlineMs, 0, 600_000)),
		summariseMaxOutputTokens: Math.round(num(source.summariseMaxOutputTokens, fallback.summariseMaxOutputTokens, 0, 1_000_000)),
		planAugment: typeof source.planAugment === "boolean" ? source.planAugment : fallback.planAugment,
		postCompact: typeof source.postCompact === "boolean" ? source.postCompact : fallback.postCompact,
		summariserTier: normaliseTier(source.summariserTier, fallback.summariserTier),
	};
}

/** Summarise-time budget the hook resolves for one call. 0 fields mean "not imposed". */
export function resolveSummariseBudget(config: HooksConfig): { deadlineMs: number; maxOutputTokens: number } {
	if (!config.enabled) return { deadlineMs: 0, maxOutputTokens: 0 };
	return {
		deadlineMs: Math.max(0, Math.floor(config.summariseDeadlineMs) || 0),
		maxOutputTokens: Math.max(0, Math.floor(config.summariseMaxOutputTokens) || 0),
	};
}

export interface PreCompactPlan {
	/** Deterministic preservation instruction, safe to append to custom instructions. */
	instruction: string;
	/** Bounded verbatim archive of the region, for the archive file. */
	archiveText: string;
	archiveOmittedChars: number;
	anchorCount: number;
	activeSupersessions: { slot: string; active: string }[];
}

const ARCHIVE_MAX_CHARS = 200_000;

/**
 * Pre-compact plan: extraction is deterministic (same region, same text), so
 * the instruction is reproducible and the archive is byte-identical to what
 * the summariser was told to preserve.
 */
export function planPreCompact(
	regionMessages: readonly unknown[],
	options: { maxAnchors?: number } = {},
): PreCompactPlan {
	const maxAnchors = Math.max(1, Math.floor(options.maxAnchors ?? 20) || 20);
	const region = flattenRegion(regionMessages);
	const anchors = extractAnchors(region.text).slice(0, maxAnchors);
	const chains = extractSupersedeChains(region.text);
	const activeSupersessions = chains.map((chain) => ({
		slot: chain.slot,
		active: chain.hops[chain.hops.length - 1]!.value,
	}));
	const lines: string[] = [
		"## Preservation instruction (deterministic hook injection)",
		"Preserve these exact values VERBATIM in the checkpoint; do not paraphrase, reflow or truncate them. " +
			"For every supersession slot below, only the ACTIVE value may be presented as current; earlier values " +
			"must be marked SUPERSEDED or omitted.",
	];
	for (const anchor of anchors) lines.push(`- ${anchor.category}: ${anchor.value}`);
	for (const item of activeSupersessions) lines.push(`- ACTIVE ${item.slot}: ${item.active}`);
	if (anchors.length === 0 && activeSupersessions.length === 0) {
		lines.push("- [no exact values detected in the region]");
	}
	const archiveOmittedChars = Math.max(0, region.text.length - ARCHIVE_MAX_CHARS);
	const archiveText =
		archiveOmittedChars > 0
			? `${region.text.slice(0, ARCHIVE_MAX_CHARS)}\n[archive truncated: ${archiveOmittedChars} characters omitted]`
			: region.text;
	return { instruction: lines.join("\n"), archiveText, archiveOmittedChars, anchorCount: anchors.length, activeSupersessions };
}

/** Archive file name for one boundary instant; collision-free at second resolution. */
export function archiveFileName(atMs: number): string {
	return `archive-${new Date(atMs).toISOString().replace(/[:.]/g, "-")}.jsonl`;
}

/**
 * Compose the custom instructions for one summary call: the caller's own
 * first (never dropped, never reordered ahead of it), then the Phase 5
 * standard addendum when enabled, then the deterministic preservation
 * instruction when hooks are enabled. Returns undefined when nothing applies,
 * which is the pre-Phase-5 behaviour byte-for-byte.
 */
export function augmentCustomInstructions(input: {
	base?: string;
	standard: boolean;
	hooks: HooksConfig;
	regionMessages: readonly unknown[];
}): string | undefined {
	const parts: string[] = [];
	const base = input.base?.trim();
	if (base) parts.push(base);
	if (input.standard) parts.push(standardInstructionAddendum());
	if (input.hooks.enabled) parts.push(planPreCompact(input.regionMessages).instruction);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/**
 * Plan-time augmentation for session_before_tree. APPENDS preservation
 * clauses; the caller's instructions stay first and intact, and
 * `replaceInstructions` is never set by this hook — the scheme cannot break.
 */
export function augmentTreeInstructions(base: string | undefined, config: HooksConfig): string | undefined {
	if (!config.enabled || !config.planAugment) return base;
	const clauses = [
		"Preservation (hook): copy exact values verbatim; never paraphrase an id, path, port or error string.",
		"Superseded values must be marked SUPERSEDED, never presented as active.",
		"Uncertain material belongs in an UNVERIFIED section, never stated as fact.",
	].join(" ");
	const trimmed = base?.trim();
	return trimmed ? `${trimmed}\n\n${clauses}` : clauses;
}

/** Post-compact hook plan for session_compact. */
export function postCompactPlan(config: HooksConfig): { resetCounters: boolean; reinjectAuthoritative: boolean } {
	return {
		resetCounters: config.enabled,
		reinjectAuthoritative: config.enabled && config.postCompact,
	};
}
