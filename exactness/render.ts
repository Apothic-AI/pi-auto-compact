/**
 * Assemble the deterministic appendix appended to a compaction checkpoint.
 *
 * Everything here is mechanical: the same region yields the same appendix and the
 * same anchor-section digest, byte for byte, with no clock read and no model
 * call. That is what makes the anchor section's digest a usable stability check
 * and what keeps the layer at zero LLM cost.
 *
 * Precedence is stated in the framing on purpose. A summary is a paraphrase and
 * a paraphrase of an exact value is worse than an omission, because it looks
 * right; so the appendix declares itself authoritative for exact values, quote
 * wins for instructions, and the transcript wins over both.
 */
import { createHash } from "node:crypto";
import { extractAnchorIndex, CATEGORY_ORDER, type AnchorDrop, type AnchorIndex } from "./anchors.ts";
import { buildLedger, renderLedger, type Ledger } from "./ledger.ts";
import { flattenRegion, userTexts, type Region } from "./region.ts";
import { extractSupersedeChains, renderSupersedes, resolveChains, scanResurrections, type Resurrection } from "./supersede.ts";

export interface ExactnessConfig {
	/** Append the layer at all. Phase 6 owns fleet rollout; this is the switch it flips. */
	enabled: boolean;
	/** Maximum anchors carried across all categories. */
	anchorBudget: number;
	/** Values longer than this are dropped and counted, never truncated. */
	maxValueChars: number;
	/** Total characters of verbatim instruction quoting. */
	ledgerBudgetChars: number;
	/** Maximum characters quoted from one message. */
	ledgerPerMessageChars: number;
	/** Emit the supersedes section. */
	supersedes: boolean;
}

export const DEFAULT_EXACTNESS_CONFIG: ExactnessConfig = {
	enabled: true,
	anchorBudget: 120,
	maxValueChars: 300,
	ledgerBudgetChars: 6000,
	ledgerPerMessageChars: 2000,
	supersedes: true,
};

const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const rounded = Math.round(value);
	if (rounded < min) return min;
	if (rounded > max) return max;
	return rounded;
};

/** Validate a config fragment from the extension's JSON config; never throws. */
export function normaliseExactnessConfig(raw: unknown): ExactnessConfig {
	const source = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const enabled = typeof source.enabled === "boolean" ? source.enabled : DEFAULT_EXACTNESS_CONFIG.enabled;
	return {
		enabled,
		anchorBudget: clampInt(source.anchorBudget, 1, 2000, DEFAULT_EXACTNESS_CONFIG.anchorBudget),
		maxValueChars: clampInt(source.maxValueChars, 16, 4000, DEFAULT_EXACTNESS_CONFIG.maxValueChars),
		ledgerBudgetChars: clampInt(source.ledgerBudgetChars, 0, 200_000, DEFAULT_EXACTNESS_CONFIG.ledgerBudgetChars),
		ledgerPerMessageChars: clampInt(
			source.ledgerPerMessageChars,
			0,
			100_000,
			DEFAULT_EXACTNESS_CONFIG.ledgerPerMessageChars,
		),
		supersedes: typeof source.supersedes === "boolean" ? source.supersedes : DEFAULT_EXACTNESS_CONFIG.supersedes,
	};
}

/**
 * The handoff guards. Each clause exists because its absence is a measured
 * failure mode, and each is addressed by the id the tests pin:
 * `reference-only`, `latest-user-wins`, `reverse-signals`, `memory-authoritative`,
 * `tools-active`.
 */
export const HANDOFF_GUARDS: readonly { id: string; text: string }[] = [
	{
		id: "reference-only",
		text:
			"This checkpoint is a PROJECTION of the session, not the record. The original entries remain in the " +
			"transcript, append-only and authoritative: read them through the pointers below rather than treating " +
			"this text as the source.",
	},
	{
		id: "latest-user-wins",
		text:
			"If the newest user message contradicts anything in this checkpoint, the newest user message wins. " +
			"Do not act on an older instruction because it is the one this summary repeats.",
	},
	{
		id: "reverse-signals",
		text:
			'A "stop", "never mind", "cancel that", "do not do X" or equivalent in the transcript kills the ' +
			"corresponding in-flight work: do not continue it and do not resume it on your own initiative.",
	},
	{
		id: "memory-authoritative",
		text:
			"Persistent memory, project instructions (AGENTS.md) and standing rules are authoritative over this " +
			"summary, including anything the summary omits or paraphrases.",
	},
	{
		id: "tools-active",
		text:
			"All tools remain fully available and active: compaction removed context, not capability. Never claim a " +
			"tool is unavailable because a summary does not mention it — call it.",
	},
];

export interface RecoveryInput {
	transcriptPath?: string | null;
	sessionId?: string | null;
	firstKeptEntryId: string | null;
}

export function renderRecovery(input: RecoveryInput): string {
	const lines: string[] = [];
	lines.push("### Context recovery (the originals are intact; compaction is reversible)");
	lines.push(
		"Recover exact specifics from session history; do not guess. Compaction projects the session, it does " +
			"not delete it: every entry above this boundary is still in the transcript, append-only.",
	);
	if (input.transcriptPath) {
		lines.push(`- transcript: ${input.transcriptPath}`);
	} else if (input.sessionId) {
		lines.push(
			`- transcript: session file not exposed to the extension; session id ${input.sessionId} — locate it under ` +
				"the Pi agent sessions directory and read it there",
		);
	} else {
		lines.push(
			"- transcript: unavailable (no session file and no session id); ask for the session path before guessing",
		);
	}
	lines.push(
		`- compacted region: entries before ${input.firstKeptEntryId ?? "the first kept entry"}; later entries are ` +
			"the live context and are unchanged",
	);
	const target = input.transcriptPath ? `'${input.transcriptPath.replace(/'/g, `'\\''`)}'` : "<session-file>";
	lines.push(`- search: grep -F -- '<exact string>' ${target}`);
	return lines.join("\n");
}

export function renderGuards(): string {
	const lines: string[] = ["### Handoff guards (binding)"];
	for (const guard of HANDOFF_GUARDS) lines.push(`- [${guard.id}] ${guard.text}`);
	return lines.join("\n");
}

export interface AnchorSection {
	text: string;
	digest: string;
}

function formatDrops(drops: readonly AnchorDrop[]): string {
	if (drops.length === 0) return "none — every extracted value is listed above";
	const byReason = new Map<string, string[]>();
	for (const drop of drops) {
		const label =
			drop.reason === "cap"
				? "by category cap"
				: drop.reason === "budget"
					? "by total budget"
					: drop.reason === "superseded"
						? "carried only as SUPERSEDED in the supersedes section"
						: "as too long to carry whole";
		const list = byReason.get(label) ?? [];
		list.push(`${drop.category} ${drop.count}`);
		byReason.set(label, list);
	}
	return [...byReason.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([label, list]) => `${label}: ${list.join(", ")}`)
		.join("; ");
}

export function renderAnchorSection(index: AnchorIndex): AnchorSection {
	const lines: string[] = [];
	lines.push("### Exact values (copied byte-for-byte; never paraphrase, reflow or truncate)");
	const population = CATEGORY_ORDER.reduce((sum, category) => sum + index.totals[category]!, 0);
	lines.push(
		`population ${population} distinct value(s) across ${CATEGORY_ORDER.length} categories; ` +
			`${index.anchors.length} carried, ${population - index.anchors.length} dropped (counted below).`,
	);
	for (const category of CATEGORY_ORDER) {
		const values = index.anchors.filter((anchor) => anchor.category === category).map((anchor) => anchor.value);
		if (values.length === 0 && index.totals[category] === 0) continue;
		lines.push(
			`- ${category} (${index.emitted[category]} of ${index.totals[category]}): ${values.join(", ") || "[none]"}`
		);
	}
	lines.push(`dropped and counted (a drop is never silent): ${formatDrops(index.drops)}`);
	const text = lines.join("\n");
	return { text, digest: createHash("sha256").update(text, "utf8").digest("hex") };
}

export interface AppendixDetails {
	schema: 1;
	enabled: true;
	/** sha256 of the anchor section only, so a stable region yields a stable digest. */
	anchor_section_digest: string;
	anchors: {
		population: number;
		carried: number;
		per_category: Record<string, { shown: number; total: number }>;
		drops: AnchorDrop[];
	};
	ledger: {
		quoted: number;
		real_messages: number;
		not_quoted: number;
		chars: number;
		budget_chars: number;
		excluded_by_reason: Record<string, number>;
	};
	supersedes: {
		chains: number;
		multihop: number;
		/** Superseded values the model summary presents as current. Reported, not repaired. */
		resurrections: Resurrection[];
	};
	region: {
		segments: number;
		chars: number;
		available_chars: number;
		truncated: boolean;
		dropped_chars: number;
	};
	appendix_chars: number;
}

export interface Appendix {
	text: string;
	details: AppendixDetails | null;
	anchorSection: AnchorSection | null;
}

export interface AppendixInput {
	/** `preparation.messagesToSummarize` — the messages this compaction discards. */
	messages: readonly unknown[];
	/** The summary the model produced, for the resurrection scan only. */
	summary: string;
	firstKeptEntryId: string | null;
	transcriptPath?: string | null;
	sessionId?: string | null;
	config?: unknown;
	/** Scan cap for the flattened region. Default 4 MB. */
	regionMaxChars?: number;
}

const EMPTY: Appendix = { text: "", details: null, anchorSection: null };

/**
 * Build the appendix. Returns an empty appendix when the layer is disabled or the
 * region has no text, so callers can append `appendix.text` unconditionally.
 */
export function buildAppendix(input: AppendixInput): Appendix {
	const config = normaliseExactnessConfig(input.config);
	if (!config.enabled) return EMPTY;
	const region: Region = flattenRegion(input.messages, { maxChars: input.regionMaxChars });
	if (region.text.trim().length === 0) return EMPTY;

	const chains = extractSupersedeChains(region.text);
	const resolved = resolveChains(chains, region);
	const resurrections = scanResurrections(chains, input.summary);
	// A superseded value is not a current exact value. It is carried — marked — by the
	// supersedes section, and the exclusion is counted in the anchor accounting so
	// nothing disappears silently.
	const supersededValues = new Set(
		chains.flatMap((chain) => chain.hops.slice(0, -1).map((hop) => hop.value)),
	);

	const index = extractAnchorIndex(region.text, {
		budget: config.anchorBudget,
		maxValueChars: config.maxValueChars,
		excludeValues: supersededValues,
	});
	const anchorSection = renderAnchorSection(index);
	const ledger: Ledger = buildLedger(userTexts(input.messages), {
		budgetChars: config.ledgerBudgetChars,
		perMessageChars: config.ledgerPerMessageChars,
	});

	const blocks: string[] = [];
	blocks.push("## Deterministic checkpoint appendix (machine-extracted, not model-written)");
	blocks.push(
		"Generated in code from the compacted region; values are copied byte-for-byte, never paraphrased. Where this " +
			"appendix and the summary above disagree about an exact value, THIS APPENDIX WINS. Nothing was deleted — " +
			"the original entries are still in the transcript (see Context recovery).",
	);
	blocks.push(anchorSection.text);
	blocks.push(`anchor-section digest sha256: ${anchorSection.digest}`);
	blocks.push(renderLedger(ledger));
	if (config.supersedes) blocks.push(renderSupersedes(resolved));
	blocks.push(renderRecovery({
		transcriptPath: input.transcriptPath,
		sessionId: input.sessionId,
		firstKeptEntryId: input.firstKeptEntryId,
	}));
	blocks.push(renderGuards());
	const text = blocks.join("\n\n");

	const perCategory: Record<string, { shown: number; total: number }> = {};
	for (const category of CATEGORY_ORDER) {
		if (index.totals[category] === 0) continue;
		perCategory[category] = { shown: index.emitted[category]!, total: index.totals[category]! };
	}
	const population = CATEGORY_ORDER.reduce((sum, category) => sum + index.totals[category]!, 0);
	const multihop = resolved.filter((chain) => chain.hops.length >= 3).length;

	return {
		text,
		anchorSection,
		details: {
			schema: 1,
			enabled: true,
			anchor_section_digest: anchorSection.digest,
			anchors: {
				population,
				carried: index.anchors.length,
				per_category: perCategory,
				drops: index.drops,
			},
			ledger: {
				quoted: ledger.entries.length,
				real_messages: ledger.realMessages,
				not_quoted: ledger.notQuoted,
				chars: ledger.chars,
				budget_chars: ledger.budgetChars,
				excluded_by_reason: ledger.excludedByReason as Record<string, number>,
			},
			supersedes: { chains: resolved.length, multihop, resurrections },
			region: {
				segments: region.segments.length,
				chars: region.text.length,
				available_chars: region.availableChars,
				truncated: region.truncated,
				dropped_chars: region.droppedChars,
			},
			appendix_chars: text.length,
		},
	};
}
