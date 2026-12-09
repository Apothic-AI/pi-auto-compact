/**
 * Types for the deterministic exactness layer.
 *
 * This layer runs in code, never through a model, and is appended to a
 * compaction checkpoint. `Anchor` and `AnchorCategory` are shared with the
 * Phase 0 measurement harness (`shadow/`), which re-exports them from here so
 * there is exactly one definition of "what counts as an exact value".
 */

export type AnchorCategory =
	| "bead"
	| "sha"
	| "branch"
	| "path"
	| "port"
	| "pr"
	| "number"
	| "error"
	| "url";

export interface Anchor {
	category: AnchorCategory;
	/** The exact string as it appears in the region. Always a substring of the region. */
	value: string;
	/** Occurrences in the extracted region text. */
	count: number;
	/** Character offset of the first occurrence. */
	first: number;
	/** Character offset of the last occurrence. */
	last: number;
}

export type SupersessionKind = "kv" | "flag" | "json" | "keyed";

/** A slot that took two or more distinct values inside the region. */
export interface SupersessionChain {
	slot: string;
	kind: SupersessionKind;
	/** Distinct values in first-appearance order; the last is the active value. */
	values: string[];
	first: number;
	last: number;
}

/** One hop of a supersession chain: a value plus where and when it appeared. */
export interface SupersedeHop {
	/** 1-based position in the chain. The highest sequence is the active value. */
	seq: number;
	value: string;
	first: number;
	last: number;
	/** Timestamp of the message that carried this value, null when unknown. */
	timestampMs: number | null;
}

export interface ResolvedChain {
	slot: string;
	kind: SupersessionKind;
	hops: SupersedeHop[];
	/** The last hop: the value that is current at the end of the region. */
	active: SupersedeHop;
}
