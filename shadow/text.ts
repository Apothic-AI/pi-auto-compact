/**
 * The text a summary is actually generated from.
 *
 * Pi serialises `preparation.messagesToSummarize` through
 * `serializeConversation(convertToLlm(...))`, which truncates every tool result
 * to TOOL_RESULT_MAX_CHARS (2000). Anchors that live deeper inside a tool output
 * are therefore NOT visible to any summariser, so this module uses Pi's own
 * serialiser rather than a hand-rolled one: extracting anchors from the raw
 * messages would charge the summariser for text it never saw.
 */
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

type SerialisableMessages = Parameters<typeof serializeConversation>[0];

export function serialiseRegion(messages: AgentMessage[]): string {
	// convertToLlm narrows AgentMessage[] to the provider-facing Message[] that
	// Pi's own compaction path serialises.
	return serializeConversation(convertToLlm(messages) as unknown as SerialisableMessages);
}

/** Convenience: region text as lines, preserving order. */
export function regionLines(text: string): string[] {
	return text.split("\n");
}

/**
 * Extract the user-role text of the region, verbatim, in order. Constraint
 * extraction is scoped to user-role messages because in this fleet the leader's
 * brief arrives on the user role; assistant restatements are not standing rules.
 */
export function userRoleTexts(messages: AgentMessage[]): string[] {
	const out: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") {
			out.push(content);
			continue;
		}
		if (!Array.isArray(content)) continue;
		const parts: string[] = [];
		for (const block of content) {
			if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
				const text = (block as { text?: unknown }).text;
				if (typeof text === "string") parts.push(text);
			}
		}
		if (parts.length > 0) out.push(parts.join("\n"));
	}
	return out;
}
