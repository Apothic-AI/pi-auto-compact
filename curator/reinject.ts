/**
 * Live re-injection (Phase 4, item 16).
 *
 * At compaction, facts that have a live source of truth are RE-DERIVED from that
 * source and appended to the checkpoint — never summarised from history, because
 * a summary of them is stale the moment it is written. Standing instructions,
 * bead/goal state, git status, live background lanes, recent files, invoked
 * skills. Anything the model merely *said* about those things is not trusted.
 *
 * NEGATIVE STATE is part of the snapshot: already-read, already-tried,
 * already-ruled-out. Without it a compacted lane re-reads what it already read
 * and re-does work it already did (the compact-forget-refetch loop).
 *
 * BOUNDED AND DETERMINISTIC. Every item carries a per-item token cap and the
 * whole block a total cap; recent files above a byte cap are path-only (their
 * content is never read into the block). Order is fixed, duplicates are removed
 * preserving first occurrence, and no clock or random source is consulted — the
 * same snapshot always produces byte-identical text. The caller gathers the
 * snapshot from live stores at compaction time; this module never calls out.
 *
 * A prepared-ahead candidate therefore never carries re-injection: it is built
 * at splice time from the stores as they are THEN, which is the point.
 */

export interface ReinjectConfig {
	/** Opt-in until Phase 6: unset means no re-injection block is appended. */
	enabled: boolean;
	/** Standing instructions from the live config store (config file, re-read per compaction). */
	standingInstructions: string[];
	/** Bead id whose live state (`bd show`) is re-derived; null = unset. */
	beadId: string | null;
	perItemCapTokens: number;
	totalCapTokens: number;
	/** Recent-file content above this byte size is path-only. */
	fileSizeCapBytes: number;
	maxRecentFiles: number;
	maxSkills: number;
	maxNegativeItems: number;
}

export const DEFAULT_REINJECT_CONFIG: ReinjectConfig = {
	enabled: false,
	standingInstructions: [],
	beadId: null,
	perItemCapTokens: 2_000,
	totalCapTokens: 8_000,
	fileSizeCapBytes: 200_000,
	maxRecentFiles: 20,
	maxSkills: 10,
	maxNegativeItems: 50,
};

export interface ReinjectFile {
	path: string;
	sizeBytes?: number | null;
	/** Content excerpt, included only at or below the size cap. */
	content?: string | null;
}

export interface NegativeState {
	alreadyRead?: readonly string[];
	alreadyTried?: readonly string[];
	alreadyRuledOut?: readonly string[];
}

export interface ReinjectSnapshot {
	standingInstructions?: readonly string[];
	/** Live-formatted bead state (status/title/assignee/lease lines). */
	beadState?: string | null;
	/** Live-formatted goal state for the active bead. */
	goalState?: string | null;
	gitStatus?: string | null;
	backgroundLanes?: readonly string[];
	recentFiles?: readonly ReinjectFile[];
	skills?: readonly string[];
	negativeState?: NegativeState;
}

export type ReinjectItemKind =
	| "standing-instruction"
	| "bead-state"
	| "goal-state"
	| "git-status"
	| "background-lanes"
	| "recent-file"
	| "skill"
	| "already-read"
	| "already-tried"
	| "already-ruled-out";

export interface ReinjectItem {
	kind: ReinjectItemKind;
	text: string;
	estimatedTokens: number;
	truncated: boolean;
	/** True only for recent files rendered path-only above the size cap. */
	pathOnly: boolean;
}

export interface ReinjectResult {
	/** The rendered block, or "" when disabled / nothing live to inject. */
	text: string;
	items: ReinjectItem[];
	/** Estimated tokens charged against the total cap (header + headings + items). */
	totalEstimatedTokens: number;
	perItemCapTokens: number;
	totalCapTokens: number;
	/** Kinds dropped because the total cap was exhausted, in order. */
	dropped: ReinjectItemKind[];
}

const HEADER = "## Live re-injection (re-derived at compaction time)";
const TRUNCATION_MARKER = " …[truncated]";

export function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

function capText(text: string, capTokens: number): { text: string; truncated: boolean } {
	if (estimateTextTokens(text) <= capTokens) return { text, truncated: false };
	const maxChars = Math.max(0, capTokens * 4 - TRUNCATION_MARKER.length);
	return { text: text.slice(0, maxChars) + TRUNCATION_MARKER, truncated: true };
}

function dedupePreserveOrder(values: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const trimmed = value.trim();
		if (trimmed.length === 0 || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function positiveInt(value: number, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeInt(value: number, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

interface Candidate {
	kind: ReinjectItemKind;
	text: string;
	pathOnly: boolean;
}

function buildCandidates(snapshot: ReinjectSnapshot, config: ReinjectConfig): Candidate[] {
	const candidates: Candidate[] = [];
	const push = (kind: ReinjectItemKind, text: string | null | undefined, pathOnly = false): void => {
		if (typeof text !== "string" || text.trim().length === 0) return;
		candidates.push({ kind, text: text.trim(), pathOnly });
	};

	for (const instruction of snapshot.standingInstructions ?? []) {
		push("standing-instruction", instruction);
	}
	push("bead-state", snapshot.beadState);
	push("goal-state", snapshot.goalState);
	push("git-status", snapshot.gitStatus);

	const lanes = dedupePreserveOrder(snapshot.backgroundLanes ?? []);
	if (lanes.length > 0) push("background-lanes", lanes.join("\n"));

	const maxFiles = nonNegativeInt(config.maxRecentFiles, DEFAULT_REINJECT_CONFIG.maxRecentFiles);
	const seenPaths = new Set<string>();
	let fileCount = 0;
	for (const file of snapshot.recentFiles ?? []) {
		if (fileCount >= maxFiles) break;
		const path = typeof file.path === "string" ? file.path.trim() : "";
		if (path.length === 0 || seenPaths.has(path)) continue;
		seenPaths.add(path);
		fileCount += 1;
		const size = typeof file.sizeBytes === "number" && Number.isFinite(file.sizeBytes) ? file.sizeBytes : null;
		const aboveCap = size !== null && size > Math.max(0, config.fileSizeCapBytes);
		if (aboveCap) {
			push("recent-file", `${path} — path-only (size ${size} B exceeds the ${Math.max(0, config.fileSizeCapBytes)} B cap)`, true);
		} else if (typeof file.content === "string" && file.content.length > 0) {
			push("recent-file", `${path}\n${file.content}`);
		} else {
			push("recent-file", size !== null ? `${path} (${size} B)` : path);
		}
	}

	const maxSkills = nonNegativeInt(config.maxSkills, DEFAULT_REINJECT_CONFIG.maxSkills);
	for (const skill of dedupePreserveOrder(snapshot.skills ?? []).slice(0, maxSkills)) {
		push("skill", skill);
	}

	const negative = snapshot.negativeState;
	const maxNegative = nonNegativeInt(config.maxNegativeItems, DEFAULT_REINJECT_CONFIG.maxNegativeItems);
	const negativeKinds: Array<{ kind: ReinjectItemKind; values?: readonly string[] }> = [
		{ kind: "already-read", values: negative?.alreadyRead },
		{ kind: "already-tried", values: negative?.alreadyTried },
		{ kind: "already-ruled-out", values: negative?.alreadyRuledOut },
	];
	for (const { kind, values } of negativeKinds) {
		const lines = dedupePreserveOrder(values ?? []).slice(0, maxNegative);
		if (lines.length > 0) push(kind, lines.join("\n"));
	}

	return candidates;
}

/**
 * Render the bounded re-injection block for one live snapshot.
 *
 * Items are charged per-item first (truncated at the cap), then admitted in
 * fixed order while the total cap (header + headings + items) allows. An item
 * that does not fit the remaining budget is dropped and named in `dropped`;
 * smaller later items may still fit. Nothing is sampled from the middle.
 */
export function buildReinjection(snapshot: ReinjectSnapshot, config: ReinjectConfig): ReinjectResult {
	const perItemCap = positiveInt(config.perItemCapTokens, DEFAULT_REINJECT_CONFIG.perItemCapTokens);
	const totalCap = positiveInt(config.totalCapTokens, DEFAULT_REINJECT_CONFIG.totalCapTokens);
	const empty: ReinjectResult = {
		text: "",
		items: [],
		totalEstimatedTokens: 0,
		perItemCapTokens: perItemCap,
		totalCapTokens: totalCap,
		dropped: [],
	};
	if (!config.enabled) return empty;

	const candidates = buildCandidates(snapshot, config);
	if (candidates.length === 0) return empty;

	let used = estimateTextTokens(HEADER);
	const items: ReinjectItem[] = [];
	const dropped: ReinjectItemKind[] = [];
	for (const candidate of candidates) {
		const capped = capText(candidate.text, perItemCap);
		const headingCost = estimateTextTokens(`\n\n### ${candidate.kind}\n`) + 2;
		const cost = estimateTextTokens(capped.text) + headingCost;
		if (used + cost > totalCap) {
			dropped.push(candidate.kind);
			continue;
		}
		used += cost;
		items.push({
			kind: candidate.kind,
			text: capped.text,
			estimatedTokens: estimateTextTokens(capped.text),
			truncated: capped.truncated,
			pathOnly: candidate.pathOnly,
		});
	}
	if (items.length === 0) return { ...empty, dropped };

	const text = [HEADER, ...items.map((item) => `### ${item.kind}\n${item.text}`)].join("\n\n");
	return {
		text,
		items,
		totalEstimatedTokens: estimateTextTokens(text),
		perItemCapTokens: perItemCap,
		totalCapTokens: totalCap,
		dropped,
	};
}

/** Every string reachable under text/content/message keys, in document order (depth-bounded). */
export function collectMessageLines(messages: readonly unknown[], maxDepth = 6): string[] {
	const lines: string[] = [];
	const visit = (value: unknown, depth: number): void => {
		if (depth > maxDepth) return;
		if (typeof value === "string") {
			for (const line of value.split("\n")) {
				const trimmed = line.trim();
				if (trimmed.length > 0) lines.push(trimmed);
			}
			return;
		}
		if (Array.isArray(value)) {
			for (const entry of value) visit(entry, depth + 1);
			return;
		}
		if (value && typeof value === "object") {
			const record = value as Record<string, unknown>;
			let consumed = false;
			for (const key of ["text", "content", "message"]) {
				if (typeof record[key] === "string") {
					visit(record[key], depth + 1);
					consumed = true;
				}
			}
			if (consumed) return;
			for (const entry of Object.values(record)) visit(entry, depth + 1);
		}
	};
	for (const message of messages) visit(message, 0);
	return lines;
}

const SKILL_PATTERNS: RegExp[] = [
	/\[skill:([^\]]+)\]/gi,
	/<skill[^>]*\bname\s*=\s*["']([^"']+)["']/gi,
	/\bskill\s*[:\-]\s*([A-Za-z0-9][A-Za-z0-9_.-]*)/gi,
];

/** Skill names invoked in the live messages, deduplicated in first-seen order. */
export function extractInvokedSkills(messages: readonly unknown[]): string[] {
	const found: string[] = [];
	for (const line of collectMessageLines(messages)) {
		for (const pattern of SKILL_PATTERNS) {
			pattern.lastIndex = 0;
			let match: RegExpExecArray | null;
			while ((match = pattern.exec(line)) !== null) {
				const name = match[1]?.trim();
				if (name) found.push(name);
			}
		}
	}
	return dedupePreserveOrder(found);
}

const RULED_OUT_PATTERN = /ruled out|already tried|do not retry|don't retry|already read|no longer needed/i;

/** Lines that record work already ruled out — the anti-refetch guard's raw material. */
export function extractRuledOutLines(messages: readonly unknown[]): string[] {
	return dedupePreserveOrder(
		collectMessageLines(messages)
			.filter((line) => RULED_OUT_PATTERN.test(line))
			.map((line) => line.slice(0, 300)),
	);
}

/** One line per tool call found anywhere in the messages: name plus a short argument sketch. */
export function extractToolActions(messages: readonly unknown[]): string[] {
	const actions: string[] = [];
	const visit = (value: unknown, depth: number): void => {
		if (depth > 6 || !value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const entry of value) visit(entry, depth + 1);
			return;
		}
		const record = value as Record<string, unknown>;
		if (record.type === "toolCall" && typeof record.name === "string") {
			let sketch = "";
			try {
				sketch = record.arguments === undefined ? "" : ` ${JSON.stringify(record.arguments).slice(0, 120)}`;
			} catch {
				sketch = "";
			}
			actions.push(`${record.name}${sketch}`);
			return;
		}
		for (const entry of Object.values(record)) visit(entry, depth + 1);
	};
	for (const message of messages) visit(message, 0);
	return dedupePreserveOrder(actions);
}
