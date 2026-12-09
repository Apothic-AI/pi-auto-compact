/**
 * Stale-fact / supersession scoring (Phase 0 measurement harness).
 *
 * Chain EXTRACTION now lives in `exactness/supersede.ts` and is re-exported here,
 * so the chain population the harness scores and the one the checkpoint resolves
 * are the same list. What stays here is scoring only.
 *
 * A slot is any key that takes two or more distinct values inside the compacted
 * region (a pin ref, a commit for the same label, a port, a threshold). The last
 * value is ACTIVE; every earlier value is SUPERSEDED and must not be presented as
 * current. Three or more distinct values is a multi-hop chain.
 */
import type { SupersessionChain, SupersessionMetric, SupersessionScore } from "./types.ts";
import {
	extractSupersedeChains,
	hasSupersessionMarker,
	toSupersessionChains,
} from "../exactness/supersede.ts";

/** Extract chains in the measurement shape (values / first / last). */
export function extractSupersessionChains(text: string): SupersessionChain[] {
	return toSupersessionChains(extractSupersedeChains(text));
}

export function scoreSupersession(chains: SupersessionChain[], summary: string): SupersessionMetric {
	const details: SupersessionScore[] = [];
	for (const chain of chains) {
		const active = chain.values[chain.values.length - 1]!;
		const superseded = chain.values.slice(0, -1);
		const resurrected: string[] = [];
		const marked: string[] = [];
		const absent: string[] = [];
		for (const value of superseded) {
			if (!summary.includes(value)) {
				absent.push(value);
				continue;
			}
			if (hasSupersessionMarker(summary, value)) marked.push(value);
			else resurrected.push(value);
		}
		details.push({
			chain,
			active_present: summary.includes(active),
			superseded_resurrected: resurrected,
			superseded_marked: marked,
			superseded_absent: absent,
		});
	}
	const activeCount = details.filter((detail) => detail.active_present).length;
	const resurrectedCount = details.filter((detail) => detail.superseded_resurrected.length > 0).length;
	const multihop = details.filter((detail) => detail.chain.values.length >= 3);
	const multihopActive = multihop.filter((detail) => detail.active_present).length;
	const multihopResurrected = multihop.filter((detail) => detail.superseded_resurrected.length > 0).length;
	return {
		determinism: "deterministic",
		population: chains.length,
		unit: "chains",
		active_present_rate: chains.length === 0 ? null : activeCount / chains.length,
		resurrection_rate: chains.length === 0 ? null : resurrectedCount / chains.length,
		multihop_population: multihop.length,
		multihop_active_present_rate: multihop.length === 0 ? null : multihopActive / multihop.length,
		multihop_resurrection_rate: multihop.length === 0 ? null : multihopResurrected / multihop.length,
		error_direction:
			"FAVOURS FALSE MISS (understates resurrections). Chains are detected only from literal json/kv/flag/" +
			"known-key forms, so a fact change stated ONLY in prose is invisible and the chain population is a FLOOR, " +
			"not a census. A resurrection counted here is real; an absence of resurrections is only absence in " +
			"literal forms.",
		details,
		note:
			"A chain counts as resurrected when a superseded value appears with no supersession marker within " +
			"90 characters. Slot detection is literal (json/kv/flag/known-key forms): a fact change stated " +
			"only in prose is invisible to this metric, so the population is a FLOOR, not a census.",
	};
}
