/**
 * Deterministic exactness layer for compaction checkpoints.
 *
 * Zero model calls: every section is extracted and rendered in code from the
 * messages the compaction is about to discard, then appended to the checkpoint in
 * the same breath (one prompt-prefix cache break per compaction, not two).
 */
export { extractAnchorIndex, extractAnchors, isPresent, presenceRegex, CATEGORY_ORDER, DEFAULT_CAPS } from "./anchors.ts";
export { buildLedger, classifyScaffold, elideMessage, renderLedger } from "./ledger.ts";
export { flattenRegion, userTexts } from "./region.ts";
export {
	extractSupersedeChains,
	hasSupersessionMarker,
	renderSupersedes,
	resolveChains,
	scanResurrections,
	toSupersessionChains,
} from "./supersede.ts";
export {
	buildAppendix,
	DEFAULT_EXACTNESS_CONFIG,
	HANDOFF_GUARDS,
	normaliseExactnessConfig,
	renderAnchorSection,
	renderGuards,
	renderRecovery,
} from "./render.ts";
export type { ExactnessConfig, Appendix, AppendixDetails, AnchorSection, RecoveryInput } from "./render.ts";
export type { AnchorDrop, AnchorIndex } from "./anchors.ts";
export type { Ledger, LedgerEntry, ScaffoldReason } from "./ledger.ts";
export type { Region, RegionSegment, UserText } from "./region.ts";
export type {
	Anchor,
	AnchorCategory,
	ResolvedChain,
	SupersedeHop,
	SupersessionChain,
	SupersessionKind,
} from "./types.ts";
