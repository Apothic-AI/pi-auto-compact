import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import type { Message } from "@earendil-works/pi-ai/compat";
import {
	compact,
	convertToLlm,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	getAgentDir,
	type CompactionEntry,
	type ExtensionAPI,
	type ExtensionContext,
	type FileOperations,
	type ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	buildAppendix,
	DEFAULT_EXACTNESS_CONFIG,
	normaliseExactnessConfig,
	type ExactnessConfig,
} from "../exactness/render.ts";
import {
	allowMaskOnly,
	capAtIngestion,
	DEFAULT_MASKING_CONFIG,
	detectPerTurnFiring,
	evaluateMaskGate,
	type MaskApplication,
	type MaskingConfig,
	type MaskGateResult,
	maskDrafts,
	maskDraftsAfter,
	type MaskPlan,
	planMasking,
	resolveSpillDir,
	type MaskApplication as MaskLedgerEntry,
	writeCapSpill,
	STUB_MARKER,
	validatePairing,
	writeSpillFiles,
} from "./masking.ts";
import {
	buildCheckpoint,
	buildSummaryMessages,
	capThresholdForWindow,
	chooseSummariserModel,
	DEFAULT_PREPARE_AHEAD_CONFIG,
	DEFAULT_SUMMARISER_CONFIG,
	estimateRequestTokens,
	historyInstruction,
	modelKeyOf,
	PrepareAhead,
	buildReinjection,
	classifyCompactionTiming,
	classifyFailure,
	DEFAULT_FAILURE_CONFIG,
	DEFAULT_REINJECT_CONFIG,
	DEFAULT_TRIGGER_CONFIG,
	deterministicFallbackSummary,
	evaluateShrink,
	evaluateTrigger,
	extractInvokedSkills,
	extractMessageLines,
	extractRuledOutLines,
	extractToolActions,
	ThrashBreaker,
	snapshotPrefix,
	SUMMARY_PROMPT_VERSION,
	AgencyMeter,
	DEFAULT_AGENCY_CONFIG,
	DEFAULT_EDIT_LEDGER_CONFIG,
	DEFAULT_GATE_CONFIG,
	DEFAULT_HOOKS_CONFIG,
	DEFAULT_SUMMARY_STANDARD_CONFIG,
	STANDARD_PROMPT_VERSION,
	STANDARD_SECTIONS,
	augmentCustomInstructions,
	augmentTreeInstructions,
	archiveFileName,
	createEditLedgerEntry,
	evaluateAgency,
	evaluateGate,
	normaliseHooksConfig,
	normaliseTier,
	planPreCompact,
	postCompactPlan,
	resolveSummariseBudget,
	serializeEditLedgerEntry,
	type AgencyConfig,
	type CreateEditInput,
	type EditLedgerConfig,
	type EditLedgerEntry,
	type GateConfig,
	type GateVerdict,
	type HooksConfig,
	type SummariserTier,
	type SummaryStandardConfig,
	type CheckpointPreparation,
	type LaneThinkingLevel,
	type ModelChoice,
	type PrepareAheadConfig,
	type PreparedCandidate,
	type PrepareAheadLogRecord,
	type SummariserConfig,
	type SummariserDeps,
	type SummaryUsage,
	type WindowCap,
	type BreakerEvent,
	type ContextConsumer,
	type FailureClass,
	type FailureConfig,
	type ReinjectConfig,
	type ReinjectSnapshot,
	type TriggerConfig,
	type CacheIdenticalPrefix,
	appendShadowLog,
	buildShadowProposal,
	DEFAULT_SHADOW_CONFIG,
	normaliseShadowConfig,
	readShadowProposals,
	resolveShadowLogFile,
	type ShadowConfig,
	type ShadowFailureRecord,
	type ShadowGateRecord,
	type ShadowMaskEditInput,
	type ShadowProposalInput,
} from "../curator/index.ts";

const DEFAULT_THRESHOLD = 78;
/**
 * Legal threshold window: [MIN_THRESHOLD, MAX_THRESHOLD). The lower bound keeps
 * preflight meaningful: Pi's compaction keeps ~`keepRecentTokens` (20000 by
 * default) and summarizes only what exceeds it, so very low thresholds just
 * loop "Nothing to compact" soft failures and burn a summarization round trip
 * per prompt. The upper bound excludes 99: compaction itself needs headroom,
 * so a 99% trigger is already too late to be useful.
 */
const MIN_THRESHOLD = 30;
const MAX_THRESHOLD = 99;
const STATUS_KEY = "pi-auto-compact";
const CONFIG_FILE = join(getAgentDir(), "pi-auto-compact.json");
/** Append-only record of every mask batch, so a per-turn wiring bug is visible after the fact. */
const MASK_LEDGER_FILE = join(getAgentDir(), "pi-auto-compact-mask-ledger.jsonl");
/** Append-only record of prepare-ahead candidates: prepared, spliced, discarded (with cost). */
const PREPARE_LEDGER_FILE = join(getAgentDir(), "pi-auto-compact-prepare-ledger.jsonl");
/** Append-only evidence for the Phase 4 failure breaker and re-injection (swarm-c6v4.6). */
const CURATOR_LEDGER_FILE = join(getAgentDir(), "pi-auto-compact-curator-ledger.jsonl");
/** Append-only Phase 5 edit attribution (swarm-c6v4.7): what changed, why, and from which messages. */
const EDIT_LEDGER_FILE = join(getAgentDir(), "pi-auto-compact-edit-ledger.jsonl");
/** Pi's own settings file. Alignment writes one compaction budget per model into it. */
const SETTINGS_FILE = join(getAgentDir(), "settings.json");
/** Compaction errors meaning "the context is already as small as it can get" — safe to send the prompt anyway. */
const SOFT_COMPACT_ERRORS = ["Nothing to compact", "Already compacted"];

interface PluginConfig {
	/** Generic global fallback; remains 78% for backward compatibility. */
	threshold: number;
	/** Exact model keys and configured wildcard/prefix rules, matched before the global fallback. */
	modelThresholds: Record<string, number>;
	/** Also aim Pi's own mid-tool-loop threshold at the effective percentage. */
	alignPiThreshold: boolean;
	/** reserveTokens this extension wrote, keyed by provider/model, so align off can undo them. */
	alignedReserveTokens: Record<string, number>;
	/** Deterministic exactness layer appended to every checkpoint this extension writes. */
	exactness: ExactnessConfig;
	/** Model + reasoning effort used to write summaries (swarm-rk68). Absent/null = session model at current thinking. */
	summarizer: SummarizerConfig;
	/** Batched tool-result masking before summarising (see extensions/masking.ts). */
	masking: MaskingConfig;
	/** Cache-identical summarisation identity and request shape (Phase 3). */
	summariser: SummariserConfig;
	/** Background-prepared summary candidates (Phase 3). */
	prepareAhead: PrepareAheadConfig;
	/** Live re-injection at compaction time (Phase 4, item 16). Disabled by default. */
	reinject: ReinjectConfig;
	/** Trigger arithmetic: min(percentage, absolute cap) + overhead floor (Phase 4, item 17). Disabled by default. */
	trigger: TriggerConfig;
	/** Failure discipline: shrink verdicts, graded ladder, thrash breaker (Phase 4, item 18). Disabled by default. */
	failure: FailureConfig;
	/** Acceptance gate: deterministic verification before a checkpoint applies (Phase 5, item 19). Disabled by default. */
	gate: GateConfig;
	/** Edit attribution ledger: every applied edit recorded and reversible (Phase 5, item 19). Disabled by default. */
	editLedger: EditLedgerConfig;
	/** Tiered agency: meter + lever + fire/suppress rubric (Phase 5, item 22). Disabled by default. */
	agency: AgencyConfig;
	/** Hook surface: pre/post/summarise/plan hooks within the Pi API (Phase 5, item 21). Disabled by default. */
	hooks: HooksConfig;
	/** Summary content standard + epistemic stance (Phase 5, item 20). Disabled by default. */
	standard: SummaryStandardConfig;
	/** Shadow mode: log would-apply proposals, apply nothing (Phase 6, swarm-c6v4.8). Disabled by default. */
	shadow: ShadowConfig;
}

/**
 * Which model writes compaction summaries, and at what reasoning effort.
 *
 * Opt-in only: the default is empty, meaning "exactly what Pi did before this
 * setting existed" — the session model at the session's current thinking
 * level. A lane on a small-output model (e.g. an 8192-token cap) fails every
 * compaction with "generation hit the token cap" because Pi caps the summary
 * at the session model's `maxTokens`; pointing the summariser at a model with
 * a larger output limit is the fix, and it must never be imposed fleet-wide
 * by a default in code.
 *
 * `model` is a `provider/model` key (a bare model id is also accepted and is
 * resolved against the session model's provider first, then by unique id).
 * `thinking` is a Pi thinking level (`off` | `minimal` | `low` | `medium` |
 * `high` | `xhigh` | `max`); absent/`null` keeps the session's current level.
 * `modelOverrides` keys are SESSION-model patterns (exact `provider/model`,
 * exact id, or `*` wildcard) resolved exactly like `modelThresholds`, so one
 * lane can summarise with a different model than another.
 *
 * `maxTokens` (swarm-4sto8) is the OUTPUT budget of the summary call. Pi's
 * `compact()` never sets one — `createSummarizationOptions` passes no
 * `maxTokens`, so the effective ceiling is whatever the provider/pi-ai layer
 * defaults to when the option is absent, while the summarizer's reasoning
 * effort (the session's `max` unless `thinking` says otherwise) is charged
 * against it. With a summarizer configured, the extension therefore pins the
 * budget explicitly: the summarizer model's OWN `maxTokens`, or a smaller
 * configured `maxTokens` clamped to that cap (never above it). Resolved the
 * same way as `model`/`thinking` (exact > wildcard > top-level). Absent
 * everywhere = the summarizer model's own `maxTokens` — the documented
 * behaviour of this setting ("capped by that model's maxTokens") made
 * explicit at the streamSimple boundary instead of assumed. Unconfigured
 * (no summarizer at all) stays byte-identical to legacy: no budget is set.
 */
interface SummarizerOverride {
	model?: string | null;
	thinking?: SummarizerThinking | null;
	/** Output budget for the summary call; absent = the summarizer model's own maxTokens. */
	maxTokens?: number;
}

interface SummarizerConfig {
	model?: string | null;
	thinking?: SummarizerThinking | null;
	maxTokens?: number;
	modelOverrides?: Record<string, SummarizerOverride>;
}

/** The thinking levels Pi accepts for a summarisation request. */
type SummarizerThinking =
	| "off"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max";

const SUMMARIZER_THINKING_LEVELS: readonly SummarizerThinking[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

function validSummarizerThinking(value: unknown): value is SummarizerThinking {
	return (
		typeof value === "string" &&
		(SUMMARIZER_THINKING_LEVELS as readonly string[]).includes(value)
	);
}

/**
 * Parse one summarizer override (or the top-level block): keep a non-empty
 * model string and a known thinking level, drop everything else to unset.
 * An invalid `thinking` value is dropped ALONE — silently substituting a
 * level the user did not ask for would summarise at an effort nobody chose.
 */
function parseSummarizerOverride(raw: unknown): SummarizerOverride {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const override: SummarizerOverride = {};
	if (typeof source.model === "string" && source.model.trim().length > 0) {
		override.model = source.model.trim();
	}
	if (validSummarizerThinking(source.thinking)) {
		override.thinking = source.thinking;
	}
	if (typeof source.maxTokens === "number" && Number.isFinite(source.maxTokens) && source.maxTokens > 0) {
		override.maxTokens = Math.round(source.maxTokens);
	}
	return override;
}

function parseSummarizerConfig(raw: unknown): SummarizerConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const config: SummarizerConfig = { ...parseSummarizerOverride(source) };
	const overrides: Record<string, SummarizerOverride> = {};
	if (source.modelOverrides && typeof source.modelOverrides === "object" && !Array.isArray(source.modelOverrides)) {
		for (const [pattern, value] of Object.entries(source.modelOverrides as Record<string, unknown>)) {
			if (pattern.length === 0) continue;
			const parsed = parseSummarizerOverride(value);
			if (parsed.model !== undefined || parsed.thinking !== undefined || parsed.maxTokens !== undefined) {
				overrides[pattern] = parsed;
			}
		}
	}
	if (Object.keys(overrides).length > 0) config.modelOverrides = overrides;
	return config;
}

/**
 * The `*`-wildcard matching `effectiveThreshold` uses for thresholds: escape
 * every literal chunk, turn `*` into `.*`, anchor both ends, case-insensitive.
 * Shared so a summarizer pattern can never drift from threshold semantics.
 */
function wildcardPatternMatches(pattern: string, value: string): boolean {
	const escaped = pattern
		.split("*")
		.map((part) => part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${escaped}$`, "i").test(value);
}

/**
 * Resolve the summarizer override for one SESSION model: exact
 * `provider/model`, then exact id, then the most-specific matching `*`
 * pattern (fewest `*`, longest literal text; ties by config insertion
 * order), then the top-level block's own fields. Returns the merged
 * `{ model, thinking, maxTokens }` — either may be undefined, meaning
 * "session default" for that half (`maxTokens`: the summarizer model's own).
 */
function effectiveSummarizer(
	config: PluginConfig,
	model: ExtensionContext["model"],
): SummarizerOverride {
	const summarizer = config.summarizer;
	const resolved: SummarizerOverride = {};
	if (summarizer.model !== undefined) resolved.model = summarizer.model;
	if (summarizer.thinking !== undefined) resolved.thinking = summarizer.thinking;
	if (summarizer.maxTokens !== undefined) resolved.maxTokens = summarizer.maxTokens;
	if (!model || !summarizer.modelOverrides) return resolved;
	const exactKeys = [`${model.provider}/${model.id}`, model.id];
	for (const key of exactKeys) {
		const hit = summarizer.modelOverrides[key];
		if (hit) return { ...resolved, ...hit };
	}
	const handwritten = Object.entries(summarizer.modelOverrides).filter(([pattern]) => pattern.includes("*"));
	const candidates = handwritten
		.map(([pattern, value], order) => ({ pattern, value, order, specificity: pattern.replace(/\*/g, "").length }))
		.filter(({ pattern }) =>
			wildcardPatternMatches(pattern, `${model.provider}/${model.id}`) ||
			wildcardPatternMatches(pattern, model.id),
		)
		.sort((a, b) => b.specificity - a.specificity || a.order - b.order);
	return candidates.length > 0 ? { ...resolved, ...candidates[0]!.value } : resolved;
}

function defaultConfig(): PluginConfig {
	return {
		threshold: DEFAULT_THRESHOLD,
		modelThresholds: {},
		alignPiThreshold: false,
		alignedReserveTokens: {},
		exactness: { ...DEFAULT_EXACTNESS_CONFIG },
		// Opt-in only (swarm-rk68): empty means the session model at the session's
		// current thinking level, byte-identical to the behaviour before this setting.
		summarizer: {},
		masking: { ...DEFAULT_MASKING_CONFIG },
		summariser: { ...DEFAULT_SUMMARISER_CONFIG },
		prepareAhead: { ...DEFAULT_PREPARE_AHEAD_CONFIG },
		// Phase 4 (swarm-c6v4.6): every block defaults to disabled, so an unconfigured
		// install keeps the exact Phase 3 + rk68 behaviour byte for byte.
		reinject: { ...DEFAULT_REINJECT_CONFIG, standingInstructions: [] },
		trigger: { ...DEFAULT_TRIGGER_CONFIG },
		failure: { ...DEFAULT_FAILURE_CONFIG, cooldownMsByClass: { ...DEFAULT_FAILURE_CONFIG.cooldownMsByClass } },
		// Phase 5 (swarm-c6v4.7): every block defaults to disabled, so an unconfigured
		// install keeps the exact Phase 4 behaviour byte for byte.
		gate: { ...DEFAULT_GATE_CONFIG },
		editLedger: { ...DEFAULT_EDIT_LEDGER_CONFIG },
		agency: { ...DEFAULT_AGENCY_CONFIG },
		hooks: { ...DEFAULT_HOOKS_CONFIG },
		standard: { ...DEFAULT_SUMMARY_STANDARD_CONFIG },
		// Phase 6 (swarm-c6v4.8): disabled by default, so an unconfigured install
		// keeps the exact Phase 5 behaviour byte for byte.
		shadow: { ...DEFAULT_SHADOW_CONFIG },
	};
}

/**
 * Parse the masking block, keeping every value that is out of range at the default.
 * The gate numbers are CONFIG by design: clear_at_least, the regrowth runway and the
 * realised cache discount are properties of a route and a workload, not of this code,
 * and hard-coding them per model is exactly the mistake the phase brief forbids.
 */
function parseMaskingConfig(raw: unknown, fallback: MaskingConfig): MaskingConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const nonNegative = (value: unknown, base: number): number =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : base;
	const flag = (value: unknown, base: boolean): boolean => (typeof value === "boolean" ? value : base);
	const protectedTools = Array.isArray(source.protectedTools)
		? source.protectedTools.filter((item): item is string => typeof item === "string")
		: fallback.protectedTools;
	const discount = source.realisedCacheDiscount;
	return {
		enabled: flag(source.enabled, fallback.enabled),
		clearAtLeastTokens: nonNegative(source.clearAtLeastTokens, fallback.clearAtLeastTokens),
		runwayTokens: nonNegative(source.runwayTokens, fallback.runwayTokens),
		protectRecentTokens: nonNegative(source.protectRecentTokens, fallback.protectRecentTokens),
		protectedTools,
		keepNewestImages: nonNegative(source.keepNewestImages, fallback.keepNewestImages),
		minMaskTokens: nonNegative(source.minMaskTokens, fallback.minMaskTokens),
		dedupIdentical: flag(source.dedupIdentical, fallback.dedupIdentical),
		supersedeReads: flag(source.supersedeReads, fallback.supersedeReads),
		maskSummariserInput: flag(source.maskSummariserInput, fallback.maskSummariserInput),
		ingestCapBytes: nonNegative(source.ingestCapBytes, fallback.ingestCapBytes),
		spillDir: typeof source.spillDir === "string" && source.spillDir.length > 0 ? source.spillDir : fallback.spillDir,
		realisedCacheDiscount:
			typeof discount === "number" && Number.isFinite(discount) && discount >= 0 && discount < 1
				? discount
				: fallback.realisedCacheDiscount,
		maxBreakEvenTurns: nonNegative(source.maxBreakEvenTurns, fallback.maxBreakEvenTurns),
		minTurnsBetweenBatches: nonNegative(source.minTurnsBetweenBatches, fallback.minTurnsBetweenBatches),
	};
}

function validThreshold(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= MIN_THRESHOLD && value < MAX_THRESHOLD;
}

const REASONING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function boundedNumber(value: unknown, min: number, max: number, fallback: number): number {
	const numeric = finiteNumber(value);
	if (numeric === undefined) return fallback;
	return Math.min(max, Math.max(min, numeric));
}

/**
 * Parse the summariser block. Every value is config-generic: no model name or
 * family is recognised here, and a missing aux triple falls back to the lane.
 */
function parseSummariserConfig(raw: unknown, fallback: SummariserConfig): SummariserConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const mode = source.mode === "aux" || source.mode === "lane" ? source.mode : fallback.mode;
	const auxSource = (source.aux && typeof source.aux === "object" && !Array.isArray(source.aux)
		? source.aux
		: null) as Record<string, unknown> | null;
	const aux =
		auxSource &&
		typeof auxSource.provider === "string" &&
		auxSource.provider.length > 0 &&
		typeof auxSource.model === "string" &&
		auxSource.model.length > 0
			? {
					provider: auxSource.provider,
					model: auxSource.model,
					reasoning:
						typeof auxSource.reasoning === "string" && REASONING_LEVELS.has(auxSource.reasoning)
							? auxSource.reasoning
							: null,
				}
			: fallback.aux;
	return {
		mode,
		aux,
		maxSummaryTokens:
			finiteNumber(source.maxSummaryTokens) !== undefined
				? Math.max(256, Math.round(finiteNumber(source.maxSummaryTokens)!))
				: fallback.maxSummaryTokens,
		toolChoiceNone: typeof source.toolChoiceNone === "boolean" ? source.toolChoiceNone : fallback.toolChoiceNone,
		windowHeadroomTokens:
			finiteNumber(source.windowHeadroomTokens) !== undefined
				? Math.max(0, Math.round(finiteNumber(source.windowHeadroomTokens)!))
				: fallback.windowHeadroomTokens,
	};
}

/** Parse the prepare-ahead block, keeping every out-of-range value at its default. */
function parsePrepareAheadConfig(raw: unknown, fallback: PrepareAheadConfig): PrepareAheadConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	return {
		enabled: typeof source.enabled === "boolean" ? source.enabled : fallback.enabled,
		marginPercent: boundedNumber(source.marginPercent, 0, 25, fallback.marginPercent),
		maxDiscarded: Math.round(boundedNumber(source.maxDiscarded, 0, 100, fallback.maxDiscarded)),
		minTurnsBetweenPrepares: Math.round(
			boundedNumber(source.minTurnsBetweenPrepares, 0, 100, fallback.minTurnsBetweenPrepares),
		),
		maxCandidateAgeMs: Math.round(
			boundedNumber(source.maxCandidateAgeMs, 0, 7 * 24 * 60 * 60 * 1000, fallback.maxCandidateAgeMs),
		),
		timeoutMs: Math.round(boundedNumber(source.timeoutMs, 1000, 600_000, fallback.timeoutMs)),
	};
}

function parseTriggerConfig(raw: unknown, fallback: TriggerConfig): TriggerConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	return {
		enabled: typeof source.enabled === "boolean" ? source.enabled : fallback.enabled,
		absoluteCapTokens: Math.round(boundedNumber(source.absoluteCapTokens, 0, 10000000, fallback.absoluteCapTokens)),
		overheadTokens: Math.round(boundedNumber(source.overheadTokens, 0, 10000000, fallback.overheadTokens)),
		minBodyTokens: Math.round(boundedNumber(source.minBodyTokens, 0, 10000000, fallback.minBodyTokens)),
		minGrowthTokens: Math.round(boundedNumber(source.minGrowthTokens, 0, 10000000, fallback.minGrowthTokens)),
		requireProviderUsage: typeof source.requireProviderUsage === "boolean" ? source.requireProviderUsage : fallback.requireProviderUsage,
	};
}

function parseReinjectConfig(raw: unknown, fallback: ReinjectConfig): ReinjectConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const instructions = Array.isArray(source.standingInstructions)
		? source.standingInstructions.filter((value): value is string => typeof value === "string" && value.trim().length > 0).slice(0, 50)
		: fallback.standingInstructions;
	const beadId = typeof source.beadId === "string" && source.beadId.trim().length > 0 ? source.beadId.trim() : fallback.beadId;
	return {
		enabled: typeof source.enabled === "boolean" ? source.enabled : fallback.enabled,
		standingInstructions: instructions,
		beadId,
		perItemCapTokens: Math.round(boundedNumber(source.perItemCapTokens, 0, 100000, fallback.perItemCapTokens)),
		totalCapTokens: Math.round(boundedNumber(source.totalCapTokens, 0, 1000000, fallback.totalCapTokens)),
		fileSizeCapBytes: Math.round(boundedNumber(source.fileSizeCapBytes, 0, 100000000, fallback.fileSizeCapBytes)),
		maxRecentFiles: Math.round(boundedNumber(source.maxRecentFiles, 0, 200, fallback.maxRecentFiles)),
		maxSkills: Math.round(boundedNumber(source.maxSkills, 0, 200, fallback.maxSkills)),
		maxNegativeItems: Math.round(boundedNumber(source.maxNegativeItems, 0, 1000, fallback.maxNegativeItems)),
	};
}

function parseFailureConfig(raw: unknown, fallback: FailureConfig): FailureConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const classes: FailureClass[] = ["provider-error", "no-progress", "inflated-result", "empty-result", "auth", "unknown-model", "aborted"];
	const cooldownMsByClass: Partial<Record<FailureClass, number>> = { ...fallback.cooldownMsByClass };
	const rawCooldown = source.cooldownMsByClass && typeof source.cooldownMsByClass === "object" && !Array.isArray(source.cooldownMsByClass) ? (source.cooldownMsByClass as Record<string, unknown>) : {};
	for (const failureClass of classes) {
		if (finiteNumber(rawCooldown[failureClass]) !== undefined) {
			cooldownMsByClass[failureClass] = Math.round(boundedNumber(rawCooldown[failureClass], 0, 86400000, fallback.cooldownMsByClass[failureClass] ?? fallback.cooldownMs));
		}
	}
	return {
		enabled: typeof source.enabled === "boolean" ? source.enabled : fallback.enabled,
		maxAttempts: Math.round(boundedNumber(source.maxAttempts, 1, 10, fallback.maxAttempts)),
		maxNoProgressAttempts: Math.round(boundedNumber(source.maxNoProgressAttempts, 1, 20, fallback.maxNoProgressAttempts)),
		minShrinkTokens: Math.round(boundedNumber(source.minShrinkTokens, 0, 1000000, fallback.minShrinkTokens)),
		maxResultTokens: Math.round(boundedNumber(source.maxResultTokens, 0, 10000000, fallback.maxResultTokens)),
		fallbackMaxChars: Math.round(boundedNumber(source.fallbackMaxChars, 200, 1000000, fallback.fallbackMaxChars)),
		failClosedOnExhaustion: typeof source.failClosedOnExhaustion === "boolean" ? source.failClosedOnExhaustion : fallback.failClosedOnExhaustion,
		cooldownMs: Math.round(boundedNumber(source.cooldownMs, 0, 86400000, fallback.cooldownMs)),
		cooldownMsByClass,
	};
}

function parseGateConfig(raw: unknown, fallback: GateConfig): GateConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const flag = (value: unknown, base: boolean): boolean => (typeof value === "boolean" ? value : base);
	return {
		enabled: flag(source.enabled, fallback.enabled),
		maxAttempts: Math.round(boundedNumber(source.maxAttempts, 1, 10, fallback.maxAttempts)),
		failClosedOnExhaustion: flag(source.failClosedOnExhaustion, fallback.failClosedOnExhaustion),
		minExactRecall: boundedNumber(source.minExactRecall, 0, 1, fallback.minExactRecall),
		minConstraintSurvival: boundedNumber(source.minConstraintSurvival, 0, 1, fallback.minConstraintSurvival),
		checkAnchors: flag(source.checkAnchors, fallback.checkAnchors),
		checkSuperseded: flag(source.checkSuperseded, fallback.checkSuperseded),
		checkSections: flag(source.checkSections, fallback.checkSections),
		checkMustShrink: flag(source.checkMustShrink, fallback.checkMustShrink),
		checkUncertainty: flag(source.checkUncertainty, fallback.checkUncertainty),
		minShrinkTokens: Math.round(boundedNumber(source.minShrinkTokens, 0, 1000000, fallback.minShrinkTokens)),
		maxResultTokens: Math.round(boundedNumber(source.maxResultTokens, 0, 10000000, fallback.maxResultTokens)),
		maxUncertainItems: Math.round(boundedNumber(source.maxUncertainItems, 1, 200, fallback.maxUncertainItems)),
	};
}

function parseAgencyConfig(raw: unknown, fallback: AgencyConfig): AgencyConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const flag = (value: unknown, base: boolean): boolean => (typeof value === "boolean" ? value : base);
	const hardFraction = boundedNumber(source.hardWindowFraction, 0, 1, fallback.hardWindowFraction);
	const hardMultiple = boundedNumber(source.hardTriggerMultiple, 0, 10, fallback.hardTriggerMultiple);
	return {
		enabled: flag(source.enabled, fallback.enabled),
		normalTier: normaliseTier(source.normalTier, fallback.normalTier),
		hardTier: normaliseTier(source.hardTier, fallback.hardTier),
		suppressMidDerivation: flag(source.suppressMidDerivation, fallback.suppressMidDerivation),
		suppressWhenStuck: flag(source.suppressWhenStuck, fallback.suppressWhenStuck),
		hardWindowFraction: hardFraction > 0 ? hardFraction : fallback.hardWindowFraction,
		hardTriggerMultiple: hardMultiple > 0 ? hardMultiple : fallback.hardTriggerMultiple,
	};
}

function parseSummaryStandardConfig(raw: unknown, fallback: SummaryStandardConfig): SummaryStandardConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	return { enabled: typeof source.enabled === "boolean" ? source.enabled : fallback.enabled };
}

function parseEditLedgerConfig(raw: unknown, fallback: EditLedgerConfig): EditLedgerConfig {
	const source = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	return { enabled: typeof source.enabled === "boolean" ? source.enabled : fallback.enabled };
}

function effectiveThreshold(config: PluginConfig, model: ExtensionContext["model"]): number {
	if (!model) return config.threshold;
	const exactKeys = [`${model.provider}/${model.id}`, model.id];
	for (const key of exactKeys) {
		if (validThreshold(config.modelThresholds[key])) return config.modelThresholds[key]!;
	}

	const candidates = Object.entries(config.modelThresholds)
		.filter(([pattern, value]) => validThreshold(value) && pattern.includes("*"))
		.map(([pattern, value], order) => ({ pattern, value, order, specificity: pattern.replace(/\*/g, "").length }))
		.filter(({ pattern }) => {
			const escaped = pattern
				.split("*")
				.map((part) => part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"))
				.join(".*");
			const expression = new RegExp(`^${escaped}$`, "i");
			return expression.test(`${model.provider}/${model.id}`) || expression.test(model.id);
		})
		.sort((a, b) => b.specificity - a.specificity || a.order - b.order);
	return candidates.length > 0 ? candidates[0]!.value : config.threshold;
}

function parseConfig(raw: unknown, fallback: PluginConfig): PluginConfig {
	const source = (raw ?? {}) as Partial<PluginConfig>;
	const { threshold, alignedReserveTokens } = source;
	const modelThresholds: Record<string, number> = {};
	if (source.modelThresholds && typeof source.modelThresholds === "object" && !Array.isArray(source.modelThresholds)) {
		for (const [key, value] of Object.entries(source.modelThresholds)) {
			if (key.length > 0 && validThreshold(value)) modelThresholds[key] = value;
		}
	}
	return {
		threshold: validThreshold(threshold) ? threshold : fallback.threshold,
		modelThresholds,
		alignPiThreshold:
				typeof source.alignPiThreshold === "boolean"
					? source.alignPiThreshold
					: fallback.alignPiThreshold,
		alignedReserveTokens:
			alignedReserveTokens &&
			typeof alignedReserveTokens === "object" &&
			!Array.isArray(alignedReserveTokens)
				? { ...alignedReserveTokens }
				: fallback.alignedReserveTokens,
		exactness: normaliseExactnessConfig(source.exactness),
		summarizer: parseSummarizerConfig((source as { summarizer?: unknown }).summarizer),
		masking: parseMaskingConfig((source as { masking?: unknown }).masking, fallback.masking),
		summariser: parseSummariserConfig((source as { summariser?: unknown }).summariser, fallback.summariser),
		prepareAhead: parsePrepareAheadConfig(
			(source as { prepareAhead?: unknown }).prepareAhead,
			fallback.prepareAhead,
		),
		reinject: parseReinjectConfig((source as { reinject?: unknown }).reinject, fallback.reinject),
		trigger: parseTriggerConfig((source as { trigger?: unknown }).trigger, fallback.trigger),
		failure: parseFailureConfig((source as { failure?: unknown }).failure, fallback.failure),
		gate: parseGateConfig((source as { gate?: unknown }).gate, fallback.gate),
		editLedger: parseEditLedgerConfig((source as { editLedger?: unknown }).editLedger, fallback.editLedger),
		agency: parseAgencyConfig((source as { agency?: unknown }).agency, fallback.agency),
		hooks: normaliseHooksConfig((source as { hooks?: unknown }).hooks, fallback.hooks),
		standard: parseSummaryStandardConfig((source as { standard?: unknown }).standard, fallback.standard),
		shadow: normaliseShadowConfig((source as { shadow?: unknown }).shadow, fallback.shadow),
	};
}

/** Read the config from disk, keeping the last-known values when missing/invalid (hot reload). */
function loadConfig(fallback: PluginConfig): PluginConfig {
	try {
		return parseConfig(JSON.parse(readFileSync(CONFIG_FILE, "utf8")), fallback);
	} catch {
		// Use the fallback when no valid config exists.
		return fallback;
	}
}

/**
 * Read-modify-write a JSON object file through a temp file and a rename, so a
 * crash can never leave it half-written. Keys this extension does not know
 * about survive. Callers skip the call when nothing has to change.
 */
function updateJsonFile(
	file: string,
	update: (current: Record<string, unknown>) => Record<string, unknown>,
): void {
	mkdirSync(dirname(file), { recursive: true });
	let current: Record<string, unknown> = {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw))
			current = raw as Record<string, unknown>;
	} catch {
		// Start from an empty object when the file is missing or corrupt.
	}
	const tempFile = `${file}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(
		tempFile,
		`${JSON.stringify(update(current), null, 2)}\n`,
		"utf8",
	);
	try {
		renameSync(tempFile, file);
	} catch (error) {
		try {
			rmSync(tempFile, { force: true });
		} catch {
			// Best-effort cleanup; the rename error matters more.
		}
		throw error;
	}
}

function writeConfig(patch: Partial<PluginConfig>): void {
	updateJsonFile(CONFIG_FILE, (current) => ({ ...current, ...patch }));
}

type StatusKind = "info" | "warning" | "error";

function setStatus(
	ctx: ExtensionContext,
	text: string | undefined,
	kind: StatusKind = "info",
): void {
	if (!ctx.hasUI) return;
	try {
		if (text === undefined) ctx.ui.setStatus(STATUS_KEY, undefined);
		else
			ctx.ui.setStatus(
				STATUS_KEY,
				kind === "info" ? text : ctx.ui.theme.fg(kind, text),
			);
	} catch {
		// The ctx may be stale after a session switch/reload; never break the prompt flow over status updates.
	}
}

/** Context usage worth acting on, or undefined when tokens are unknown (e.g. right after compaction). */
function getValidUsage(
	ctx: ExtensionContext,
): { tokens: number; contextWindow: number } | undefined {
	const usage = ctx.getContextUsage();
	if (!usage || usage.tokens == null || usage.contextWindow <= 0)
		return undefined;
	return { tokens: usage.tokens, contextWindow: usage.contextWindow };
}

/** Fire-and-forget notify that survives a stale ctx. */
function notifySafe(
	ctx: ExtensionContext,
	text: string,
	kind: StatusKind,
): void {
	try {
		ctx.ui.notify(text, kind);
	} catch {
		// Ignore UI failures.
	}
}

function isSoftCompactionError(error: Error): boolean {
	return SOFT_COMPACT_ERRORS.some((message) => error.message.includes(message));
}

/** Pi's effective compaction settings, typed from the API so it tracks pi's own types. */
type PiCompaction = ReturnType<ExtensionAPI["getSettings"]>["compaction"];
type CompactionPreparation = Parameters<typeof compact>[0];
type CompactSettings = CompactionPreparation["settings"];
type CompactRetryPolicy = NonNullable<Parameters<typeof compact>[9]>;
type BoundaryMessage = ProjectedSessionEntry["messages"][number];
type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
type CompletionItems = NonNullable<
	Awaited<ReturnType<NonNullable<CommandOptions["getArgumentCompletions"]>>>
>;

const COMMAND_COMPLETIONS: CompletionItems = [
	{
		value: "model",
		label: "model",
		description: "Set or clear an exact model or wildcard threshold rule",
	},
	{
		value: "align on",
		label: "align on",
		description: "Sync Pi's own settings.json threshold to this value",
	},
	{
		value: "align off",
		label: "align off",
		description: "Remove reserveTokens overrides written by this extension",
	},
	{
		value: "reset",
		label: "reset",
		description: "Reset threshold to default (78%) and clear alignment",
	},
	{
		value: "summarizer ",
		label: "summarizer",
		description: "Show the configured summarizer model/effort (or session defaults)",
	},
];

function readPiCompaction(pi: ExtensionAPI): PiCompaction {
	try {
		return pi.getSettings().compaction;
	} catch {
		// getSettings() throws until the extension runtime finishes initializing.
		return undefined;
	}
}

function readPiRetryPolicy(pi: ExtensionAPI): CompactRetryPolicy | undefined {
	try {
		const retry = pi.getSettings().retry;
		if (!retry) return undefined;
		return {
			enabled: retry.enabled ?? true,
			maxRetries: retry.maxRetries ?? 3,
			baseDelayMs: retry.baseDelayMs ?? 2000,
			...(retry.maxAgentDelayMs !== undefined
				? { maxAgentDelayMs: retry.maxAgentDelayMs }
				: {}),
		};
	} catch {
		return undefined;
	}
}

type CompactedCheckpoint = Awaited<ReturnType<typeof compact>>;

/**
 * Append the deterministic exactness layer to a checkpoint.
 *
 * The model's summary is untouched in front and the appendix follows it, so a
 * reader cannot mistake machine-extracted values for model prose. Nothing here
 * calls a model: the appendix is extracted from the messages this compaction is
 * about to discard, which is why it costs one cache break per compaction and no
 * extra tokens of generation.
 *
 * Failure degrades to the checkpoint Pi produced. An appendix is an improvement
 * to a checkpoint; failing the compaction to protect it would be the worse bug,
 * and a mid-turn compaction failure can drop a whole turn.
 */
function withExactness(
	result: CompactedCheckpoint,
	input: {
		messages: readonly unknown[];
		firstKeptEntryId: string | null;
		ctx: ExtensionContext;
		exactness: ExactnessConfig;
	},
): CompactedCheckpoint {
	try {
		let transcriptPath: string | null = null;
		let sessionId: string | null = null;
		try {
			const manager = input.ctx.sessionManager as
				| { getSessionFile?: () => string | undefined; getSessionId?: () => string }
				| undefined;
			transcriptPath = manager?.getSessionFile?.() ?? null;
			sessionId = manager?.getSessionId?.() ?? null;
		} catch {
			// The pointer degrades; the values, instructions and chains do not.
		}
		const appendix = buildAppendix({
			messages: input.messages,
			summary: result.summary,
			firstKeptEntryId: input.firstKeptEntryId,
			transcriptPath,
			sessionId,
			config: input.exactness,
		});
		if (!appendix.text) return result;
		const existing = result.details;
		// Keep Pi's own details (readFiles/modifiedFiles) and add the layer's evidence
		// beside them, never in place of them.
		const details =
			existing && typeof existing === "object"
				? { ...(existing as Record<string, unknown>), exactness: appendix.details }
				: { exactness: appendix.details };
		return { ...result, summary: `${result.summary}\n\n${appendix.text}`, details };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notifySafe(input.ctx, `Exactness layer skipped (checkpoint kept as produced): ${message}`, "warning");
		return result;
	}
}

function withReinjection(
	result: CompactedCheckpoint,
	input: { ctx: ExtensionContext; snapshot: ReinjectSnapshot; reinject: ReinjectConfig },
): CompactedCheckpoint {
	try {
		const built = buildReinjection(input.snapshot, input.reinject);
		if (!built.text) return result;
		const reinjectDetails = {
			enabled: true,
			totalEstimatedTokens: built.totalEstimatedTokens,
			totalCapTokens: built.totalCapTokens,
			perItemCapTokens: built.perItemCapTokens,
			items: built.items.map((item) => ({ kind: item.kind, estimatedTokens: item.estimatedTokens, truncated: item.truncated, pathOnly: item.pathOnly })),
			dropped: built.dropped,
		};
		const existing = result.details;
		const details =
			existing && typeof existing === "object"
				? { ...(existing as Record<string, unknown>), reinject: reinjectDetails }
				: { reinject: reinjectDetails };
		return { ...result, summary: `${result.summary}\n\n${built.text}`, details };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notifySafe(input.ctx, `Live re-injection skipped (checkpoint kept as produced): ${message}`, "warning");
		return result;
	}
}

/** Pi resolves the reserve per model override, then the global value, then its built-in default. */
function piReserveTokens(compaction: PiCompaction, key: string): number {
	return (
		compaction?.modelOverrides?.[key]?.reserveTokens ??
		compaction?.reserveTokens ??
		DEFAULT_COMPACTION_SETTINGS.reserveTokens
	);
}

function nonNegativeSafeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

/** Resolve Pi's keepRecentTokens with the same override fallback rules Pi uses. */
function piKeepRecentTokens(compaction: PiCompaction, key: string): number {
	return (
		nonNegativeSafeInt(compaction?.modelOverrides?.[key]?.keepRecentTokens) ??
		nonNegativeSafeInt(compaction?.keepRecentTokens) ??
		DEFAULT_COMPACTION_SETTINGS.keepRecentTokens
	);
}

/** Percent of the context window at which Pi's own threshold checks start compacting. */
function piTriggerPercent(
	compaction: PiCompaction,
	key: string,
	contextWindow: number,
): number {
	return (
		((contextWindow - piReserveTokens(compaction, key)) / contextWindow) * 100
	);
}

function isTurnStartMessage(message: BoundaryMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		default:
			return false;
	}
}

function isCutPointMessage(message: BoundaryMessage): boolean {
	return message.role === "assistant" || isTurnStartMessage(message);
}

function extractCompactionMessages(entry: ProjectedSessionEntry): BoundaryMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	// System messages belong to prompt state, not summarized conversation turns.
	return entry.messages.filter((message) => message.role !== "system");
}

function recordFileOp(
	toolName: string,
	args: unknown,
	fileOps: FileOperations,
): void {
	if (typeof args !== "object" || args === null) return;
	const path = (args as { path?: unknown }).path;
	if (typeof path !== "string" || path.length === 0) return;
	switch (toolName) {
		case "read":
			fileOps.read.add(path);
			break;
		case "write":
			fileOps.written.add(path);
			break;
		case "edit":
			fileOps.edited.add(path);
			break;
	}
}

function extractFileOpsFromMessage(
	message: BoundaryMessage,
	fileOps: FileOperations,
): void {
	if (message.role === "toolResult") {
		for (const call of message.nestedCalls?.calls ?? []) {
			recordFileOp(call.name, call.arguments, fileOps);
		}
		return;
	}
	if (message.role !== "assistant" || !Array.isArray(message.content)) return;
	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		if (block.type !== "toolCall") continue;
		recordFileOp(block.name, block.arguments, fileOps);
	}
}

function collectFileOperations(
	messages: readonly BoundaryMessage[],
	prevCompaction: CompactionEntry | undefined,
): FileOperations {
	const fileOps: FileOperations = {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
	if (prevCompaction?.details && typeof prevCompaction.details === "object") {
		const details = prevCompaction.details as {
			readFiles?: unknown;
			modifiedFiles?: unknown;
		};
		if (Array.isArray(details.readFiles)) {
			for (const file of details.readFiles) {
				if (typeof file === "string") fileOps.read.add(file);
			}
		}
		if (Array.isArray(details.modifiedFiles)) {
			for (const file of details.modifiedFiles) {
				if (typeof file === "string") fileOps.edited.add(file);
			}
		}
	}
	for (const message of messages) {
		extractFileOpsFromMessage(message, fileOps);
	}
	return fileOps;
}

/**
 * Prepare a compaction cut point directly from a `turn_end` boundary's projected
 * entries, mirroring Pi's own `prepareCompaction` cut rules without cutting at
 * tool results or picking ephemeral preview entries from earlier drafts.
 */
function prepareBoundaryCompaction(
	projectedEntries: readonly ProjectedSessionEntry[],
	settings: CompactSettings,
	tokensBefore: number,
	isPersistedEntry?: (id: string) => boolean,
): CompactionPreparation | undefined {
	if (
		projectedEntries.length > 0 &&
		projectedEntries[projectedEntries.length - 1]!.sourceEntry.type === "compaction"
	) {
		return undefined;
	}
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	const prevCompaction =
		prevCompactionIndex >= 0
			? (projectedEntries[prevCompactionIndex]!.sourceEntry as CompactionEntry)
			: undefined;
	const previousSummary = prevCompaction?.summary;
	const boundaryStart = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0;
	const boundaryEnd = projectedEntries.length;

	const cutPoints: number[] = [];
	for (let i = boundaryStart; i < boundaryEnd; i++) {
		const entry = projectedEntries[i]!;
		if (
			entry.sourceEntry.type !== "compaction" &&
			(!isPersistedEntry || isPersistedEntry(entry.sourceEntry.id)) &&
			entry.messages.some(isCutPointMessage)
		) {
			cutPoints.push(i);
		}
	}
	if (cutPoints.length === 0) return undefined;

	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0]!;
	for (let i = boundaryEnd - 1; i >= boundaryStart; i--) {
		const messageTokens = projectedEntries[i]!.messages.reduce(
			(sum, message) => sum + estimateTokens(message),
			0,
		);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= settings.keepRecentTokens) {
			cutIndex =
				cutPoints.find((candidate) => candidate >= i) ??
				cutPoints[cutPoints.length - 1]!;
			break;
		}
	}

	// Include preceding context-invisible persisted metadata entries inside the kept slice.
	while (cutIndex > boundaryStart) {
		const previous = projectedEntries[cutIndex - 1]!;
		if (
			previous.sourceEntry.type === "compaction" ||
			previous.messages.length > 0 ||
			(isPersistedEntry && !isPersistedEntry(previous.sourceEntry.id))
		) {
			break;
		}
		cutIndex--;
	}

	const cutEntry = projectedEntries[cutIndex]!;
	const startsTurn =
		cutEntry.sourceEntry.type !== "compaction" &&
		cutEntry.messages.some(isTurnStartMessage);
	let turnStartIndex = -1;
	if (!startsTurn) {
		for (let i = cutIndex; i >= boundaryStart; i--) {
			const entry = projectedEntries[i]!;
			if (
				entry.sourceEntry.type !== "compaction" &&
				entry.messages.some(isTurnStartMessage)
			) {
				turnStartIndex = i;
				break;
			}
		}
	}
	const isSplitTurn = !startsTurn && turnStartIndex !== -1;

	const firstKeptEntryId = cutEntry.sourceEntry.id;
	if (!firstKeptEntryId) return undefined;

	const historyEnd = isSplitTurn ? turnStartIndex : cutIndex;
	const messagesToSummarize = projectedEntries
		.slice(boundaryStart, historyEnd)
		.flatMap(extractCompactionMessages);
	const turnPrefixMessages = isSplitTurn
		? projectedEntries
				.slice(turnStartIndex, cutIndex)
				.flatMap(extractCompactionMessages)
		: [];
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
		return undefined;
	}

	const fileOps = collectFileOperations(
		[...messagesToSummarize, ...turnPrefixMessages],
		prevCompaction,
	);
	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
	};
}

export default function (pi: ExtensionAPI) {
	/** Current config; re-read from disk before each prompt and turn (hot reload). */
	let config = loadConfig(defaultConfig());
	/** Last status written, so repeated identical updates stay out of the UI. */
	let lastStatus: string | undefined;
	/** Bumped on session start/shutdown so async callbacks can detect a replaced session. */
	let sessionGeneration = 0;
	/** Shared in-flight preflight compaction; resolves to the failure (or null) once the compaction attempt settles. */
	let inFlight: Promise<Error | null> | null = null;
	/**
	 * The last batch that moved the prompt prefix in this session, for the spacing guard.
	 * In-memory on purpose: it answers "how recently did THIS session move its prefix", and
	 * a value inherited from a previous session would refuse a batch for no reason.
	 */
	let lastPrefixMove: { turnIndex?: number; boundary: MaskApplication["boundary"]; withCompaction: boolean } | undefined;

	/** setStatus that skips no-op writes; tool calls repeat the same pressure line many times per run. */
	const setStatusOnce = (
		ctx: ExtensionContext,
		text: string | undefined,
		kind: StatusKind = "info",
	): void => {
		const next = text === undefined ? undefined : `${kind}:${text}`;
		if (next === lastStatus) return;
		lastStatus = next;
		setStatus(ctx, text, kind);
	};

	const modelKey = (model: ExtensionContext["model"]): string | undefined =>
		model ? `${model.provider}/${model.id}` : undefined;

	// -----------------------------------------------------------------------
	// Phase 3: cache-identical summaries and prepare-ahead
	// -----------------------------------------------------------------------

	/** Append-only evidence that survives the session; a counter resets, a ledger does not. */
	const appendPrepareLedger = (record: PrepareAheadLogRecord): void => {
		try {
			mkdirSync(dirname(PREPARE_LEDGER_FILE), { recursive: true });
			appendFileSync(PREPARE_LEDGER_FILE, `${JSON.stringify(record)}\n`, "utf8");
		} catch {
			// The ledger is evidence, never a reason to break a turn.
		}
	};

	const prepareAhead = new PrepareAhead({
		config: () => config.prepareAhead,
		log: appendPrepareLedger,
	});
	/** Append-only evidence for every Phase 4 curation state transition (swarm-c6v4.6). */
	const appendCuratorLedger = (record: BreakerEvent): void => {
		try {
			mkdirSync(dirname(CURATOR_LEDGER_FILE), { recursive: true });
			appendFileSync(CURATOR_LEDGER_FILE, `${JSON.stringify(record)}\n`, "utf8");
		} catch {
			// The ledger is evidence, never a reason to break a turn.
		}
	};

	const curatorBreaker = new ThrashBreaker({
		config: { ...config.failure },
		onEvent: appendCuratorLedger,
	});
	let breakerConfigured: FailureConfig = { ...config.failure, cooldownMsByClass: { ...config.failure.cooldownMsByClass } };

	const syncBreakerConfig = (): void => {
		const snapshot = JSON.stringify(config.failure);
		if (snapshot !== JSON.stringify(breakerConfigured)) {
			breakerConfigured = JSON.parse(snapshot) as FailureConfig;
			curatorBreaker.configure(config.failure);
		}
	};

	const recordCuratorFailure = (input: {
		error?: unknown;
		failureClass?: FailureClass;
		attemptKey?: string;
		detail?: string;
		consumers?: readonly ContextConsumer[];
	}): void => {
		if (config.shadow.enabled) return;
		if (!config.failure.enabled) return;
		syncBreakerConfig();
		curatorBreaker.recordFailure({
			failureClass: input.failureClass ?? classifyFailure(input.error),
			attemptKey: input.attemptKey,
			detail: input.detail,
			consumers: input.consumers,
		});
	};

	const noteCompactionSuccess = (tokensBeforeProvider: number): void => {
		if (config.shadow.enabled) return;
		if (!config.failure.enabled) return;
		syncBreakerConfig();
		curatorBreaker.recordCompactionSuccess(tokensBeforeProvider);
	};

	const agencyMeter = new AgencyMeter();

	const entryTextOf = (entry: ProjectedSessionEntry): string =>
		entry.messages
			.flatMap((message) => {
				const content = (message as { content?: unknown }).content;
				if (typeof content === "string") return [content];
				if (Array.isArray(content)) {
					return content
						.filter((block): block is { type: "text"; text: string } => !!block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string")
						.map((block) => block.text);
				}
				return [];
			})
			.join("\n");

	/** Phase 5 edit attribution (item 19): append-only, best-effort, never breaks a boundary. */
	const recordPhase5Edit = (input: Omit<CreateEditInput, "at"> & { at?: number }): EditLedgerEntry | null => {
		if (config.shadow.enabled) return null;
		if (!config.editLedger.enabled && !config.gate.enabled) return null;
		if (input.before === input.after) return null;
		try {
			const entry = createEditLedgerEntry({ ...input, at: input.at ?? Date.now() });
			mkdirSync(dirname(EDIT_LEDGER_FILE), { recursive: true });
			appendFileSync(EDIT_LEDGER_FILE, serializeEditLedgerEntry(entry), "utf8");
			return entry;
		} catch {
			return null;
		}
	};

	/** Phase 6 shadow mode (swarm-c6v4.8): record a would-apply proposal, apply nothing. Best-effort, never breaks a boundary. */
	const recordShadowProposal = (ctx: ExtensionContext, input: ShadowProposalInput): boolean => {
		if (!config.shadow.enabled) return false;
		try {
			let transcriptPath: string | null = null;
			try {
				transcriptPath =
					(ctx.sessionManager as { getSessionFile?: () => string | undefined } | undefined)?.getSessionFile?.() ?? null;
			} catch {
				transcriptPath = null;
			}
			const proposal = buildShadowProposal({
				...input,
				transcriptPath: input.transcriptPath ?? transcriptPath,
				modelKey: input.modelKey ?? modelKey(ctx.model) ?? null,
				extra: { ...(input.extra ?? {}), session: sessionIdOf(ctx) },
			});
			appendShadowLog(resolveShadowLogFile(getAgentDir(), config.shadow), proposal, config.shadow.maxLogBytes);
			return true;
		} catch {
			return false;
		}
	};

	const gateRecordOf = (verdict: GateVerdict | undefined): ShadowGateRecord => ({
		enabled: config.gate.enabled,
		accepted: verdict ? verdict.accepted : null,
		reason: verdict ? verdict.reason : null,
		failures: verdict ? verdict.failures.map((failure) => `${failure.check}: ${failure.detail}`) : [],
	});

	const failureRecordOf = (verdict: ReturnType<typeof evaluateShrink> | undefined): ShadowFailureRecord => ({
		enabled: config.failure.enabled,
		ok: verdict ? verdict.ok : null,
		reason: verdict ? verdict.reason : null,
	});

	const maskEditsOf = (plan: MaskPlan): ShadowMaskEditInput[] =>
		plan.edits.map((edit) => ({
			targetId: edit.targetId,
			toolName: edit.toolName,
			kind: edit.kind,
			reclaimedTokens: edit.reclaimedTokens,
			originalTokens: edit.originalTokens,
			stubTokens: edit.stubTokens,
			sha256: edit.sha256,
			spillPath: edit.spillPath,
		}));

	const promptVersionForStandard = (): string =>
		config.standard.enabled ? STANDARD_PROMPT_VERSION : SUMMARY_PROMPT_VERSION;

	const requiredSectionsForGate = (): readonly string[] =>
		config.standard.enabled ? STANDARD_SECTIONS : [];

	const effectiveMaxSummaryTokens = (): number => {
		const hookMax = resolveSummariseBudget(config.hooks).maxOutputTokens;
		return hookMax > 0 ? Math.min(config.summariser.maxSummaryTokens, hookMax) : config.summariser.maxSummaryTokens;
	};

	const clampStreamOptions = (options: unknown): unknown => {
		const hookMax = resolveSummariseBudget(config.hooks).maxOutputTokens;
		if (!(hookMax > 0) || !options || typeof options !== "object") return options;
		const current = (options as { maxTokens?: unknown }).maxTokens;
		const cap = typeof current === "number" && Number.isFinite(current) ? Math.min(current, hookMax) : hookMax;
		return { ...(options as Record<string, unknown>), maxTokens: Math.max(1, cap) };
	};

	const withDeadline = (
		signal: AbortSignal | undefined,
		deadlineMs: number,
	): { signal: AbortSignal | undefined; cleanup: () => void } => {
		if (!(deadlineMs > 0)) return { signal, cleanup: () => {} };
		const controller = new AbortController();
		const abort = (): void => {
			try { controller.abort(); } catch { /* already aborted */ }
		};
		const sig = signal as unknown as
			| { aborted?: boolean; addEventListener?: (type: string, fn: () => void, opts?: { once?: boolean }) => void; removeEventListener?: (type: string, fn: () => void) => void }
			| undefined;
		if (sig?.aborted) abort();
		else {
			try { sig?.addEventListener?.("abort", abort, { once: true }); } catch { /* signal-like without events */ }
		}
		const timer = setTimeout(abort, deadlineMs);
		if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref();
		return {
			signal: controller.signal,
			cleanup: () => {
				clearTimeout(timer);
				try { sig?.removeEventListener?.("abort", abort); } catch { /* ignore */ }
			},
		};
	};

	const writePreCompactArchive = (
		ctx: ExtensionContext,
		regionMessages: readonly unknown[],
		boundary: string,
		attemptKey?: string,
	): void => {
		if (config.shadow.enabled || !config.hooks.enabled || !config.hooks.archiveDir) return;
		try {
			const plan = planPreCompact(regionMessages);
			const dir = resolveSpillDir(getAgentDir(), config.hooks.archiveDir);
			mkdirSync(dir, { recursive: true });
			const at = Date.now();
			writeFileSync(
				join(dir, archiveFileName(at)),
				`${JSON.stringify({ at, boundary, attemptKey: attemptKey ?? null, instruction: plan.instruction, archiveText: plan.archiveText, archiveOmittedChars: plan.archiveOmittedChars })}\n`,
				"utf8",
			);
		} catch (error) {
			notifySafe(ctx, `Pre-compact archive skipped: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	};

	const observeProviderTokens = (tokens: number, consumers?: readonly ContextConsumer[]): void => {
		if (!config.failure.enabled) return;
		syncBreakerConfig();
		curatorBreaker.recordProviderObservation({ providerTokens: tokens, consumers });
	};

	const breakerAllowsAttempt = (): { allowed: boolean; reason: string; retryAtMs: number | null } => {
		if (!config.failure.enabled) return { allowed: true, reason: "failure discipline disabled", retryAtMs: null };
		syncBreakerConfig();
		return curatorBreaker.allowAttempt();
	};

	/** Provider-anchored size per message role/tool, for naming the dominant consumer. */
	const contextConsumers = (messages: readonly unknown[]): ContextConsumer[] => {
		const byKind = new Map<string, number>();
		for (const message of messages) {
			const record = message && typeof message === "object" ? (message as Record<string, unknown>) : {};
			const kind = typeof record.toolName === "string" ? `toolResult:${record.toolName}` : typeof record.role === "string" ? record.role : "message";
			let tokens = 0;
			try { tokens = Math.ceil(JSON.stringify(message).length / 4); } catch { tokens = 0; }
			byKind.set(kind, (byKind.get(kind) ?? 0) + tokens);
		}
		return [...byKind.entries()].map(([kind, tokens]) => ({ kind, tokens }));
	};

	/**
	 * Gather the live snapshot re-injection is built from, at compaction time.
	 * Every field is re-derived from its store here (config re-read by the caller,
	 * `bd show`, `git status`, file stats/reads); nothing is summarised from the
	 * history being discarded, and a prepared candidate never carries this.
	 */
	const liveReinjectSnapshot = (
		ctx: ExtensionContext,
		messages: readonly unknown[],
		fileOps: { readFiles: string[]; modifiedFiles: string[] },
	): ReinjectSnapshot => {
		const reinject = config.reinject;
		let beadState: string | null = null;
		if (reinject.beadId) {
			try {
				const raw = String(execFileSync("bd", ["show", reinject.beadId], { cwd: ctx.cwd, encoding: "utf8", timeout: 3000, maxBuffer: 200000 }));
				beadState = raw.split("\n").map((line) => line.trim()).filter((line) => line.length > 0).slice(0, 12).join("\n") || null;
			} catch { beadState = null; }
		}
		const goalState = beadState ? beadState.split("\n").filter((line) => /goal|objective/i.test(line)).join("\n") || null : null;
		let gitStatus: string | null = null;
		try {
			const raw = String(execFileSync("git", ["status", "--short"], { cwd: ctx.cwd, encoding: "utf8", timeout: 3000, maxBuffer: 200000 })).trim();
			gitStatus = raw.length > 0 ? raw : null;
		} catch { gitStatus = null; }
		let backgroundLanes: string[] = [];
		try {
			const raw = String(execFileSync("herdr", ["agent", "list"], { cwd: ctx.cwd, encoding: "utf8", timeout: 2000, maxBuffer: 200000 }));
			backgroundLanes = raw.split("\n").map((line) => line.trim()).filter((line) => line.length > 0).slice(0, 20);
		} catch { backgroundLanes = []; }
		const recentFiles = [...fileOps.readFiles, ...fileOps.modifiedFiles.filter((path) => !fileOps.readFiles.includes(path))]
			.slice(0, reinject.maxRecentFiles)
			.map((path) => {
				const resolved = isAbsolute(path) ? path : join(ctx.cwd, path);
				try {
					const stats = statSync(resolved);
					if (stats.size > reinject.fileSizeCapBytes) return { path, sizeBytes: stats.size, content: null };
					return { path, sizeBytes: stats.size, content: readFileSync(resolved, "utf8").slice(0, 20000) };
				} catch { return { path, sizeBytes: null, content: null }; }
			});
		return {
			standingInstructions: reinject.standingInstructions,
			beadState,
			goalState,
			gitStatus,
			backgroundLanes,
			recentFiles,
			skills: extractInvokedSkills(messages),
			negativeState: {
				alreadyRead: fileOps.readFiles,
				alreadyTried: extractToolActions(messages),
				alreadyRuledOut: extractRuledOutLines(messages),
			},
		};
	};

	/**
	 * Hash of the auth material a summary call would use. Only the digest is kept:
	 * a rotated pin or changed base URL must invalidate a candidate, but the key
	 * must never reach a log, a session file or a report.
	 */
	const authFingerprintFor = async (
		ctx: ExtensionContext,
		model: NonNullable<ExtensionContext["model"]>,
	): Promise<string | null> => {
		try {
			const resolved = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (!resolved.ok) return null;
			return createHash("sha256")
				.update(
					JSON.stringify({
						provider: model.provider,
						id: model.id,
						baseUrl: resolved.baseUrl ?? (model as { baseUrl?: string }).baseUrl ?? "",
						apiKey: resolved.apiKey ?? "",
						headers: resolved.headers ?? {},
					}),
				)
				.digest("hex");
		} catch {
			return null;
		}
	};

	/** Config-generic summariser choice; no model name or family is special-cased here. */
	const summariserChoice = (
		ctx: ExtensionContext,
		estimatedRequestTokens: number,
		tierOverride?: SummariserTier,
	): ModelChoice | undefined => {
		const lane = ctx.model;
		if (!lane) return undefined;
		// Tiered agency lever (item 22): an explicit verdict tier wins; otherwise the
		// agency normal tier, then the hooks static tier. With neither enabled the
		// configured summariser mode is untouched (byte-identical to Phase 4).
		const tier: SummariserTier | undefined =
			tierOverride ?? (config.agency.enabled ? config.agency.normalTier : config.hooks.enabled ? config.hooks.summariserTier : undefined);
		const aux = config.summariser.aux;
		const auxModel = aux ? (ctx.modelRegistry.find(aux.provider, aux.model) ?? null) : null;
		const choice = chooseSummariserModel({
			laneModel: lane,
			laneThinkingLevel: ctx.thinkingLevel,
			mode: tier === "aux" ? "aux" : tier === "lane" ? "lane" : config.summariser.mode,
			auxModel,
			auxReasoning: (aux?.reasoning ?? undefined) as LaneThinkingLevel | undefined,
			estimatedRequestTokens,
			headroomTokens: config.summariser.windowHeadroomTokens,
		});
		if (choice.windowFallback) prepareAhead.recordWindowFallback(choice.reason ?? "aux window");
		return choice;
	};

	const summariserIdentity = (ctx: ExtensionContext, choice: ModelChoice): string =>
		`${ctx.model ? modelKeyOf(ctx.model, ctx.thinkingLevel) : "no-lane"}|${modelKeyOf(choice.model, choice.thinkingLevel)}`;

	const summaryDeps = (ctx: ExtensionContext): SummariserDeps => ({
		streamSimple: (model, context, options) =>
			ctx.modelRegistry.streamSimple(
				model,
				context,
				clampStreamOptions(options) as Parameters<typeof ctx.modelRegistry.streamSimple>[2],
			),
	});

	const estimateSummariserRequest = (prefix: CacheIdenticalPrefix, update: boolean): number =>
		estimateRequestTokens(buildSummaryMessages(prefix, historyInstruction({ update })));

	/**
	 * The exact LLM message list Pi would send. `llmMessages` is the boundary preview's
	 * converted list and is the cache-identical prefix. Older/partial harness shapes may
	 * expose only `contextMessages`; converting those is still the same content. When
	 * neither exists the caller degrades to Pi's own compact() rather than inventing a
	 * prefix it cannot prove was sent.
	 */
	const liveRequestMessages = (event: {
		context?: { llmMessages?: readonly Message[]; contextMessages?: readonly unknown[] };
	}): Message[] | null => {
		const preview = event.context as unknown as
			| { llmMessages?: readonly Message[]; contextMessages?: readonly unknown[] }
			| undefined;
		if (preview?.llmMessages) return [...preview.llmMessages];
		if (preview?.contextMessages) return convertToLlm(preview.contextMessages as never) as Message[];
		return null;
	};

	/** Build the synchronous checkpoint through the cache-identical request shape. */
	const summariseNow = async (
		ctx: ExtensionContext,
		preparation: CheckpointPreparation,
		liveMessages: readonly Message[],
		signal: AbortSignal | undefined,
		customInstructions?: string,
		tierOverride?: SummariserTier,
	) => {
		const prefix = snapshotPrefix(liveMessages);
		const estimate = Math.max(
			estimateSummariserRequest(prefix, false),
			estimateSummariserRequest(prefix, Boolean(preparation.previousSummary)),
		);
		const choice = summariserChoice(ctx, estimate, tierOverride);
		if (!choice) throw new Error("no summariser model is available");
		const augmented = augmentCustomInstructions({
			base: customInstructions,
			standard: config.standard.enabled,
			hooks: config.hooks,
			regionMessages: preparation.messagesToSummarize as readonly unknown[],
		});
		const deadline = withDeadline(signal, resolveSummariseBudget(config.hooks).deadlineMs);
		try {
			return await buildCheckpoint(summaryDeps(ctx), {
				prefix,
				preparation,
				model: choice.model,
				thinkingLevel: choice.thinkingLevel,
				signal: deadline.signal,
				customInstructions: augmented,
				standard: config.standard.enabled,
				promptVersion: promptVersionForStandard(),
				maxSummaryTokens: effectiveMaxSummaryTokens(),
				toolChoiceNone: config.summariser.toolChoiceNone,
			});
		} finally {
			deadline.cleanup();
		}
	};

	/** Take a valid candidate at the boundary, or discard it with a counted reason. */
	const takePreparedCandidate = async (
		ctx: ExtensionContext,
		liveMessages: readonly Message[],
		entries: Parameters<typeof prepareBoundaryCompaction>[0],
	): Promise<PreparedCandidate | undefined> => {
		const prefix = snapshotPrefix(liveMessages);
		const estimate = Math.max(estimateSummariserRequest(prefix, false), estimateSummariserRequest(prefix, true));
		const choice = summariserChoice(ctx, estimate);
		const identity = choice ? summariserIdentity(ctx, choice) : "no-model";
		const fingerprint = choice ? await authFingerprintFor(ctx, choice.model) : null;
		const result = prepareAhead.take({
			generation: sessionGeneration,
			modelKey: identity,
			promptVersion: promptVersionForStandard(),
			authFingerprint: fingerprint,
			entries,
			llmMessages: liveMessages,
			nowMs: Date.now(),
		});
		return result.kind === "spliced" ? result.candidate : undefined;
	};

	/**
	 * Start a background candidate inside the margin below the trigger. The summary is
	 * produced from a SNAPSHOT of the live request messages; the live transcript is
	 * never mutated and the lane's own abort signal is never passed to the background
	 * call (it aborts at the turn boundary, which would kill every candidate).
	 */
	const startPreparedCandidate = async (input: {
		ctx: ExtensionContext;
		liveMessages: readonly Message[];
		entries: Parameters<typeof prepareBoundaryCompaction>[0];
		preparation: CheckpointPreparation;
		turnIndex: number | undefined;
		percent: number;
		threshold: number;
		willContinue: boolean;
		completed: boolean;
		alreadyCompacting: boolean;
	}): Promise<void> => {
		const prefix = snapshotPrefix(input.liveMessages);
		const update = Boolean(input.preparation.previousSummary);
		const estimate = Math.max(estimateSummariserRequest(prefix, false), estimateSummariserRequest(prefix, update));
		const choice = summariserChoice(input.ctx, estimate);
		if (!choice) return;
		const fingerprint = await authFingerprintFor(input.ctx, choice.model);
		if (!fingerprint) return;
		const startedAt = Date.now();
		prepareAhead.maybePrepare({
			percent: input.percent,
			threshold: input.threshold,
			willContinue: input.willContinue,
			completed: input.completed,
			alreadyCompacting: input.alreadyCompacting,
			turnIndex: input.turnIndex,
			generation: sessionGeneration,
			modelKey: summariserIdentity(input.ctx, choice),
			promptVersion: promptVersionForStandard(),
			authFingerprint: fingerprint,
			nowMs: Date.now(),
			prefix,
			entries: [...input.entries],
			preparation: input.preparation,
			estimatedRequestTokens: estimate,
			produce: async (signal) => {
				const augmented = augmentCustomInstructions({
					standard: config.standard.enabled,
					hooks: config.hooks,
					regionMessages: input.preparation.messagesToSummarize as readonly unknown[],
				});
				const deadline = withDeadline(signal, resolveSummariseBudget(config.hooks).deadlineMs);
				let checkpoint;
				try {
					checkpoint = await buildCheckpoint(summaryDeps(input.ctx), {
						prefix,
						preparation: input.preparation,
						model: choice.model,
						thinkingLevel: choice.thinkingLevel,
						signal: deadline.signal,
						customInstructions: augmented,
						standard: config.standard.enabled,
						promptVersion: promptVersionForStandard(),
						maxSummaryTokens: effectiveMaxSummaryTokens(),
						toolChoiceNone: config.summariser.toolChoiceNone,
					});
				} finally {
					deadline.cleanup();
				}
				return {
					summary: checkpoint.summary,
					usage: checkpoint.usageTotals,
					rawUsage: checkpoint.usage,
					fileOps: checkpoint.details,
					calls: checkpoint.calls.length,
					durationMs: Date.now() - startedAt,
				};
			},
		});
	};

	/** Effective trigger, lowered when a configured aux window cannot hold the live prefix. */
	const triggerWindowCap = (
		model: ExtensionContext["model"],
		ctx?: ExtensionContext,
	): WindowCap | null => {
		const aux = config.summariser.aux;
		if (!ctx || config.summariser.mode !== "aux" || !aux || !model) return null;
		const auxModel = ctx.modelRegistry.find(aux.provider, aux.model);
		return capThresholdForWindow({
			configured: effectiveThreshold(config, model),
			laneWindow: model.contextWindow,
			summariserWindow: auxModel?.contextWindow ?? 0,
			headroomTokens: config.summariser.windowHeadroomTokens,
			minThreshold: MIN_THRESHOLD,
		});
	};

	// -----------------------------------------------------------------------
	// Phase 2: batched tool-result masking
	//
	// Every entry point below is a BOUNDARY the caller reached for another reason
	// (over the compaction trigger, or the run settling), never a per-turn hook.
	// The ledger records what actually happened so `detectPerTurnFiring` can prove
	// the batching held rather than assert it.
	// -----------------------------------------------------------------------

	interface MaskCandidate {
		plan: MaskPlan;
		spillDir: string;
		turnIndex: number | undefined;
	}

	/** Read the mask ledger back. Missing file = no batches; a torn last line is skipped. */
	const readMaskLedger = (): MaskApplication[] => {
		let raw: string;
		try {
			raw = readFileSync(MASK_LEDGER_FILE, "utf8");
		} catch {
			return [];
		}
		const out: MaskApplication[] = [];
		for (const line of raw.split("\n")) {
			if (line.trim().length === 0) continue;
			try {
				const parsed = JSON.parse(line) as MaskApplication;
				if (typeof parsed?.at === "number" && typeof parsed?.boundary === "string") out.push(parsed);
			} catch {
				// A partially written line is not evidence; skip it.
			}
		}
		return out;
	};

	const sessionIdOf = (ctx: ExtensionContext): string | undefined => {
		try {
			return ctx.sessionManager?.getSessionId?.() ?? undefined;
		} catch {
			return undefined;
		}
	};

	const recordMaskApplication = (ctx: ExtensionContext, application: Omit<MaskApplication, "session">): void => {
		try {
			mkdirSync(dirname(MASK_LEDGER_FILE), { recursive: true });
			appendFileSync(
				MASK_LEDGER_FILE,
				`${JSON.stringify({ ...application, session: sessionIdOf(ctx) })}\n`,
				"utf8",
			);
		} catch {
			// The ledger is evidence, never a reason to break a turn.
		}
	};

	/**
	 * Plan a masking batch over a projection. Returns undefined when masking is off,
	 * the plan is empty, or the planner throws - a curator fault must never break a
	 * turn, so every exit here is a decline rather than an error.
	 */
	const planMaskCandidate = (
		entries: readonly ProjectedSessionEntry[],
		isEditableTarget: ((id: string) => boolean) | undefined,
		turnIndex: number | undefined,
	): MaskCandidate | undefined => {
		const masking = config.masking;
		if (!masking.enabled) return undefined;
		const spillDir = resolveSpillDir(getAgentDir(), masking.spillDir);
		try {
			const plan = planMasking(entries, { spillDir, config: masking, isEditableTarget });
			if (plan.edits.length === 0) return undefined;
			return { plan, spillDir, turnIndex };
		} catch {
			return undefined;
		}
	};

	/**
	 * Apply a candidate as the WHOLE action (no summary follows). Clears the
	 * minimum-yield gate in both its forms, and records the batch in the ledger so the
	 * per-turn detector can see it.
	 */
	const applyMaskOnly = (
		ctx: ExtensionContext,
		candidate: MaskCandidate,
		entries: readonly ProjectedSessionEntry[],
		triggerTokens: number,
		currentTokens: number,
		boundary: MaskApplication["boundary"],
	): MaskPlan | undefined => {
		const masking = config.masking;
		const gate = evaluateMaskGate(
			candidate.plan,
			{ currentTokens, triggerTokens, summarising: false },
			masking,
		);
		if (!gate.apply) return undefined;
		// Spacing guard: PREVENTION for the per-turn shape, applied before any write so a
		// refused batch costs nothing. This is what stops a heavy lane whose single tool
		// output exceeds the protection window from masking on every turn.
		const spacing = allowMaskOnly(lastPrefixMove, candidate.turnIndex, masking);
		if (!spacing.allow) return undefined;
		if (config.shadow.enabled) {
			recordShadowProposal(ctx, {
				boundary,
				kind: "mask-only",
				turnIndex: candidate.turnIndex ?? null,
				tokensBefore: currentTokens,
				triggerTokens,
				contextWindow: ctx.getContextUsage()?.contextWindow ?? null,
				maskEdits: maskEditsOf(candidate.plan),
				estimatedTokensAfter: Math.max(0, currentTokens - candidate.plan.reclaimedTokens),
				failure: { enabled: true, ok: gate.apply, reason: gate.reason + "; spacing: " + spacing.reason, breakEvenTurns: gate.breakEvenTurns },
				extra: { spacingReason: spacing.reason, bustTokens: gate.bustTokens, requiredTokens: gate.requiredTokens, candidateSpillDir: candidate.spillDir, spillWritten: false },
			});
			return candidate.plan;
		}
		try {
			writeSpillFiles(candidate.plan, entries, candidate.spillDir);
		} catch {
			return undefined;
		}
		recordMaskApplication(ctx, {
			at: Date.now(),
			boundary,
			turnIndex: candidate.turnIndex,
			reclaimedTokens: candidate.plan.reclaimedTokens,
			edits: candidate.plan.edits.length,
			withCompaction: false,
		});
		for (const edit of candidate.plan.edits) {
			const entryIndex = entries.findIndex((entry) => entry.sourceEntry.id === edit.targetId);
			recordPhase5Edit({
				kind: "mask-stub",
				boundary,
				what: `tool result ${edit.toolName} replaced with stub (${edit.kind})`,
				why: `mask batch at ${boundary}; spill sha256 ${edit.sha256}`,
				before: entryIndex >= 0 ? entryTextOf(entries[entryIndex]!) : "",
				after: edit.content.map((block) => block.text).join(""),
				sourceMessageIndexes: entryIndex >= 0 ? [entryIndex] : [],
			});
		}
		lastPrefixMove = { turnIndex: candidate.turnIndex, boundary, withCompaction: false };
		return candidate.plan;
	};

	/**
	 * Apply a candidate ALONGSIDE a summary. Free of prefix cost - the summary moves
	 * the prefix anyway - so the gate only enforces clear_at_least. Masks the text the
	 * summariser reads (that call is uncached full-price input) and returns drafts only
	 * for the entries the compaction KEEPS.
	 */
	const applyMaskWithSummary = (
		ctx: ExtensionContext,
		candidate: MaskCandidate,
		entries: readonly ProjectedSessionEntry[],
		preparation: CompactionPreparation,
		triggerTokens: number,
		currentTokens: number,
	): { preparation: CompactionPreparation; drafts: ReturnType<typeof maskDrafts> } | undefined => {
		const masking = config.masking;
		const gate = evaluateMaskGate(
			candidate.plan,
			{ currentTokens, triggerTokens, summarising: true },
			masking,
		);
		if (!gate.apply) return undefined;
		if (config.shadow.enabled) {
			recordShadowProposal(ctx, {
				boundary: "turn_end",
				kind: "mask-only",
				turnIndex: candidate.turnIndex ?? null,
				tokensBefore: currentTokens,
				triggerTokens,
				firstKeptEntryId: preparation.firstKeptEntryId,
				isSplitTurn: preparation.isSplitTurn ?? null,
				maskEdits: maskEditsOf(candidate.plan),
				estimatedTokensAfter: Math.max(0, currentTokens - candidate.plan.reclaimedTokens),
				failure: { enabled: true, ok: gate.apply, reason: gate.reason, breakEvenTurns: gate.breakEvenTurns },
				extra: { withSummary: true, bustTokens: gate.bustTokens, requiredTokens: gate.requiredTokens, candidateSpillDir: candidate.spillDir, spillWritten: false },
			});
			return { preparation, drafts: maskDraftsAfter(candidate.plan, entries, preparation.firstKeptEntryId) };
		}
		try {
			writeSpillFiles(candidate.plan, entries, candidate.spillDir);
		} catch {
			return undefined;
		}
		const drafts = maskDraftsAfter(candidate.plan, entries, preparation.firstKeptEntryId);
		// Phase 3 NOTE: the cache-identical summary call reads the LIVE prefix unchanged.
		// Rewriting the summariser input would move that prefix and destroy the cache read
		// that makes the call affordable, so `maskSummariserInput` cannot apply on this
		// path. Kept-entry drafts still apply; the ledger records 0 summariser edits.
		const summariserMessages = preparation.messagesToSummarize;
		// `edits` counts DRAFTS EMITTED, not plan edits: a mask whose target the compaction
		// summarises away never reaches the model, so it is not a prefix move and must not
		// be recorded as one. Only drafts that survive the cut are context edits.
		recordMaskApplication(ctx, {
			at: Date.now(),
			boundary: "turn_end",
			turnIndex: candidate.turnIndex,
			reclaimedTokens: candidate.plan.reclaimedTokens,
			edits: drafts.length,
			summariserEdits: 0,
			withCompaction: true,
		});
		for (const draft of drafts) {
			const edit = candidate.plan.edits.find((candidateEdit) => candidateEdit.targetId === draft.targetId);
			if (!edit) continue;
			const entryIndex = entries.findIndex((entry) => entry.sourceEntry.id === draft.targetId);
			recordPhase5Edit({
				kind: "mask-stub",
				boundary: "turn_end",
				what: `kept tool result ${edit.toolName} replaced with stub (${edit.kind}) alongside summary`,
				why: `mask batch alongside summary; spill sha256 ${edit.sha256}`,
				before: entryIndex >= 0 ? entryTextOf(entries[entryIndex]!) : "",
				after: edit.content.map((block) => block.text).join(""),
				sourceMessageIndexes: entryIndex >= 0 ? [entryIndex] : [],
			});
		}
		lastPrefixMove = { turnIndex: candidate.turnIndex, boundary: "turn_end", withCompaction: true };
		return {
			preparation: { ...preparation, messagesToSummarize: summariserMessages } as CompactionPreparation,
			drafts,
		};
	};

	const thresholdFor = (model: ExtensionContext["model"], ctx?: ExtensionContext): number => {
		const cap = triggerWindowCap(model, ctx);
		return cap ? cap.threshold : effectiveThreshold(config, model);
	};

	/**
	 * Trigger tokens for one usage observation (Phase 4, item 17). Disabled:
	 * the plain percentage of the window, byte-identical to earlier phases.
	 * Enabled: `evaluateTrigger` — min(percentage, absolute cap) with the
	 * overhead-aware floor, judged on provider-reported tokens.
	 */
	const triggerTokensForUsage = (
		ctx: ExtensionContext,
		usage: { tokens: number; contextWindow: number },
		currentTokens: number = usage.tokens,
	): number => {
		const percent = thresholdFor(ctx.model, ctx);
		if (!config.trigger.enabled) return usage.contextWindow * (percent / 100);
		return evaluateTrigger({
			percent,
			contextWindow: usage.contextWindow,
			providerTokens: usage.tokens,
			currentTokens,
			absoluteCapTokens: config.trigger.absoluteCapTokens,
			overheadTokens: config.trigger.overheadTokens,
			minBodyTokens: config.trigger.minBodyTokens,
			prefixTokens: config.trigger.overheadTokens > 0 ? config.trigger.overheadTokens : undefined,
			minGrowthTokens: config.trigger.minGrowthTokens,
			requireProviderUsage: config.trigger.requireProviderUsage,
		}).triggerTokens;
	};

	/**
	 * Resolve the model + effort Pi's compact() should summarise with.
	 *
	 * Unconfigured (the default) returns the session pair untouched, so the
	 * summarisation path is byte-identical to before this setting existed.
	 * A configured model is looked up in the registry; an unknown one throws
	 * naming the configured value — never a silent fallback to the session
	 * model, which would hide the typo behind the very token-cap failure the
	 * setting exists to fix.
	 */
	const resolveSummarizer = (
		ctx: ExtensionContext,
	): {
		model: NonNullable<ExtensionContext["model"]>;
		thinkingLevel: ExtensionContext["thinkingLevel"];
		/** Pinned output budget: the summarizer model's own maxTokens, or a smaller configured cap. */
		maxTokens: number;
	} => {
		const sessionModel = ctx.model!;
		const override = effectiveSummarizer(config, sessionModel);
		if (override.model === undefined && override.thinking === undefined && override.maxTokens === undefined) {
			return { model: sessionModel, thinkingLevel: ctx.thinkingLevel, maxTokens: sessionModel.maxTokens };
		}
		let model = sessionModel;
		const configuredModel: string | undefined = override.model ?? undefined;
		if (configuredModel !== undefined) {
			const slash = configuredModel.indexOf("/");
			const byIdProvider = slash > 0
				? undefined
				: ctx.modelRegistry?.find?.(sessionModel.provider, configuredModel);
			const found = slash > 0
				? ctx.modelRegistry?.find?.(configuredModel.slice(0, slash), configuredModel.slice(slash + 1))
				: (byIdProvider ??
					(() => {
						const matches = (ctx.modelRegistry?.getAll?.() ?? []).filter(
							(candidate) => candidate.id === configuredModel,
						);
						return matches.length === 1 ? matches[0] : undefined;
					})());
			if (!found) {
				throw new Error(
					`Configured summarizer model "${configuredModel}" was not found in the model registry (session model ${sessionModel.provider}/${sessionModel.id}). Fix or remove "summarizer.model" in pi-auto-compact.json.`,
				);
			}
			model = found;
		}
		return {
			model,
			thinkingLevel: override.thinking ?? ctx.thinkingLevel,
			// The SUMMARIZER model's own cap by default; a configured budget may
			// only shrink it, never exceed it (swarm-4sto8).
			maxTokens: Math.max(1, Math.min(override.maxTokens ?? model.maxTokens, model.maxTokens)),
		};
	};

	/**
	 * Pin the output budget on the options Pi's compact() hands streamSimple.
	 * Only the configured-summarizer path wraps its streamSimple this way; the
	 * unconfigured paths pass options through untouched (legacy byte-identical).
	 * A budget Pi already set smaller is kept — ours is a ceiling, not a floor.
	 */
	type StreamSimple = ExtensionContext["modelRegistry"]["streamSimple"];
	const withSummarizerBudget = (maxTokens: number, stream: StreamSimple): StreamSimple =>
		(model, context, options) => {
			const current = (options as { maxTokens?: unknown } | undefined)?.maxTokens;
			const pinned =
				typeof current === "number" && Number.isFinite(current) ? Math.min(current, maxTokens) : maxTokens;
			return stream(model, context, {
				...options,
				maxTokens: Math.max(1, pinned),
			} as Parameters<StreamSimple>[2]);
		};

	const rememberManaged = (key: string, reserveTokens: number): void => {
		config.alignedReserveTokens = { ...config.alignedReserveTokens, [key]: reserveTokens };
		writeConfig({ alignedReserveTokens: config.alignedReserveTokens });
	};

	const forgetManaged = (key: string): void => {
		const { [key]: _dropped, ...rest } = config.alignedReserveTokens;
		config.alignedReserveTokens = rest;
		writeConfig({ alignedReserveTokens: rest });
	};

	/**
	 * Point Pi's own built-in compaction threshold in `settings.json` at the
	 * configured percentage for one model, by writing a `compaction.modelOverrides`
	 * reserve: Pi compacts whenever projected tokens exceed `contextWindow - reserveTokens`.
	 *
	 * A reserve we did not write belongs to the user and is never touched.
	 */
	const syncPiThreshold = (
		model: ExtensionContext["model"],
	): "unchanged" | "aligned" | "owned-by-user" => {
		const key = modelKey(model);
		const contextWindow = model?.contextWindow ?? 0;
		if (!key || contextWindow <= 0) return "unchanged";
		const compaction = readPiCompaction(pi);
		const current = compaction?.modelOverrides?.[key]?.reserveTokens;
		const managed = config.alignedReserveTokens[key];
		if (
			current === undefined &&
			managed === undefined &&
			compaction?.reserveTokens !== undefined
		) {
			// The user set a compaction budget of their own; a per-model entry would silently beat it.
			return "owned-by-user";
		}
		if (current !== undefined && current !== managed) {
			// The value is not the one we wrote, so the user configured it.
			if (managed !== undefined) forgetManaged(key);
			return "owned-by-user";
		}
		const threshold = thresholdFor(model);
		const reserveTokens = Math.max(
			0,
			Math.round(contextWindow * (1 - threshold / 100)),
		);
		if (current === reserveTokens) return "unchanged";
		updateJsonFile(SETTINGS_FILE, (file) => {
			const block = { ...((file.compaction ?? {}) as Record<string, unknown>) };
			const overrides = { ...((block.modelOverrides ?? {}) as Record<string, unknown>) };
			overrides[key] = { ...(overrides[key] as object), reserveTokens };
			return { ...file, compaction: { ...block, modelOverrides: overrides } };
		});
		rememberManaged(key, reserveTokens);
		return "aligned";
	};

	/** Drop every compaction reserve this extension wrote; returns whether Pi's file changed. */
	const clearPiAlignment = (): boolean => {
		const managed = Object.entries(config.alignedReserveTokens);
		if (managed.length === 0) return false;
		let changed = false;
		updateJsonFile(SETTINGS_FILE, (file) => {
			const next = { ...file };
			const block = { ...((file.compaction ?? {}) as Record<string, unknown>) };
			const overrides = { ...((block.modelOverrides ?? {}) as Record<string, unknown>) };
			for (const [key, reserveTokens] of managed) {
				const override = overrides[key] as Record<string, unknown> | undefined;
				// Leave a reserve the user has since changed alone.
				if (override?.reserveTokens !== reserveTokens) continue;
				const { reserveTokens: _dropped, ...remaining } = override;
				if (Object.keys(remaining).length > 0) overrides[key] = remaining;
				else delete overrides[key];
				changed = true;
			}
			if (Object.keys(overrides).length > 0) block.modelOverrides = overrides;
			else delete block.modelOverrides;
			if (Object.keys(block).length === 0) delete next.compaction;
			else next.compaction = block;
			return next;
		});
		config.alignedReserveTokens = {};
		writeConfig({ alignedReserveTokens: {} });
		return changed;
	};

	/** Keep Pi's threshold aligned, telling the user only when Pi's file actually changed. */
	const refreshAlignment = (
		ctx: ExtensionContext,
		model: ExtensionContext["model"] = ctx.model,
	): void => {
		config = loadConfig(config);
		if (!config.alignPiThreshold) return;
		try {
			if (syncPiThreshold(model) !== "aligned") return;
		} catch {
			// Never turn a settings write problem into an extension error at session start.
			notifySafe(ctx, "Could not align pi's compaction threshold", "error");
			return;
		}
		notifySafe(
			ctx,
			`Pi compaction aligned to ${thresholdFor(model)}% for ${modelKey(model)} — run /reload to apply.`,
			"info",
		);
	};

	/** One-line description of where Pi's own compaction currently kicks in. */
	const describePiTrigger = (ctx: ExtensionContext): string | undefined => {
		const compaction = readPiCompaction(pi);
		if (compaction?.enabled === false) {
			return "Pi built-in auto-compaction: disabled";
		}
		const key = modelKey(ctx.model);
		const modelWindow = ctx.model?.contextWindow ?? 0;
		const contextWindow =
			modelWindow > 0 ? modelWindow : (ctx.getContextUsage()?.contextWindow ?? 0);
		if (!key || contextWindow <= 0) return undefined;
		const current = compaction?.modelOverrides?.[key]?.reserveTokens;
		const owned = current !== undefined && current === config.alignedReserveTokens[key];
		const origin =
			current === undefined && compaction?.reserveTokens === undefined
				? "pi default"
				: owned
					? "set by pi-auto-compact"
					: "your settings";
		return `Pi built-in compaction triggers at ${piTriggerPercent(compaction, key, contextWindow).toFixed(0)}% (reserveTokens ${piReserveTokens(compaction, key)}, ${origin}); extension threshold ${thresholdFor(ctx.model, ctx)}%`;
	};

	/**
	 * Run ctx.compact() and wait for it to settle. ctx.compact() is fire-and-forget,
	 * so completion is observed through its onComplete/onError callbacks (Pi invokes
	 * exactly one). Resolves to the failure, or null on success. All UI access is
	 * guarded: if the session was replaced mid-compaction (gen mismatch) the old
	 * session's status bar is left alone.
	 */
	const compactAndWait = (
		ctx: ExtensionContext,
		gen: number,
	): Promise<Error | null> =>
		new Promise<Error | null>((resolve) => {
			try {
				ctx.compact({
					onComplete: () => {
						if (gen === sessionGeneration) setStatusOnce(ctx, undefined);
						resolve(null);
					},
					onError: (error) => {
						if (gen === sessionGeneration && !isSoftCompactionError(error)) {
							setStatusOnce(ctx, "compact failed", "error");
						}
						resolve(error);
					},
				});
			} catch (error) {
				resolve(error instanceof Error ? error : new Error(String(error)));
			}
		});

	pi.on("session_start", (_event, ctx) => {
		prepareAhead.resetSession();
		curatorBreaker.resetSession();
		agencyMeter.resetSession();
		sessionGeneration++;
		lastStatus = undefined;
		setStatus(ctx, undefined);
		refreshAlignment(ctx);
	});

	pi.on("session_shutdown", () => {
		prepareAhead.destroy();
		curatorBreaker.resetSession();
		sessionGeneration++;
	});

	pi.on("model_select", (event, ctx) => {
		refreshAlignment(ctx, event.model);
	});

	pi.on("session_compact", (_event, ctx) => {
		config = loadConfig(config);
		const usage = getValidUsage(ctx);
		if (usage) observeProviderTokens(usage.tokens, []);
		// Post-compact hook (item 21): reset per-session counters and, when configured,
		// re-inject authoritative standing state. SessionCompactEvent carries no result
		// channel (types.d.ts:1157 area), so sendMessage is the only delivery path.
		const plan = postCompactPlan(config.hooks);
		if (plan.resetCounters) agencyMeter.resetSession();
		if (plan.reinjectAuthoritative) {
			try {
				const send = (pi as unknown as { sendMessage?: (message: unknown, options?: unknown) => unknown }).sendMessage;
				if (typeof send === "function" && config.reinject.standingInstructions.length > 0) {
					send.call(pi, { customType: "pi-auto-compact/authoritative-state", content: config.reinject.standingInstructions.join("\n"), display: false, details: { agency: agencyMeter.describe() } }, { deliverAs: "nextTurn" });
				}
			} catch { /* a post-compact hook must never break the compaction that just succeeded */ }
		}
		setStatusOnce(ctx, undefined);
	});

	// Plan-time hook (item 21): session_before_tree may legally override custom
	// instructions (types.d.ts:1161). Augmentation appends only; replaceInstructions
	// is never set, so the caller's scheme cannot break.
	pi.on("session_before_tree", (event, ctx) => {
		config = loadConfig(config);
		if (!config.hooks.enabled || !config.hooks.planAugment) return;
		const augmented = augmentTreeInstructions(event.preparation.customInstructions, config.hooks);
		if (augmented === event.preparation.customInstructions) return;
		return { customInstructions: augmented };
	});

	pi.registerCommand("compact-threshold", {
		description: `Show or set compaction percentages (usage: /compact-threshold [global%] | model <key-or-pattern> <percent|reset> | align on|off | summarizer <provider/model> [thinking]|reset | reset)`,
		getArgumentCompletions: (argumentPrefix) => {
			const query = argumentPrefix.trimStart().toLowerCase().replace(/\s+/g, " ");
			const matches = COMMAND_COMPLETIONS.filter((item) =>
				item.value.startsWith(query),
			);
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			// Hot reload first: the value may have changed in another session.
			config = loadConfig(config);
			const [head, tail, extra] = args.trim().split(/\s+/);
			const input = head?.toLowerCase() ?? "";

			if (input === "model") {
				const key = tail;
				const action = extra?.toLowerCase();
				if (!key || !action) {
					ctx.ui.notify(`Usage: /compact-threshold model <key-or-pattern> <${MIN_THRESHOLD}-${MAX_THRESHOLD - 1}|reset>`, "warning");
					return;
				}
				if (action === "reset") {
					const { [key]: _removed, ...rest } = config.modelThresholds;
					config.modelThresholds = rest;
					writeConfig({ modelThresholds: rest });
					config = loadConfig({ ...config, modelThresholds: rest });
					ctx.ui.notify(`Model threshold rule cleared for ${key}`, "info");
					refreshAlignment(ctx);
					return;
				}
				const value = Number(action.replace(/%$/, ""));
				if (!validThreshold(value)) {
					ctx.ui.notify(`Usage: /compact-threshold model <key-or-pattern> <${MIN_THRESHOLD}-${MAX_THRESHOLD - 1}|reset>`, "warning");
					return;
				}
				config.modelThresholds = { ...config.modelThresholds, [key]: value };
				writeConfig({ modelThresholds: config.modelThresholds });
				config = loadConfig({ ...config, modelThresholds: config.modelThresholds });
				ctx.ui.notify(`Threshold rule ${key} set to ${value}%`, "info");
				refreshAlignment(ctx);
				return;
			}

			if (input === "align") {
				const on = tail?.toLowerCase() === "on";
				const off = tail?.toLowerCase() === "off";
				if (!on && !off) {
					ctx.ui.notify("Usage: /compact-threshold align on|off", "warning");
					return;
				}
				config.alignPiThreshold = on;
				try {
					writeConfig({ alignPiThreshold: on });
					if (off) {
						const changed = clearPiAlignment();
						ctx.ui.notify(
							changed
								? "Pi's built-in compaction back to its own threshold — run /reload to apply"
								: "Pi's built-in compaction back to its own threshold",
							"info",
						);
					} else {
						const result = syncPiThreshold(ctx.model);
						ctx.ui.notify(
							result === "aligned"
								? `Pi's built-in compaction now follows ${thresholdFor(ctx.model, ctx)}% for ${modelKey(ctx.model) ?? "the current model"} — run /reload to apply`
								: result === "owned-by-user"
									? "Pi already has a compaction budget for this model; leaving it alone"
									: "Pi's built-in compaction follows the threshold (nothing to write)",
							result === "owned-by-user" ? "warning" : "info",
						);
					}
				} catch {
					ctx.ui.notify("Could not save the compaction alignment", "error");
					return;
				}
				lastStatus = undefined;
				return;
			}

			if (input === "summarizer") {
				if (!tail) {
					const override = effectiveSummarizer(config, ctx.model);
					const blurb =
						override.model === undefined && override.thinking === undefined
							? "session model at session thinking (unconfigured)"
							: `${override.model ?? `${modelKey(ctx.model) ?? "session model"} (configured thinking only)`} at ${override.thinking ?? "session thinking"}`;
					ctx.ui.notify(`Summarizer for ${modelKey(ctx.model) ?? "current model"}: ${blurb}`, "info");
					return;
				}
				if (tail.toLowerCase() === "reset") {
					config.summarizer = {};
					writeConfig({ summarizer: config.summarizer });
					config = loadConfig(config);
					ctx.ui.notify("Summarizer cleared — summaries use the session model again", "info");
					return;
				}
				if (extra !== undefined && !validSummarizerThinking(extra.toLowerCase())) {
					ctx.ui.notify(`Usage: /compact-threshold summarizer <provider/model> [${SUMMARIZER_THINKING_LEVELS.join("|")}] | reset`, "warning");
					return;
				}
				const next: SummarizerConfig = { model: tail };
				if (extra !== undefined) next.thinking = extra.toLowerCase() as SummarizerThinking;
				config.summarizer = next;
				writeConfig({ summarizer: next });
				config = loadConfig(config);
				ctx.ui.notify(`Summarizer set to ${tail}${next.thinking ? ` at ${next.thinking}` : ""}`, "info");
				return;
			}

			if (!head) {
				const lines = [
					`Auto-compaction threshold: ${thresholdFor(ctx.model, ctx)}% for ${modelKey(ctx.model) ?? "current model"} (before prompts & after tool batches)`,
					`Global fallback: ${config.threshold}%`,
					`Configured model rules: ${Object.keys(config.modelThresholds).length}`,
					describePiTrigger(ctx) ?? "Pi built-in compaction: model context window unknown",
				];
				if (config.alignPiThreshold) {
					lines.push("Pi threshold alignment: on");
				}
				const summarizerOverride = effectiveSummarizer(config, ctx.model);
				if (summarizerOverride.model !== undefined || summarizerOverride.thinking !== undefined) {
					lines.push(
						`Summarizer: ${summarizerOverride.model ?? `${modelKey(ctx.model) ?? "session model"} (configured thinking only)`} at ${summarizerOverride.thinking ?? "session thinking"}`,
					);
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (input === "reset") {
				try {
					const changed = clearPiAlignment();
					rmSync(CONFIG_FILE, { force: true });
					config = defaultConfig();
					lastStatus = undefined;
					ctx.ui.notify(
						changed
							? `Auto-compaction threshold reset to ${config.threshold}% — run /reload to apply Pi settings`
							: `Auto-compaction threshold reset to ${config.threshold}%`,
						"info",
					);
				} catch {
					ctx.ui.notify(
						"Could not reset auto-compaction threshold",
						"error",
					);
				}
				return;
			}

			const value = Number(head.replace(/%$/, ""));
			if (
				!Number.isFinite(value) ||
				value < MIN_THRESHOLD ||
				value >= MAX_THRESHOLD
			) {
				ctx.ui.notify(
					`Usage: /compact-threshold [${MIN_THRESHOLD}-${MAX_THRESHOLD - 1}] | align on|off | reset`,
					"warning",
				);
				return;
			}

			try {
				// Persist first, then update memory, so a failed save never desyncs the two.
				writeConfig({ threshold: value });
				config = loadConfig({ ...config, threshold: value });
				lastStatus = undefined;
			} catch {
				ctx.ui.notify("Could not save auto-compaction threshold", "error");
				return;
			}
			ctx.ui.notify(
				`Global fallback threshold set to ${config.threshold}%`,
				"info",
			);
			refreshAlignment(ctx);
		},
	});

	// Mid-run actionable boundary: when context exceeds the threshold and the run
	// will continue into another model request (e.g. tool results or pending queued
	// messages), summarize earlier turns via a CompactionEntryDraft so Pi rebuilds
	// context and continues seamlessly without aborting the run.
	pi.on("turn_end", async (event, ctx) => {
		config = loadConfig(config);
		const usage = getValidUsage(ctx);
		if (!usage) {
			setStatusOnce(ctx, undefined);
			return;
		}
		const percent = (usage.tokens / usage.contextWindow) * 100;
		const threshold = thresholdFor(ctx.model, ctx);
		const liveMessages = liveRequestMessages(event);
		const outcome = event.outcome ?? "completed";
		const willContinue =
			(event.toolResults?.length ?? 0) > 0 ||
			(event.context?.pendingMessages?.length ?? 0) > 0 ||
			Boolean(event.continue);
		const alreadyCompacting =
			Array.isArray(event.entries) &&
			event.entries.some((entry) => entry.type === "compaction");

		const triggerTokens = triggerTokensForUsage(ctx, usage);
		const overTrigger = usage.tokens >= triggerTokens;
		observeProviderTokens(usage.tokens, contextConsumers(liveMessages ?? event.context?.contextEntries?.flatMap((entry) => entry.messages) ?? []));

		if (!overTrigger) {
			// ---- Phase 3: prepare the NEXT summary inside the margin below the trigger ----
			// This is a read-only boundary: the candidate is produced from a COPY of the
			// request and nothing is written to the session or the live prefix. At the
			// trigger it is spliced only if every validity check still passes.
			const margin = Math.max(0, config.prepareAhead.marginPercent);
			if (
				config.prepareAhead.enabled &&
				!config.shadow.enabled &&
				margin > 0 &&
				willContinue &&
				outcome === "completed" &&
				!alreadyCompacting &&
				ctx.model &&
				event.context?.contextEntries &&
				liveMessages &&
				usage.tokens >= triggerTokens - (margin / 100) * usage.contextWindow
			) {
				const key = modelKey(ctx.model) ?? "";
				const compaction = readPiCompaction(pi);
				const isPersistedEntry = (id: string) => ctx.sessionManager.getEntry(id) !== undefined;
				const preparation = prepareBoundaryCompaction(
					event.context.contextEntries,
					{
						enabled: true,
						reserveTokens: piReserveTokens(compaction, key),
						keepRecentTokens: piKeepRecentTokens(compaction, key),
					},
					usage.tokens,
					isPersistedEntry,
				);
				if (preparation) {
					await startPreparedCandidate({
						ctx,
						liveMessages: liveMessages,
						entries: event.context.contextEntries,
						preparation,
						turnIndex: event.turnIndex,
						percent,
						threshold,
						willContinue,
						completed: true,
						alreadyCompacting: false,
					});
				}
			}
			setStatusOnce(ctx, config.prepareAhead.enabled ? prepareAhead.describe() : undefined);
			return;
		}

		if (alreadyCompacting) {
			setStatusOnce(ctx, undefined);
			return;
		}
		if (!willContinue || outcome !== "completed") {
			// Pi's own status bar already shows usage/window; only add the actionable hint.
			setStatusOnce(ctx, "compact before next prompt", "warning");
			return;
		}
		if (!ctx.model || !ctx.modelRegistry?.streamSimple || !event.context?.contextEntries) {
			setStatusOnce(ctx, "compact before next prompt", "warning");
			return;
		}

		const key = modelKey(ctx.model) ?? "";
		const compaction = readPiCompaction(pi);
		const isPersistedEntry = ctx.sessionManager?.getEntry
			? (id: string) => ctx.sessionManager.getEntry(id) !== undefined
			: undefined;
		// ---- Phase 3: decide a prepared candidate BEFORE any other boundary action ----
		// One pure computation, reused by the mask and summary paths below. A candidate
		// is spliced only here, at a real compaction boundary, never from the margin hook.
		const preparation = prepareBoundaryCompaction(
			event.context.contextEntries,
			{
				enabled: true,
				reserveTokens: piReserveTokens(compaction, key),
				keepRecentTokens: piKeepRecentTokens(compaction, key),
			},
			usage.tokens,
			isPersistedEntry,
		);
		const spliced =
			!config.shadow.enabled &&
			config.prepareAhead.enabled && preparation && liveMessages
				? await takePreparedCandidate(ctx, liveMessages, event.context.contextEntries)
				: undefined;
		const splicedVerdict = spliced && config.failure.enabled
			? evaluateShrink({ tokensBefore: usage.tokens, summaryText: spliced.summary, minShrinkTokens: config.failure.minShrinkTokens, maxResultTokens: config.failure.maxResultTokens })
			: undefined;
		let splicedGate: GateVerdict | undefined;
		if (spliced && config.gate.enabled) {
			const assembled = withExactness(
				{
					summary: spliced.summary,
					firstKeptEntryId: spliced.firstKeptEntryId,
					tokensBefore: spliced.tokensBefore,
					usage: spliced.rawUsage as CompactedCheckpoint["usage"],
					details: spliced.fileOps,
				} as CompactedCheckpoint,
				{ messages: spliced.regionMessages, firstKeptEntryId: spliced.firstKeptEntryId, ctx, exactness: config.exactness },
			);
			splicedGate = evaluateGate({
				summaryText: assembled.summary,
				modelSummaryText: spliced.summary,
				regionMessages: spliced.regionMessages,
				tokensBefore: usage.tokens,
				config: config.gate,
				requiredSections: requiredSectionsForGate(),
			});
			recordPhase5Edit({
				kind: "acceptance-gate",
				boundary: "turn_end:spliced",
				what: "prepared candidate acceptance verdict",
				why: splicedGate.reason,
				before: spliced.summary,
				after: assembled.summary,
			});
		}
		if (splicedVerdict && !splicedVerdict.ok) {
			recordCuratorFailure({ failureClass: splicedVerdict.inflated ? "inflated-result" : "no-progress", detail: splicedVerdict.reason, consumers: contextConsumers((liveMessages ?? spliced?.regionMessages ?? []) as readonly unknown[]) });
			notifySafe(ctx, "Prepared summary aborted: " + splicedVerdict.reason + ". Making a fresh summary.", "warning");
		} else if (splicedGate && !splicedGate.accepted) {
			notifySafe(ctx, "Prepared summary rejected by acceptance gate: " + splicedGate.reason + ". Making a fresh summary.", "warning");
		} else if (spliced) {
			const base: CompactedCheckpoint = {
				summary: spliced.summary,
				firstKeptEntryId: spliced.firstKeptEntryId,
				tokensBefore: spliced.tokensBefore,
				usage: spliced.rawUsage as CompactedCheckpoint["usage"],
				details: spliced.fileOps,
			};
			let checkpoint = withExactness(base, {
				messages: spliced.regionMessages,
				firstKeptEntryId: spliced.firstKeptEntryId,
				ctx,
				exactness: config.exactness,
			});
			if (config.reinject.enabled) {
				checkpoint = withReinjection(checkpoint, { ctx, snapshot: liveReinjectSnapshot(ctx, liveMessages ?? spliced.regionMessages, spliced.fileOps), reinject: config.reinject });
			}
			if (config.shadow.enabled) {
				recordShadowProposal(ctx, {
					boundary: "turn_end:spliced",
					kind: "compaction",
					tokensBefore: usage.tokens,
					triggerTokens,
					contextWindow: usage.contextWindow,
					firstKeptEntryId: checkpoint.firstKeptEntryId,
					isSplitTurn: preparation?.isSplitTurn ?? null,
					attemptKey: "turn_end:spliced:" + spliced.firstKeptEntryId,
					summary: checkpoint.summary,
					modelSummaryText: spliced.summary,
					regionMessages: spliced.regionMessages,
					estimatedTokensAfter: (checkpoint as { estimatedTokensAfter?: number }).estimatedTokensAfter ?? null,
					usage: checkpoint.usage ?? null,
					gate: gateRecordOf(splicedGate),
					failure: failureRecordOf(splicedVerdict),
					agency: { enabled: config.agency.enabled, tier: null },
					extra: { spliced: true, durationMs: spliced.durationMs },
				});
				setStatusOnce(ctx, "shadow · spliced proposal logged · context " + percent.toFixed(0) + "%", "info");
				return;
			}
			noteCompactionSuccess(usage.tokens);
			setStatusOnce(
				ctx,
				`prepared summary spliced · ${spliced.durationMs}ms early · context ${percent.toFixed(0)}%`,
				"info",
			);
			return {
				entries: [
					...(event.entries ?? []),
					{
						type: "compaction" as const,
						summary: checkpoint.summary,
						firstKeptEntryId: checkpoint.firstKeptEntryId,
						details: checkpoint.details,
						usage: checkpoint.usage,
					},
				],
			};
		}

		// ---- Phase 2: mask first, summarise only if still over the trigger ----
		// This is a BOUNDARY, not a per-turn hook: this block runs only when the context
		// is ALREADY over the caller's compaction trigger and the run will continue. A
		// mask batch that is the whole action must clear the minimum-yield gate
		// (clear_at_least + runway + measured payback); a batch taken WITH a summary is
		// free, because the summary moves the prefix anyway.
		const candidate = planMaskCandidate(event.context.contextEntries, isPersistedEntry, event.turnIndex);
		if (candidate) {
			const masked = applyMaskOnly(ctx, candidate, event.context.contextEntries, triggerTokens, usage.tokens, "turn_end");
			if (masked) {
				if (config.shadow.enabled) {
					setStatusOnce(ctx, "shadow \u00b7 mask proposal logged \u00b7 " + masked.edits.length + " results", "info");
					return;
				}
				setStatusOnce(
					ctx,
					`masked ${masked.edits.length} tool results · ~${masked.reclaimedTokens} tokens · context ${((usage.tokens - masked.reclaimedTokens) / usage.contextWindow * 100).toFixed(0)}%`,
					"info",
				);
				return { entries: [...(event.entries ?? []), ...maskDrafts(masked)] };
			}
		}

		if (!preparation) {
			setStatusOnce(
				ctx,
				`context ${percent.toFixed(0)}% · nothing earlier to compact yet`,
				"warning",
			);
			return;
		}

		// The summary call itself is uncached, full-price input, so shrinking what it
		// reads is a direct saving. The drafts covered here are for the entries the
		// compaction KEEPS; masking one it summarises away would be a session write with
		// no effect on the next request.
		const withSummary = candidate
			? applyMaskWithSummary(ctx, candidate, event.context.contextEntries, preparation, triggerTokens, usage.tokens)
			: undefined;
		const effectivePreparation = withSummary?.preparation ?? preparation;
		const summarisedMessages: readonly unknown[] = [
			...(effectivePreparation.messagesToSummarize as readonly unknown[]),
			...(effectivePreparation.turnPrefixMessages as readonly unknown[]),
		];

		const gen = sessionGeneration;
		// Capture signal before awaiting: Pi's ctx.signal getter throws if the session reloads/disposes mid-flight.
		const signal = ctx.signal;
		const timing = classifyCompactionTiming({ currentTokens: usage.tokens, triggerTokens, contextWindow: usage.contextWindow, completed: outcome === "completed", willContinue });
		if (config.trigger.enabled && timing.timing === "defer") {
			setStatusOnce(ctx, "compact before next prompt", "warning");
			return;
		}
		let agencyTier: SummariserTier | undefined;
		if (config.agency.enabled) {
			const errorCount = extractMessageLines(summarisedMessages as readonly unknown[]).filter((line) => /error|failed|exception/i.test(line)).length;
			const agencyVerdict = agencyMeter.observe(
				evaluateAgency({
					tokens: usage.tokens,
					triggerTokens,
					contextWindow: usage.contextWindow,
					timing: timing.timing,
					atTaskBoundary: timing.timing === "task-boundary",
					midDerivation: outcome !== "completed",
					stuck: errorCount >= 3 || curatorBreaker.state().consecutiveNoProgress >= 2,
					config: config.agency,
				}),
			);
			agencyTier = agencyVerdict.tier;
			if (agencyVerdict.action === "suppress") {
				setStatusOnce(ctx, "compact deferred by agency rubric", "warning");
				notifySafe(ctx, "Auto-compact suppressed by tiered agency: " + agencyVerdict.reason + ".", "warning");
				return;
			}
		}
		const attemptKey = "turn_end:" + sessionGeneration + ":" + String(event.turnIndex ?? "unknown") + ":" + preparation.firstKeptEntryId;
		if (config.failure.enabled) {
			const gate = breakerAllowsAttempt();
			if (!gate.allowed) {
				setStatusOnce(ctx, "thrash breaker open", "error");
				notifySafe(ctx, "Auto-compact paused: " + gate.reason + ". Continuing uncompacted.", "warning");
				return;
			}
			if (!curatorBreaker.claimAttemptKey(attemptKey)) {
				setStatusOnce(ctx, "duplicate compaction attempt ignored", "warning");
				return;
			}
		}
		setStatusOnce(
			ctx,
			`context ${percent.toFixed(0)}% · compacting before next turn`,
			"warning",
		);
		let turnDeadline: ReturnType<typeof withDeadline> | undefined;
		try {
			// swarm-rk68 ⊕ swarm-c6v4.5: a configured summarizer must be the model
			// that summarises. summariseNow takes no explicit model/thinking pair
			// (its model is the c6v4.5 lane/aux summariserChoice), so the configured
			// pair routes through compact() exactly as rk68 did, and an unknown
			// configured model throws here into the catch below (warn + continue).
			// Unconfigured keeps the c6v4.5 shape exactly: live summariseNow, else
			// compact() with the session model/thinking.
			const summarizerOverride = effectiveSummarizer(config, ctx.model);
			const summarizerConfigured =
				summarizerOverride.model !== undefined ||
				summarizerOverride.thinking !== undefined ||
				summarizerOverride.maxTokens !== undefined;
			const summarizer = summarizerConfigured ? resolveSummarizer(ctx) : undefined;
			writePreCompactArchive(ctx, summarisedMessages, "turn_end", attemptKey);
			const turnCustomInstructions = augmentCustomInstructions({ base: undefined, standard: config.standard.enabled, hooks: config.hooks, regionMessages: summarisedMessages });
			turnDeadline = withDeadline(signal, resolveSummariseBudget(config.hooks).deadlineMs);
			const produceOnce = async (): Promise<CompactedCheckpoint> => summarizer
				? await compact(
						effectivePreparation,
						summarizer.model,
						undefined,
						undefined,
						turnCustomInstructions,
						turnDeadline!.signal,
						summarizer.thinkingLevel,
						withSummarizerBudget(summarizer.maxTokens, (model, context, options) =>
							ctx.modelRegistry.streamSimple(
								model,
								context,
								clampStreamOptions(options) as Parameters<typeof ctx.modelRegistry.streamSimple>[2],
							),
						),
						undefined,
						readPiRetryPolicy(pi),
				)
				: liveMessages
					? await summariseNow(
							ctx,
							effectivePreparation as CheckpointPreparation,
							liveMessages,
							signal,
							undefined,
							agencyTier,
					)
					: await compact(
							effectivePreparation,
							ctx.model!,
							undefined,
							undefined,
							turnCustomInstructions,
							turnDeadline!.signal,
							ctx.thinkingLevel,
							(model, context, options) =>
								ctx.modelRegistry.streamSimple(
									model,
									context,
									clampStreamOptions(options) as Parameters<typeof ctx.modelRegistry.streamSimple>[2],
								),
							undefined,
							readPiRetryPolicy(pi),
					);
			let result: CompactedCheckpoint | undefined;
			let lastCompactionError: unknown;
			let gateRejected: GateVerdict | undefined;
			let shadowGateVerdict: GateVerdict | undefined;
			let shadowShrinkVerdict: ReturnType<typeof evaluateShrink> | undefined;
			const attemptLimit = Math.max(
				config.failure.enabled ? Math.max(1, Math.floor(config.failure.maxAttempts) || 1) : 1,
				config.gate.enabled ? Math.max(1, Math.floor(config.gate.maxAttempts) || 1) : 1,
			);
			for (let attempt = 1; attempt <= attemptLimit; attempt++) {
				try {
					const candidate = await produceOnce();
					lastCompactionError = undefined;
					if (config.gate.enabled) {
						const gateAssessed = withExactness(candidate, { messages: preparation.messagesToSummarize, firstKeptEntryId: candidate.firstKeptEntryId, ctx, exactness: config.exactness });
						const gateVerdict = evaluateGate({ summaryText: gateAssessed.summary, modelSummaryText: candidate.summary, regionMessages: summarisedMessages, tokensBefore: usage.tokens, config: config.gate, requiredSections: requiredSectionsForGate() });
					shadowGateVerdict = gateVerdict;
						recordPhase5Edit({ kind: "acceptance-gate", boundary: "turn_end", what: "checkpoint acceptance verdict", why: gateVerdict.reason, before: candidate.summary, after: gateAssessed.summary, attemptKey: attemptKey + ":gate" + attempt });
						if (!gateVerdict.accepted) {
							gateRejected = gateVerdict.accepted ? undefined : gateVerdict;
							if (attempt < attemptLimit) continue;
						}
					}
					result = candidate;
					break;
				} catch (attemptError) {
					lastCompactionError = attemptError;
					if (attempt < attemptLimit) {
						recordCuratorFailure({ error: attemptError, attemptKey: attemptKey + ":attempt" + attempt, consumers: contextConsumers((liveMessages ?? preparation.messagesToSummarize) as readonly unknown[]) });
					}
				}
			}
			if (!result) throw lastCompactionError instanceof Error ? lastCompactionError : new Error("compaction produced no checkpoint");
			if (gen !== sessionGeneration || signal?.aborted) {
				return;
			}
			setStatusOnce(ctx, undefined);
			let acceptedResult = result;
			let finalGateVerdict: GateVerdict | undefined;
			let finalShrinkVerdict: ReturnType<typeof evaluateShrink> | undefined;
			if (config.failure.enabled) {
				const verdict = evaluateShrink({ tokensBefore: usage.tokens, summaryText: result.summary, minShrinkTokens: config.failure.minShrinkTokens, maxResultTokens: config.failure.maxResultTokens });
				finalShrinkVerdict = verdict;
				shadowShrinkVerdict = verdict;
				if (!verdict.ok) {
					recordCuratorFailure({ failureClass: verdict.inflated ? "inflated-result" : "no-progress", attemptKey: attemptKey + ":shrink", detail: verdict.reason, consumers: contextConsumers((liveMessages ?? preparation.messagesToSummarize) as readonly unknown[]) });
					if (config.failure.failClosedOnExhaustion) {
						setStatusOnce(ctx, "mid-run compact failed", "error");
						notifySafe(ctx, "Mid-run auto-compact aborted and fail-closed: " + verdict.reason + ".", "error");
						return;
					}
					const fallbackSummary = deterministicFallbackSummary(extractMessageLines(preparation.messagesToSummarize as readonly unknown[]), { maxChars: config.failure.fallbackMaxChars, reason: verdict.reason });
					const fallbackVerdict = evaluateShrink({ tokensBefore: usage.tokens, summaryText: fallbackSummary, minShrinkTokens: config.failure.minShrinkTokens, maxResultTokens: config.failure.maxResultTokens });
					finalShrinkVerdict = fallbackVerdict;
					shadowShrinkVerdict = fallbackVerdict;
					if (!fallbackVerdict.ok) {
						setStatusOnce(ctx, "mid-run compact failed", "error");
						notifySafe(ctx, "Mid-run auto-compact aborted: " + verdict.reason + "; deterministic fallback also failed (" + fallbackVerdict.reason + "). Continuing without compaction.", "warning");
						return;
					}
					acceptedResult = { ...result, summary: fallbackSummary };
				}
			}
			if (config.gate.enabled) {
				const assessed = withExactness(acceptedResult, { messages: preparation.messagesToSummarize, firstKeptEntryId: result.firstKeptEntryId, ctx, exactness: config.exactness });
				const reusedGate = gateRejected && acceptedResult === result ? gateRejected : undefined;
				const verdict = reusedGate ?? evaluateGate({ summaryText: assessed.summary, modelSummaryText: acceptedResult.summary, regionMessages: summarisedMessages, tokensBefore: usage.tokens, config: config.gate, requiredSections: requiredSectionsForGate() });
				finalGateVerdict = verdict;
				if (acceptedResult === result) shadowGateVerdict = verdict;
				if (!reusedGate) recordPhase5Edit({ kind: "acceptance-gate", boundary: "turn_end", what: "checkpoint acceptance verdict", why: verdict.reason, before: acceptedResult.summary, after: assessed.summary, attemptKey });
				if (!verdict.accepted) {
					const fallbackSummary = deterministicFallbackSummary(extractMessageLines(summarisedMessages as readonly unknown[]), { maxChars: config.failure.fallbackMaxChars, reason: "acceptance gate rejection" });
					const fallbackBase = { ...result, summary: fallbackSummary };
					const fallbackAssessed = withExactness(fallbackBase, { messages: preparation.messagesToSummarize, firstKeptEntryId: result.firstKeptEntryId, ctx, exactness: config.exactness });
					const fallbackVerdict = evaluateGate({ summaryText: fallbackAssessed.summary, modelSummaryText: fallbackSummary, regionMessages: summarisedMessages, tokensBefore: usage.tokens, config: config.gate, requiredSections: requiredSectionsForGate() });
					finalGateVerdict = fallbackVerdict;
					shadowGateVerdict = fallbackVerdict;
					recordPhase5Edit({ kind: "acceptance-gate-fallback", boundary: "turn_end", what: "deterministic fallback after gate rejection", why: fallbackVerdict.reason, before: acceptedResult.summary, after: fallbackAssessed.summary, attemptKey: attemptKey + ":gate-fallback" });
					if (!fallbackVerdict.accepted && config.gate.failClosedOnExhaustion) {
						setStatusOnce(ctx, "mid-run compact failed", "error");
						notifySafe(ctx, "Mid-run auto-compact rejected by acceptance gate and fail-closed: " + verdict.reason + "; deterministic fallback also failed (" + fallbackVerdict.reason + "). Continuing without compaction.", "error");
						return;
					}
					if (!fallbackVerdict.accepted) {
						notifySafe(ctx, "Acceptance gate rejected the model summary (" + verdict.reason + "); deterministic fallback also failed the gate (" + fallbackVerdict.reason + "). Applying the fallback.", "warning");
					} else {
						notifySafe(ctx, "Acceptance gate rejected the model summary; deterministic fallback applied: " + verdict.reason, "warning");
					}
					acceptedResult = fallbackBase;
				}
			}
			let checkpoint = withExactness(acceptedResult, {
				messages: preparation.messagesToSummarize,
				firstKeptEntryId: result.firstKeptEntryId,
				ctx,
				exactness: config.exactness,
			});
			if (config.reinject.enabled) {
				const modifiedFiles = [...(effectivePreparation.fileOps?.edited ?? []), ...(effectivePreparation.fileOps?.written ?? [])];
				const modifiedSet = new Set(modifiedFiles);
				checkpoint = withReinjection(checkpoint, { ctx, snapshot: liveReinjectSnapshot(ctx, liveMessages ?? preparation.messagesToSummarize, { readFiles: [...(effectivePreparation.fileOps?.read ?? [])].filter((path) => !modifiedSet.has(path)), modifiedFiles }), reinject: config.reinject });
			}
			if (config.shadow.enabled) {
				recordShadowProposal(ctx, {
					boundary: "turn_end",
					kind: "compaction",
					tokensBefore: usage.tokens,
					triggerTokens,
					contextWindow: usage.contextWindow,
					turnIndex: event.turnIndex ?? null,
					firstKeptEntryId: checkpoint.firstKeptEntryId,
					isSplitTurn: preparation.isSplitTurn ?? null,
					attemptKey,
					summary: checkpoint.summary,
					modelSummaryText: acceptedResult.summary,
					regionMessages: summarisedMessages,
					estimatedTokensAfter: (checkpoint as { estimatedTokensAfter?: number }).estimatedTokensAfter ?? null,
					usage: checkpoint.usage ?? null,
					maskEdits: withSummary ? maskEditsOf(candidate!.plan) : [],
					gate: gateRecordOf(finalGateVerdict ?? shadowGateVerdict),
					failure: failureRecordOf(finalShrinkVerdict ?? shadowShrinkVerdict),
					agency: { enabled: config.agency.enabled, tier: agencyTier ?? null },
					extra: { withSummaryMaskDrafts: withSummary?.drafts.length ?? 0, summarizerConfigured: summarizerConfigured ?? null },
				});
				setStatusOnce(ctx, "shadow \u00b7 compaction proposal logged \u00b7 context " + percent.toFixed(0) + "%", "info");
				return;
			}
			noteCompactionSuccess(usage.tokens);
			return {
				entries: [
					...(event.entries ?? []),
					...(withSummary?.drafts ?? []),
					{
						type: "compaction" as const,
						summary: checkpoint.summary,
						firstKeptEntryId: checkpoint.firstKeptEntryId,
						details: checkpoint.details,
						usage: checkpoint.usage,
					},
				],
			};
		} catch (error) {
			if (gen !== sessionGeneration || signal?.aborted) {
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			recordCuratorFailure({ error, attemptKey: attemptKey + ":final", consumers: contextConsumers((liveMessages ?? preparation.messagesToSummarize) as readonly unknown[]) });
			setStatusOnce(ctx, "mid-run compact failed", "error");
			if (config.failure.enabled && config.failure.failClosedOnExhaustion) {
				notifySafe(ctx, "Mid-run auto-compact failed and fail-closed: " + message + ".", "error");
			} else {
				notifySafe(ctx, "Mid-run auto-compact failed: " + message + ". Continuing without compaction.", "warning");
			}
			return;
		} finally {
			turnDeadline?.cleanup();
		}
	});

	// Pi's own compaction paths (`/compact`, the threshold, overflow recovery) reach
	// the model through `session_before_compact`, which may supply the whole result.
	// Taking that path when the layer is enabled means those checkpoints carry the
	// appendix too, for the SAME single model call Pi would have made — Pi skips its
	// own `compact()` when a handler returns a compaction. With neither layer nor a
	// configured summarizer, this returns undefined and Pi takes its own path exactly
	// as before; a configured summarizer that fails cancels loudly instead.
	pi.on("session_before_compact", async (event, ctx) => {
		config = loadConfig(config);
		if (!ctx.model || !ctx.modelRegistry?.streamSimple) return;
		const preparation = event.preparation as CompactionPreparation | undefined;
		if (!preparation || preparation.messagesToSummarize.length === 0) return;
		const summarizerOverride = effectiveSummarizer(config, ctx.model);
		const summarizerConfigured =
			summarizerOverride.model !== undefined || summarizerOverride.thinking !== undefined ||
			summarizerOverride.maxTokens !== undefined;
		if (!config.exactness.enabled && !summarizerConfigured && !config.reinject.enabled && !config.failure.enabled && !config.gate.enabled && !config.hooks.enabled && !config.standard.enabled && !config.shadow.enabled) return;
		const sbcAttemptKey = "session_before_compact:" + sessionGeneration + ":" + preparation.firstKeptEntryId + ":" + String(preparation.tokensBefore);
		let sbcDeadline: ReturnType<typeof withDeadline> | undefined;
		try {
			if (config.failure.enabled) {
				const gate = breakerAllowsAttempt();
				if (!gate.allowed) {
					if (summarizerConfigured) {
						notifySafe(ctx, "Configured summarizer blocked by thrash breaker, compaction cancelled: " + gate.reason, "error");
						return { cancel: true };
					}
					notifySafe(ctx, "Compaction paused by thrash breaker: " + gate.reason + ". Pi compacts normally.", "warning");
					return;
				}
				if (!curatorBreaker.claimAttemptKey(sbcAttemptKey)) {
					if (summarizerConfigured) {
						notifySafe(ctx, "Configured summarizer duplicate compaction attempt cancelled: " + sbcAttemptKey, "error");
						return { cancel: true };
					}
					return;
				}
			}
			// swarm-rk68 ⊕ swarm-c6v4.5: a configured summarizer routes through
			// compact() with the resolved pair (summariseNow cannot accept one),
			// and resolveSummarizer throwing on an unknown model lands in the
			// catch below, which cancels loudly. Unconfigured keeps the c6v4.5
			// shape exactly: projected live summariseNow, else session compact().
			const summarizer = summarizerConfigured ? resolveSummarizer(ctx) : undefined;
			// Pi's own trigger paths use the same cache-identical request shape when the
			// projected request is available: the summary reads the prefix the lane already
			// sent instead of a freshly serialised transcript. If the projection is not
			// exposed, Pi's own compact() remains the fallback (declared, not silent).
			const projection = summarizer ? null : ctx.sessionManager?.buildSessionProjection?.();
			const liveMessages = projection ? convertToLlm(projection.messages) : null;
			const sbcRegionMessages = [...(preparation.messagesToSummarize as readonly unknown[]), ...(preparation.turnPrefixMessages as readonly unknown[])];
			writePreCompactArchive(ctx, sbcRegionMessages, "session_before_compact", sbcAttemptKey);
			const sbcCustomInstructions = augmentCustomInstructions({ base: event.customInstructions, standard: config.standard.enabled, hooks: config.hooks, regionMessages: sbcRegionMessages });
			sbcDeadline = withDeadline(event.signal, resolveSummariseBudget(config.hooks).deadlineMs);
			let result: CompactedCheckpoint | undefined;
			let gateRejected: GateVerdict | undefined;
			let shadowGateVerdict: GateVerdict | undefined;
			let shadowShrinkVerdict: ReturnType<typeof evaluateShrink> | undefined;
			const sbcAttemptLimit = Math.max(config.failure.enabled ? Math.max(1, Math.floor(config.failure.maxAttempts) || 1) : 1, config.gate.enabled ? Math.max(1, Math.floor(config.gate.maxAttempts) || 1) : 1);
			for (let attempt = 1; attempt <= sbcAttemptLimit; attempt++) {
				result = summarizer
					? await compact(
						preparation,
						summarizer.model,
						undefined,
						undefined,
						sbcCustomInstructions,
						sbcDeadline.signal,
						summarizer.thinkingLevel,
						withSummarizerBudget(summarizer.maxTokens, (model, context, options) =>
							ctx.modelRegistry.streamSimple(
								model,
								context,
								clampStreamOptions(options) as Parameters<typeof ctx.modelRegistry.streamSimple>[2],
							),
						),
						undefined,
						readPiRetryPolicy(pi),
				)
				: liveMessages
					? await summariseNow(
							ctx,
							preparation as CheckpointPreparation,
							liveMessages,
							event.signal,
							event.customInstructions,
					)
					: await compact(
							preparation,
							ctx.model,
							undefined,
							undefined,
							sbcCustomInstructions,
							sbcDeadline.signal,
							ctx.thinkingLevel,
							(model, context, options) =>
								ctx.modelRegistry.streamSimple(
									model,
									context,
									clampStreamOptions(options) as Parameters<typeof ctx.modelRegistry.streamSimple>[2],
									),
							undefined,
							readPiRetryPolicy(pi),
					);
				const producedResult = result as CompactedCheckpoint;
				if (config.gate.enabled) {
					const gateAssessed = withExactness(producedResult, { messages: preparation.messagesToSummarize, firstKeptEntryId: producedResult.firstKeptEntryId, ctx, exactness: config.exactness });
					const gateVerdict = evaluateGate({ summaryText: gateAssessed.summary, modelSummaryText: producedResult.summary, regionMessages: sbcRegionMessages, tokensBefore: preparation.tokensBefore, config: config.gate, requiredSections: requiredSectionsForGate() });
					shadowGateVerdict = gateVerdict;
					recordPhase5Edit({ kind: "acceptance-gate", boundary: "session_before_compact", what: "checkpoint acceptance verdict", why: gateVerdict.reason, before: producedResult.summary, after: gateAssessed.summary, attemptKey: sbcAttemptKey + ":gate" + attempt });
					if (!gateVerdict.accepted) {
						gateRejected = gateVerdict.accepted ? undefined : gateVerdict;
						if (attempt < sbcAttemptLimit) { result = undefined; continue; }
					}
				}
				break;
			}
			if (!result) throw new Error("session_before_compact produced no checkpoint");
			let acceptedResult = result;
			let finalGateVerdict: GateVerdict | undefined;
			let finalShrinkVerdict: ReturnType<typeof evaluateShrink> | undefined;
			if (config.failure.enabled) {
				const verdict = evaluateShrink({ tokensBefore: preparation.tokensBefore, summaryText: result.summary, minShrinkTokens: config.failure.minShrinkTokens, maxResultTokens: config.failure.maxResultTokens });
				finalShrinkVerdict = verdict;
				shadowShrinkVerdict = verdict;
				if (!verdict.ok) {
					recordCuratorFailure({ failureClass: verdict.inflated ? "inflated-result" : "no-progress", attemptKey: sbcAttemptKey + ":shrink", detail: verdict.reason, consumers: contextConsumers((liveMessages ?? preparation.messagesToSummarize) as readonly unknown[]) });
					if (config.failure.failClosedOnExhaustion) {
						notifySafe(ctx, "Compaction aborted and fail-closed: " + verdict.reason + ". Compaction cancelled.", "error");
						return { cancel: true };
					}
					const fallbackSummary = deterministicFallbackSummary(extractMessageLines(preparation.messagesToSummarize as readonly unknown[]), { maxChars: config.failure.fallbackMaxChars, reason: verdict.reason });
					const fallbackVerdict = evaluateShrink({ tokensBefore: preparation.tokensBefore, summaryText: fallbackSummary, minShrinkTokens: config.failure.minShrinkTokens, maxResultTokens: config.failure.maxResultTokens });
					finalShrinkVerdict = fallbackVerdict;
					shadowShrinkVerdict = fallbackVerdict;
					if (!fallbackVerdict.ok) {
						if (summarizerConfigured) {
							notifySafe(ctx, "Configured summarizer result aborted: " + verdict.reason + "; deterministic fallback also failed. Compaction cancelled.", "error");
							return { cancel: true };
						}
						notifySafe(ctx, "Compaction aborted: " + verdict.reason + "; deterministic fallback also failed. Pi compacts normally.", "warning");
						return;
					}
					acceptedResult = { ...result, summary: fallbackSummary };
				}
			}
			if (config.gate.enabled) {
				const regionMessages = [...(preparation.messagesToSummarize as readonly unknown[]), ...(preparation.turnPrefixMessages as readonly unknown[])];
				const assessed = withExactness(acceptedResult, { messages: preparation.messagesToSummarize, firstKeptEntryId: result.firstKeptEntryId, ctx, exactness: config.exactness });
				const reusedGate = gateRejected && acceptedResult === result ? gateRejected : undefined;
				const verdict = reusedGate ?? evaluateGate({ summaryText: assessed.summary, modelSummaryText: acceptedResult.summary, regionMessages, tokensBefore: preparation.tokensBefore, config: config.gate, requiredSections: requiredSectionsForGate() });
				finalGateVerdict = verdict;
				if (acceptedResult === result) shadowGateVerdict = verdict;
				if (!reusedGate) recordPhase5Edit({ kind: "acceptance-gate", boundary: "session_before_compact", what: "checkpoint acceptance verdict", why: verdict.reason, before: acceptedResult.summary, after: assessed.summary, attemptKey: sbcAttemptKey });
				if (!verdict.accepted) {
					const fallbackSummary = deterministicFallbackSummary(extractMessageLines(regionMessages), { maxChars: config.failure.fallbackMaxChars, reason: "acceptance gate rejection" });
					const fallbackBase = { ...result, summary: fallbackSummary };
					const fallbackAssessed = withExactness(fallbackBase, { messages: preparation.messagesToSummarize, firstKeptEntryId: result.firstKeptEntryId, ctx, exactness: config.exactness });
					const fallbackVerdict = evaluateGate({ summaryText: fallbackAssessed.summary, modelSummaryText: fallbackSummary, regionMessages, tokensBefore: preparation.tokensBefore, config: config.gate, requiredSections: requiredSectionsForGate() });
					finalGateVerdict = fallbackVerdict;
					shadowGateVerdict = fallbackVerdict;
					recordPhase5Edit({ kind: "acceptance-gate-fallback", boundary: "session_before_compact", what: "deterministic fallback after gate rejection", why: fallbackVerdict.reason, before: acceptedResult.summary, after: fallbackAssessed.summary, attemptKey: sbcAttemptKey + ":gate-fallback" });
					if (!fallbackVerdict.accepted && config.gate.failClosedOnExhaustion) {
						notifySafe(ctx, "Compaction rejected by acceptance gate and fail-closed: " + verdict.reason + "; deterministic fallback also failed (" + fallbackVerdict.reason + "). Compaction cancelled.", "error");
						return { cancel: true };
					}
					if (!fallbackVerdict.accepted) {
						notifySafe(ctx, "Acceptance gate rejected the model summary (" + verdict.reason + "); deterministic fallback also failed the gate (" + fallbackVerdict.reason + "). Applying the fallback.", "warning");
					} else {
						notifySafe(ctx, "Acceptance gate rejected the model summary; deterministic fallback applied: " + verdict.reason, "warning");
					}
					acceptedResult = fallbackBase;
				}
			}
			let checkpoint = withExactness(acceptedResult, {
				messages: preparation.messagesToSummarize,
				firstKeptEntryId: result.firstKeptEntryId,
				ctx,
				exactness: config.exactness,
			});
			if (config.reinject.enabled) {
				const modifiedFiles = [...(preparation.fileOps?.edited ?? []), ...(preparation.fileOps?.written ?? [])];
				const modifiedSet = new Set(modifiedFiles);
				checkpoint = withReinjection(checkpoint, { ctx, snapshot: liveReinjectSnapshot(ctx, liveMessages ?? preparation.messagesToSummarize, { readFiles: [...(preparation.fileOps?.read ?? [])].filter((path) => !modifiedSet.has(path)), modifiedFiles }), reinject: config.reinject });
			}
			if (config.shadow.enabled) {
				recordShadowProposal(ctx, {
					boundary: "session_before_compact",
					kind: "compaction",
					tokensBefore: preparation.tokensBefore,
					triggerTokens: null,
					contextWindow: ctx.getContextUsage()?.contextWindow ?? null,
					firstKeptEntryId: checkpoint.firstKeptEntryId,
					isSplitTurn: preparation.isSplitTurn ?? null,
					attemptKey: sbcAttemptKey,
					summary: checkpoint.summary,
					modelSummaryText: acceptedResult.summary,
					regionMessages: sbcRegionMessages,
					estimatedTokensAfter: (checkpoint as { estimatedTokensAfter?: number }).estimatedTokensAfter ?? null,
					usage: checkpoint.usage ?? null,
					gate: gateRecordOf(finalGateVerdict ?? shadowGateVerdict),
					failure: failureRecordOf(finalShrinkVerdict ?? shadowShrinkVerdict),
					agency: { enabled: config.agency.enabled, tier: null },
					extra: { summarizerConfigured, reason: (event as { reason?: unknown }).reason ?? null },
				});
				setStatusOnce(ctx, "shadow \u00b7 compaction proposal logged \u00b7 cancelled Pi compaction", "info");
				return { cancel: true };
			}
			noteCompactionSuccess(preparation.tokensBefore);
			return { compaction: checkpoint };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			recordCuratorFailure({ error, attemptKey: sbcAttemptKey, consumers: contextConsumers(preparation.messagesToSummarize as readonly unknown[]) });
			if (summarizerConfigured) {
				// A configured summarizer that cannot be used must fail loudly,
				// never silently fall back to the session model (swarm-rk68).
				notifySafe(ctx, `Configured summarizer failed, compaction cancelled: ${message}`, "error");
				return { cancel: true };
			}
			if (config.failure.enabled && config.failure.failClosedOnExhaustion) {
				notifySafe(ctx, "Compaction failed and fail-closed, compaction cancelled: " + message, "error");
				return { cancel: true };
			}
			notifySafe(ctx, `Exactness layer stood down, Pi compacts normally: ${message}`, "warning");
			return;
		} finally {
			sbcDeadline?.cleanup();
		}
	});

	// Ingestion-time cap: truncate a large tool result ON THE WAY IN, before it has
	// ever been part of a sent prefix. This is the only truncation that cannot bust a
	// cache, because nothing has been cached yet. It is NOT masking - masking and this
	// cap are deliberately separate mechanisms with separate failure modes.
	pi.on("tool_result", (event, ctx) => {
		if (event.parentToolCallId !== undefined) return; // nested call inside another tool
		const masking = config.masking;
		if (!masking.enabled || masking.ingestCapBytes <= 0) return;
		try {
			const spillDir = resolveSpillDir(getAgentDir(), masking.spillDir);
			const capped = capAtIngestion(
				{ toolName: event.toolName, toolCallId: event.toolCallId, content: event.content },
				masking.ingestCapBytes,
				spillDir,
			);
			if (!capped) return;
			if (config.shadow.enabled) {
				recordShadowProposal(ctx, {
					boundary: "ingest",
					kind: "ingest-cap",
					maskEdits: [{ targetId: event.toolCallId, toolName: event.toolName, kind: "ingest-cap", reclaimedTokens: Math.ceil((capped.originalBytes - capped.cappedBytes) / 4), originalTokens: Math.ceil(capped.originalBytes / 4), stubTokens: Math.ceil(capped.cappedBytes / 4), sha256: capped.sha256, spillPath: capped.spillPath }],
					extra: { originalBytes: capped.originalBytes, cappedBytes: capped.cappedBytes, spillWritten: false },
				});
				return;
			}
			writeCapSpill(
				capped,
				event.content
					.filter((block): block is { type: "text"; text: string } => block.type === "text")
					.map((block) => block.text)
					.join(""),
			);
			recordMaskApplication(ctx, {
				at: Date.now(),
				boundary: "ingest",
				reclaimedTokens: Math.ceil((capped.originalBytes - capped.cappedBytes) / 4),
				edits: 1,
				withCompaction: false,
			});
			// Replacing content alone drops structuredContent, which is the intent here:
			// the structured form is the same bytes the cap just removed from the model.
			return { content: capped.content, structuredContent: undefined };
		} catch {
			return; // a cap fault must never break the tool result
		}
	});

	// Idle boundary: the run has settled and nothing will continue automatically. If the
	// context is over the trigger, mask in ONE batch so the next prompt starts smaller.
	// No summary follows here, so this is the strict form of the gate: clear_at_least,
	// regrowth runway, and measured payback all have to hold.
	pi.on("agent_before_settle", (_event, ctx) => {
		config = loadConfig(config);
		const masking = config.masking;
		if (!masking.enabled) return;
		const usage = getValidUsage(ctx);
		if (!usage) return;
		const triggerTokens = triggerTokensForUsage(ctx, usage);
		if (usage.tokens < triggerTokens) return;
		const projection = ctx.sessionManager?.buildSessionProjection?.();
		if (!projection) return;
		const isEditableTarget = ctx.sessionManager?.getEntry
			? (id: string) => ctx.sessionManager.getEntry(id) !== undefined
			: undefined;
		// No turn index at settle: this boundary belongs to no turn, and inventing one
		// (-1) made every session look like a same-turn double fire in the ledger.
		const candidate = planMaskCandidate(projection.entries, isEditableTarget, undefined);
		if (!candidate) return;
		const masked = applyMaskOnly(ctx, candidate, projection.entries, triggerTokens, usage.tokens, "agent_before_settle");
		if (!masked) return;
		if (config.shadow.enabled) {
			setStatusOnce(ctx, "shadow \u00b7 idle mask proposal logged \u00b7 " + masked.edits.length + " results", "info");
			return;
		}
		setStatusOnce(
			ctx,
			`idle mask · ${masked.edits.length} results · ~${masked.reclaimedTokens} tokens reclaimed`,
			"info",
		);
		return { entries: maskDrafts(masked) };
	});

	// Mid-run status: context grows with tool calls, and actual mid-run compaction
	// happens after the current tool batch finishes (in turn_end) so sibling tool
	// calls complete first and ctx.compact() never aborts an active turn.
	pi.on("tool_call", (_event, ctx) => {
		config = loadConfig(config);
		const usage = getValidUsage(ctx);
		if (!usage) {
			setStatusOnce(ctx, undefined);
			return;
		}
		const percent = (usage.tokens / usage.contextWindow) * 100;
		const triggerTokens = triggerTokensForUsage(ctx, usage);
		if (usage.tokens < triggerTokens) {
			setStatusOnce(ctx, undefined);
			return;
		}
		setStatusOnce(
			ctx,
			`context ${percent.toFixed(0)}% · compacting after this tool batch`,
			"warning",
		);
	});

	// The status/diagnostic surface for masking: `/compact-mask` prints the effective
	// config and the per-turn verdict from the ledger, so a lane can be told what it is
	// running and whether the batching invariant held.
	pi.registerCommand("compact-mask", {
		description:
			"Show masking config and the per-turn firing verdict (usage: /compact-mask | on|off | <key> <value> | reset)",
		handler: async (args, ctx) => {
			config = loadConfig(config);
			const tokens = args.trim().split(/\s+/).filter((token) => token.length > 0);
			const head = tokens[0]?.toLowerCase();
			const masking = config.masking;
			if (head === "on" || head === "off") {
				config.masking = { ...masking, enabled: head === "on" };
				writeConfig({ masking: config.masking });
				config = loadConfig(config);
				ctx.ui.notify(`Masking ${head === "on" ? "enabled" : "disabled"}`, "info");
				return;
			}
			if (head === "reset") {
				config.masking = { ...DEFAULT_MASKING_CONFIG };
				writeConfig({ masking: config.masking });
				config = loadConfig(config);
				ctx.ui.notify("Masking config reset to defaults", "info");
				return;
			}
			if (head && tokens.length >= 2) {
				const raw = tokens.slice(1).join(" ");
				const numeric = Number(raw.replace(/%$/, ""));
				if (!Number.isFinite(numeric) || numeric < 0) {
					ctx.ui.notify(`${tokens[0]} needs a non-negative number`, "warning");
					return;
				}
				const patched = parseMaskingConfig({ ...masking, [tokens[0]!]: numeric }, masking);
				config.masking = patched;
				writeConfig({ masking: patched });
				config = loadConfig(config);
				ctx.ui.notify(`masking.${tokens[0]} = ${numeric}`, "info");
				return;
			}
			const ledger = readMaskLedger();
			const verdict = detectPerTurnFiring(ledger);
			const lines = [
				`masking ${masking.enabled ? "ON" : "off"} · clearAtLeast ${masking.clearAtLeastTokens} · runway ${masking.runwayTokens} · protectRecent ${masking.protectRecentTokens} · discount ${masking.realisedCacheDiscount} · maxPayback ${masking.maxBreakEvenTurns}`,
				`spill ${resolveSpillDir(getAgentDir(), masking.spillDir)} · ingestCap ${masking.ingestCapBytes > 0 ? `${masking.ingestCapBytes} B` : "off"}`,
				verdict.applications === 0
					? "ledger: no mask batches recorded"
					: `ledger: ${verdict.applications} batch(es) · per-turn ${verdict.perTurn ? "FAIL" : "clean"}`,
				...verdict.violations.map((violation) => `  ! ${violation}`),
			];
			ctx.ui.notify(lines.join("\n"), verdict.perTurn ? "error" : "info");
		},
	});

	// Phase 3 diagnostics: the summariser identity, the effective trigger (including the
	// aux-window cap), and the measured prepare-ahead budget. Counters are this session;
	// the JSONL ledger is the durable number.
	pi.registerCommand("compact-summary", {
		description:
			"Show the cache-identical summariser and prepare-ahead state (usage: /compact-summary | on|off | reset)",
		handler: async (args, ctx) => {
			config = loadConfig(config);
			const tokens = args.trim().split(/\s+/).filter((token) => token.length > 0);
			const head = tokens[0]?.toLowerCase();
			if (head === "on" || head === "off") {
				config.prepareAhead = { ...config.prepareAhead, enabled: head === "on" };
				writeConfig({ prepareAhead: config.prepareAhead });
				config = loadConfig(config);
				ctx.ui.notify(`Prepare-ahead ${head === "on" ? "enabled" : "disabled"}`, "info");
				return;
			}
			if (head === "reset") {
				config.summariser = { ...DEFAULT_SUMMARISER_CONFIG };
				config.prepareAhead = { ...DEFAULT_PREPARE_AHEAD_CONFIG };
				config.reinject = { ...DEFAULT_REINJECT_CONFIG, standingInstructions: [] };
				config.trigger = { ...DEFAULT_TRIGGER_CONFIG };
				config.failure = { ...DEFAULT_FAILURE_CONFIG, cooldownMsByClass: { ...DEFAULT_FAILURE_CONFIG.cooldownMsByClass } };
				config.gate = { ...DEFAULT_GATE_CONFIG };
				config.editLedger = { ...DEFAULT_EDIT_LEDGER_CONFIG };
				config.agency = { ...DEFAULT_AGENCY_CONFIG };
				config.hooks = { ...DEFAULT_HOOKS_CONFIG };
				config.standard = { ...DEFAULT_SUMMARY_STANDARD_CONFIG };
				config.shadow = { ...DEFAULT_SHADOW_CONFIG };
				writeConfig({ summariser: config.summariser, prepareAhead: config.prepareAhead, reinject: config.reinject, trigger: config.trigger, failure: config.failure, gate: config.gate, editLedger: config.editLedger, agency: config.agency, hooks: config.hooks, standard: config.standard, shadow: config.shadow });
				config = loadConfig(config);
				curatorBreaker.resetSession();
				agencyMeter.resetSession();
				ctx.ui.notify("Summariser, prepare-ahead, Phase 4, Phase 5 and Phase 6 config reset to defaults", "info");
				return;
			}
			const cap = triggerWindowCap(ctx.model, ctx);
			const stats = prepareAhead.stats();
			const aux = config.summariser.aux;
			const lines = [
				`summariser ${config.summariser.mode}${aux ? ` → ${aux.provider}/${aux.model}${aux.reasoning ? ` @ ${aux.reasoning}` : ""}` : ""} · prompt ${promptVersionForStandard()} · maxSummaryTokens ${config.summariser.maxSummaryTokens} · toolChoiceNone ${config.summariser.toolChoiceNone ? "on" : "off"}`,
				cap
					? `aux window: ${cap.reason ?? "fits"}${cap.capped ? ` → live trigger ${cap.threshold}%` : ""}${cap.auxUsable ? "" : " (lane fallback)"}`
					: "aux window: not configured",
				`phase4 reinject ${config.reinject.enabled ? "ON" : "off"} · trigger ${config.trigger.enabled ? "ON" : "off"} · failure ${config.failure.enabled ? "ON" : "off"}`,
				`phase5 gate ${config.gate.enabled ? "ON" : "off"} · standard ${config.standard.enabled ? "ON" : "off"} · hooks ${config.hooks.enabled ? "ON" : "off"} · agency ${config.agency.enabled ? "ON" : "off"} · edits ${config.editLedger.enabled ? "ON" : "off"}`,
				`phase6 shadow ${config.shadow.enabled ? "ON" : "off"} · log ${resolveShadowLogFile(getAgentDir(), config.shadow)} · proposals ${readShadowProposals(resolveShadowLogFile(getAgentDir(), config.shadow)).length}`,
				`agency ${agencyMeter.describe()} · edit ledger ${EDIT_LEDGER_FILE}`,
				`curator breaker ${curatorBreaker.describe()} · ledger ${CURATOR_LEDGER_FILE}`,
				`prepare-ahead ${config.prepareAhead.enabled ? "ON" : "off"} · margin ${config.prepareAhead.marginPercent}% · budget ${config.prepareAhead.maxDiscarded} discarded`,
				`${stats.prepared} prepared · ${stats.spliced} spliced · ${stats.discarded} discarded · ${stats.failed} failed · in flight ${stats.inFlight ? "yes" : "no"}${stats.budgetExhausted ? " · BUDGET EXHAUSTED" : ""}`,
				stats.discarded > 0
					? `discarded cost $${stats.discardedCostUsd.toFixed(6)} of $${stats.preparedCostUsd.toFixed(6)} prepared (${((stats.wastedFraction ?? 0) * 100).toFixed(1)}%) · tokens ${stats.discardedInputTokens + stats.discardedCachedTokens + stats.discardedOutputTokens} · reasons ${Object.entries(stats.discardedByReason).map(([reason, count]) => `${reason}=${count}`).join(",")}`
					: "discarded cost: none yet (population 0; not a zero saving)",
				`ledger ${PREPARE_LEDGER_FILE}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// Preflight: when the agent is idle and the projected context (current usage plus
	// the new prompt) crosses the threshold, compact once before the prompt is sent.
	// The prompt itself keeps flowing through Pi's normal path (no re-injection), and
	// Pi's built-in auto-compaction stays enabled as the final safety net.
	pi.on("input", async (event, ctx) => {
		// Messages queued during an active run (steer/followUp) cannot be preflighted:
		// ctx.compact() would abort the running agent.
		if (event.streamingBehavior !== undefined) return { action: "continue" };

		// Re-read per prompt so /compact-threshold changes from other sessions apply here.
		config = loadConfig(config);
		const usage = getValidUsage(ctx);
		if (!usage) return { action: "continue" };

		const content =
			event.images && event.images.length > 0
				? [{ type: "text" as const, text: event.text }, ...event.images]
				: event.text;
		const projected =
			usage.tokens +
			estimateTokens({ role: "user", content, timestamp: Date.now() });
		if (projected < triggerTokensForUsage(ctx, usage, projected))
			return { action: "continue" };

		if (config.shadow.enabled) {
			recordShadowProposal(ctx, {
				boundary: "input",
				kind: "preflight",
				tokensBefore: usage.tokens,
				triggerTokens: triggerTokensForUsage(ctx, usage, projected),
				contextWindow: usage.contextWindow,
				modelKey: modelKey(ctx.model) ?? null,
				extra: { projectedTokens: projected },
			});
			setStatusOnce(ctx, "shadow \u00b7 preflight proposal logged \u00b7 prompt sent uncompacted", "info");
			return { action: "continue" };
		}

		const gen = sessionGeneration;
		const projectedPercent = ((projected / usage.contextWindow) * 100).toFixed(1);
		setStatusOnce(
			ctx,
			`projected ${projectedPercent}% · compacting before send`,
			"warning",
		);

		// Serialize concurrent prompts that race past Pi's own compaction guard:
		// reuse the in-flight compaction instead of starting a second one.
		if (!inFlight) {
			inFlight = compactAndWait(ctx, gen);
			void inFlight.finally(() => {
				inFlight = null;
			});
		}
		const error = await inFlight;
		if (gen !== sessionGeneration) return { action: "continue" };

		if (error) {
			if (isSoftCompactionError(error)) {
				// The context is already minimal (e.g. compacted seconds ago); sending is safe.
				notifySafe(
					ctx,
					`Auto-compact skipped: ${error.message}. Sending prompt anyway.`,
					"warning",
				);
			} else {
				// Fail-closed: the context state is uncertain, so the prompt is not sent
				// and the user resubmits (recall it from the editor history). Note Pi's
				// compaction mutex stays locked while ctx.compact() is genuinely still
				// running, so a resubmit queues until the background compaction settles.
				notifySafe(
					ctx,
					`Auto-compact failed: ${error.message}. Prompt not sent — resubmit when ready.`,
					"error",
				);
				return { action: "handled" };
			}
		}
		return { action: "continue" };
	});
}
