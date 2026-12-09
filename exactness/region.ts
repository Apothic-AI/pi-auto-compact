/**
 * Flatten the compacted region into text, deterministically.
 *
 * WHY THE RAW MESSAGES AND NOT PI'S SERIALISATION. Phase 0's harness scores a
 * summary against `serializeConversation(convertToLlm(...))`, which truncates
 * every tool result to 2000 characters — so any exact value deeper inside a tool
 * output is invisible to that measurement. This layer exists to preserve values
 * for the continuation, so it reads the messages as they are, untruncated. The
 * consequence to keep straight: the exactness layer can carry a value that the
 * Phase 0 harness never counted, so a Phase 0 score is a FLOOR on what this layer
 * covers, not a census.
 *
 * The scan is capped (default 4 MB) so a pathological tool result cannot stall a
 * compaction. The cap is never silent: `truncated`/`droppedChars` are reported
 * into the checkpoint's details.
 */

export type RegionRole = "user" | "assistant" | "toolResult" | "custom" | "other";
export type SegmentKind = "text" | "thinking" | "tool-call" | "tool-result";

export interface RegionSegment {
	/** Index of the message this segment came from. */
	messageIndex: number;
	role: RegionRole;
	kind: SegmentKind;
	/** Message timestamp in epoch ms, null when the message carries none. */
	timestampMs: number | null;
	/** Segment text, byte-identical to the source content block. */
	text: string;
	/** Offset of this segment inside `Region.text`. */
	start: number;
}

export interface Region {
	segments: RegionSegment[];
	/** Segments joined with "\n" in message order. This is what anchors are extracted from. */
	text: string;
	/** Total characters available before the scan cap. */
	availableChars: number;
	/** True when the scan cap dropped content. */
	truncated: boolean;
	droppedChars: number;
}

export interface FlattenOptions {
	/** Maximum characters scanned across all segments. Default 4_000_000. */
	maxChars?: number;
}

const DEFAULT_MAX_CHARS = 4_000_000;

function roleOf(message: unknown): RegionRole {
	const role = (message as { role?: unknown }).role;
	if (role === "user" || role === "assistant" || role === "toolResult" || role === "custom") return role;
	return "other";
}

function timestampOf(message: unknown): number | null {
	const timestamp = (message as { timestamp?: unknown }).timestamp;
	if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp;
	return null;
}

function blockText(block: unknown): { kind: SegmentKind; text: string } | null {
	if (!block || typeof block !== "object") return null;
	const typed = block as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
	switch (typed.type) {
		case "text":
			return typeof typed.text === "string" && typed.text.length > 0
				? { kind: "text", text: typed.text }
				: null;
		case "thinking":
			return typeof typed.thinking === "string" && typed.thinking.length > 0
				? { kind: "thinking", text: typed.thinking }
				: null;
		case "toolCall":
		case "tool-call":
		case "tool_use": {
			// The arguments are where a command's exact path/port/flag actually lives.
			const args = typed.arguments;
			if (args === undefined) return null;
			const serialised = typeof args === "string" ? args : JSON.stringify(args);
			return serialised.length > 0 ? { kind: "tool-call", text: serialised } : null;
		}
		default:
			return null;
	}
}

/** Flatten one message into candidate segments, in content order. */
function segmentsForMessage(message: unknown, messageIndex: number): RegionSegment[] {
	const role = roleOf(message);
	const timestampMs = timestampOf(message);
	const content = (message as { content?: unknown }).content;
	const out: RegionSegment[] = [];
	const push = (kind: SegmentKind, text: string): void => {
		out.push({ messageIndex, role, kind, timestampMs, text, start: 0 });
	};
	if (typeof content === "string") {
		if (content.length > 0) push("text", content);
		return out;
	}
	if (!Array.isArray(content)) return out;
	for (const block of content) {
		const extracted = blockText(block);
		if (!extracted) continue;
		// A tool result's text blocks are still "tool-result" for provenance purposes.
		const kind: SegmentKind =
			role === "toolResult" && extracted.kind === "text" ? "tool-result" : extracted.kind;
		push(kind, extracted.text);
	}
	return out;
}

export function flattenRegion(messages: readonly unknown[], options: FlattenOptions = {}): Region {
	const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
	const segments: RegionSegment[] = [];
	let text = "";
	let available = 0;
	let dropped = 0;
	for (let index = 0; index < messages.length; index += 1) {
		for (const segment of segmentsForMessage(messages[index], index)) {
			available += segment.text.length + (segments.length > 0 ? 1 : 0);
			const separator = segments.length > 0 ? "\n" : "";
			if (text.length + separator.length + segment.text.length > maxChars) {
				dropped += segment.text.length + separator.length;
				continue;
			}
			const start = text.length + separator.length;
			text += separator + segment.text;
			segments.push({ ...segment, start });
		}
	}
	return {
		segments,
		text,
		availableChars: available,
		truncated: dropped > 0,
		droppedChars: dropped,
	};
}

/** The segment that contains an offset, or null. Deterministic binary search. */
export function segmentAt(region: Region, offset: number): RegionSegment | null {
	let low = 0;
	let high = region.segments.length - 1;
	let found: RegionSegment | null = null;
	while (low <= high) {
		const mid = (low + high) >> 1;
		const segment = region.segments[mid]!;
		if (segment.start <= offset) {
			found = segment;
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	return found;
}

/** Verbatim user-role texts, in region order, with their message index and timestamp. */
export interface UserText {
	messageIndex: number;
	timestampMs: number | null;
	text: string;
}

export function userTexts(messages: readonly unknown[]): UserText[] {
	const out: UserText[] = [];
	for (let index = 0; index < messages.length; index += 1) {
		const message = messages[index];
		if (roleOf(message) !== "user") continue;
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") {
			if (content.length > 0) out.push({ messageIndex: index, timestampMs: timestampOf(message), text: content });
			continue;
		}
		if (!Array.isArray(content)) continue;
		const parts: string[] = [];
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const typed = block as { type?: unknown; text?: unknown };
			if (typed.type === "text" && typeof typed.text === "string" && typed.text.length > 0) {
				parts.push(typed.text);
			}
		}
		if (parts.length > 0) {
			out.push({ messageIndex: index, timestampMs: timestampOf(message), text: parts.join("\n") });
		}
	}
	return out;
}
