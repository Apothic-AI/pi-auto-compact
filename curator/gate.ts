/**
 * Acceptance gate (Phase 5, item 19).
 *
 * Before a produced checkpoint is APPLIED, it is verified deterministically:
 * anchors present VERBATIM, no superseded value presented as active,
 * must-shrink holds, schema/sections present, uncertain items not hardened
 * into asserted fact. Exact recall and constraint survival are shadow-scored
 * on every candidate (reported even when they do not fail the gate), so a
 * regression is a number with a name, never a silent pass.
 *
 * WHAT EACH CHECK READS (deliberate, and pinned by the tests):
 * - anchors: the FULL assembled checkpoint. The Phase 1 appendix lists the
 *   carried anchors byte-for-byte, so the applied text must contain them.
 * - superseded-as-active, sections, uncertainty, constraints: the MODEL
 *   summary only. The appendix re-quotes user text verbatim (ledger) and
 *   lists superseded values under SUPERSEDED markers; scoring those against
 *   the appendix would pass trivially and prove nothing about the model text
 *   a reader takes as the summary.
 * - must-shrink: the full text, via Phase 4's evaluateShrink.
 *
 * The gate never calls a model and never edits text. Rejection is a verdict;
 * the extension decides retry / deterministic fallback / fail-closed.
 */
import { extractAnchorIndex, isPresent } from "../exactness/anchors.ts";
import { flattenRegion, userTexts } from "../exactness/region.ts";
import { extractSupersedeChains, scanResurrections } from "../exactness/supersede.ts";
import { extractConstraints, scoreConstraints } from "../shadow/constraints.ts";
import { evaluateShrink } from "./failure.ts";
import { extractUncertainItems, findHardenedUncertainty, type HardenedUncertainty, type UncertainItem } from "./uncertainty.ts";

export interface GateConfig {
	/** Opt-in until Phase 6: unset means checkpoints apply exactly as in Phase 4. */
	enabled: boolean;
	/** Bounded produce+evaluate attempts at one boundary before the fallback rung. */
	maxAttempts: number;
	/** True: reject when the deterministic fallback also fails the gate. False: apply it anyway (warn-and-continue). */
	failClosedOnExhaustion: boolean;
	/** Anchor recall floor in the full checkpoint. 0 disables the floor (score still reported). */
	minExactRecall: number;
	/** Constraint survival floor. 0 disables the floor (score still reported). */
	minConstraintSurvival: number;
	checkAnchors: boolean;
	checkSuperseded: boolean;
	checkSections: boolean;
	checkMustShrink: boolean;
	checkUncertainty: boolean;
	minShrinkTokens: number;
	maxResultTokens: number;
	/** Cap on uncertain items extracted per candidate. */
	maxUncertainItems: number;
}

export const DEFAULT_GATE_CONFIG: GateConfig = {
	enabled: false,
	maxAttempts: 2,
	failClosedOnExhaustion: false,
	minExactRecall: 0,
	minConstraintSurvival: 0,
	checkAnchors: true,
	checkSuperseded: true,
	checkSections: true,
	checkMustShrink: true,
	checkUncertainty: true,
	minShrinkTokens: 1,
	maxResultTokens: 0,
	maxUncertainItems: 20,
};

export type GateCheckId =
	| "anchors-verbatim"
	| "anchor-recall"
	| "superseded-as-active"
	| "must-shrink"
	| "sections"
	| "constraint-survival"
	| "uncertainty-hardened";

export interface GateFailure {
	check: GateCheckId;
	detail: string;
}

export interface GateShadow {
	anchorPopulation: number;
	anchorsPresent: number;
	/** null when the population is 0 (nothing to recall — reported, not scored 0). */
	exactRecall: number | null;
	missingAnchors: { category: string; value: string }[];
	constraintPopulation: number;
	constraintsSurvived: number;
	/** null when the population is 0 (NOT MEASURED, following the Phase 3 convention). */
	constraintSurvival: number | null;
	resurrections: { slot: string; value: string }[];
	uncertainItems: UncertainItem[];
	hardenedUncertainty: HardenedUncertainty[];
	shrinkOk: boolean;
	shrinkReason: string;
}

export interface GateVerdict {
	accepted: boolean;
	failures: GateFailure[];
	shadow: GateShadow;
	/** One-line human summary naming every failed check. */
	reason: string;
}

export interface GateInput {
	/** Full assembled checkpoint text that would be applied. */
	summaryText: string;
	/** The model-written summary before deterministic appendices. Defaults to summaryText. */
	modelSummaryText?: string;
	/** Messages this compaction discards (the region anchors/chains are derived from). */
	regionMessages: readonly unknown[];
	/** Provider-reported tokens before compaction, for must-shrink. */
	tokensBefore: number;
	config: GateConfig;
	/** Headings the model summary must carry. Empty = no section requirement. */
	requiredSections?: readonly string[];
	/** Test/fallback control: pretend named checks passed (mirrors validity.ts skip). */
	skipChecks?: readonly GateCheckId[];
}

export function evaluateGate(input: GateInput): GateVerdict {
	const config = input.config;
	const skipped = new Set<GateCheckId>(input.skipChecks ?? []);
	const modelSummary = input.modelSummaryText ?? input.summaryText;
	const failures: GateFailure[] = [];
	const fail = (check: GateCheckId, detail: string): void => {
		if (skipped.has(check)) return;
		failures.push({ check, detail });
	};

	const region = flattenRegion(input.regionMessages);
	const chains = extractSupersedeChains(region.text);
	const supersededValues = new Set(chains.flatMap((chain) => chain.hops.slice(0, -1).map((hop) => hop.value)));
	const index = extractAnchorIndex(region.text, { excludeValues: supersededValues });
	const missing = index.anchors.filter((anchor) => !isPresent(anchor, input.summaryText));
	const population = index.anchors.length;
	const present = population - missing.length;
	const exactRecall = population === 0 ? null : present / population;

	if (config.checkAnchors) {
		for (const anchor of missing) {
			fail("anchors-verbatim", `${anchor.category} anchor not present verbatim in checkpoint: ${anchor.value}`);
		}
	}
	if (config.minExactRecall > 0 && exactRecall !== null && exactRecall < config.minExactRecall) {
		fail("anchor-recall", `exact recall ${exactRecall.toFixed(3)} (${present}/${population}) is below the ${config.minExactRecall} floor`);
	}

	const resurrections = config.checkSuperseded ? scanResurrections(chains, modelSummary) : [];
	for (const resurrection of resurrections) {
		fail("superseded-as-active", `slot ${resurrection.slot}: superseded value presented as active: ${resurrection.value}`);
	}

	const shrink = evaluateShrink({
		tokensBefore: input.tokensBefore,
		summaryText: input.summaryText,
		minShrinkTokens: config.minShrinkTokens,
		maxResultTokens: config.maxResultTokens,
	});
	if (config.checkMustShrink && !shrink.ok) {
		fail("must-shrink", shrink.reason);
	}

	const required = input.requiredSections ?? [];
	if (config.checkSections) {
		for (const section of required) {
			if (!modelSummary.includes(section)) {
				fail("sections", `required section missing from model summary: ${section}`);
			}
		}
	}

	const constraints = extractConstraints(userTexts(input.regionMessages).map((text) => text.text), index.anchors);
	const scored = scoreConstraints(constraints, modelSummary);
	const constraintsSurvived = scored.details.filter((detail) => detail.survived).length;
	const constraintSurvival = scored.survival_rate;
	if (config.minConstraintSurvival > 0 && constraintSurvival !== null && constraintSurvival < config.minConstraintSurvival) {
		fail(
			"constraint-survival",
			`constraint survival ${constraintSurvival.toFixed(3)} (${constraintsSurvived}/${scored.population}) is below the ${config.minConstraintSurvival} floor`,
		);
	}

	const uncertainItems = extractUncertainItems(input.regionMessages, { maxItems: config.maxUncertainItems });
	const hardened = config.checkUncertainty ? findHardenedUncertainty(modelSummary, uncertainItems) : [];
	for (const item of hardened) {
		fail(
			"uncertainty-hardened",
			`uncertain item asserted outside UNVERIFIED (${item.item.reason}): ${item.item.text}`,
		);
	}

	const accepted = failures.length === 0;
	return {
		accepted,
		failures,
		shadow: {
			anchorPopulation: population,
			anchorsPresent: present,
			exactRecall,
			missingAnchors: missing.map((anchor) => ({ category: anchor.category, value: anchor.value })),
			constraintPopulation: scored.population,
			constraintsSurvived,
			constraintSurvival,
			resurrections,
			uncertainItems,
			hardenedUncertainty: hardened,
			shrinkOk: shrink.ok,
			shrinkReason: shrink.reason,
		},
		reason: accepted
			? `gate accepted (anchors ${present}/${population}, constraints ${constraintsSurvived}/${scored.population})`
			: `gate rejected: ${failures.map((failure) => `${failure.check}: ${failure.detail}`).join("; ")}`,
	};
}
