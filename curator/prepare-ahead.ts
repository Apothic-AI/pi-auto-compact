/**
 * Prepare-ahead controller (Phase 3, item 14).
 *
 * At a configurable margin BELOW the compaction trigger, a summary of the region
 * that a compaction would discard is produced in the background from a COPY of
 * the request. The live transcript and cache are untouched: the copy is an array
 * of the same immutable messages, and the provider call only reads them.
 *
 * At the trigger the candidate is spliced ONLY when every validity check passes.
 * Otherwise it is discarded, counted, priced, and a synchronous summary is made.
 * The budget is explicit (`maxDiscarded`) and the realised waste is reported as a
 * number, because a prepare-ahead that wastes most of its candidates is a cost
 * regression wearing a latency win.
 *
 * The controller never calls a model itself. `produce` is injected, so every arm
 * below is exercisable without a provider.
 */
import type { Message } from "@earendil-works/pi-ai/compat";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import type { CheckpointPreparation } from "./checkpoint.ts";
import type { CacheIdenticalPrefix } from "./request.ts";
import {
	DEFAULT_PREPARE_AHEAD_CONFIG,
	type PrepareAheadConfig,
	type PrepareAheadEvent,
	type PrepareAheadLogRecord,
	type PrepareAheadStats,
	type PreparedCandidate,
	type SummaryUsage,
	type ValidityResult,
} from "./types.ts";
import { entryDigest, validateCandidate } from "./validity.ts";

export interface ProducedSummary {
	summary: string;
	usage: SummaryUsage;
	rawUsage?: unknown;
	fileOps: { readFiles: string[]; modifiedFiles: string[] };
	calls: number;
	durationMs: number;
}

export interface PrepareJob {
	percent: number;
	threshold: number;
	willContinue: boolean;
	completed: boolean;
	alreadyCompacting: boolean;
	turnIndex: number | undefined;
	generation: number;
	modelKey: string;
	promptVersion: string;
	authFingerprint: string | null;
	nowMs: number;
	prefix: CacheIdenticalPrefix;
	entries: readonly ProjectedSessionEntry[];
	preparation: CheckpointPreparation;
	produce: (signal: AbortSignal) => Promise<ProducedSummary>;
	/** Estimated request tokens, for the stats row only. */
	estimatedRequestTokens: number;
}

export type MaybePrepareResult =
	| { started: true; candidateId: number }
	| { started: false; skipped: string };

export interface TakeInput {
	generation: number;
	modelKey: string;
	promptVersion: string;
	authFingerprint: string | null;
	entries: readonly ProjectedSessionEntry[];
	llmMessages: readonly Message[];
	nowMs: number;
}

export type TakeResult =
	| { kind: "none" }
	| { kind: "spliced"; candidate: PreparedCandidate; validity: ValidityResult }
	| { kind: "discarded"; candidate: PreparedCandidate; validity: ValidityResult };

export interface PrepareAheadDeps {
	config: () => PrepareAheadConfig;
	log?: (record: PrepareAheadLogRecord) => void;
	now?: () => number;
}

export class PrepareAhead {
	private candidate: PreparedCandidate | null = null;
	private inFlight = false;
	private currentAbort: AbortController | null = null;
	private nextId = 1;
	private lastPrepareTurn: number | null = null;
	private budgetExhausted = false;

	private prepared = 0;
	private spliced = 0;
	private discarded = 0;
	private failed = 0;
	private preparedCostUsd = 0;
	private usedCostUsd = 0;
	private discardedCostUsd = 0;
	private discardedInputTokens = 0;
	private discardedCachedTokens = 0;
	private discardedOutputTokens = 0;
	private discardedByReason: Record<string, number> = {};
	private windowFallbacks = 0;

	private readonly deps: PrepareAheadDeps;

	constructor(deps: PrepareAheadDeps) {
		this.deps = deps;
	}

	private emit(event: PrepareAheadEvent, extra: Partial<PrepareAheadLogRecord> = {}): void {
		const record: PrepareAheadLogRecord = {
			at: this.deps.now?.() ?? Date.now(),
			event,
			...extra,
		};
		try {
			this.deps.log?.(record);
		} catch {
			// The ledger is evidence, never a reason to break a turn.
		}
	}

	/** Start a background candidate when the margin and every guard allow it. */
	maybePrepare(job: PrepareJob): MaybePrepareResult {
		const config = this.deps.config();
		const skip = (reason: string): MaybePrepareResult => ({ started: false, skipped: reason });

		if (!config.enabled) return skip("disabled");
		if (!job.willContinue) return skip("run will not continue");
		if (!job.completed) return skip("turn outcome is not completed");
		if (job.alreadyCompacting) return skip("a compaction draft already exists");
		if (job.percent >= job.threshold) return skip("at or over the trigger; splice instead");
		const floor = job.threshold - Math.max(0, config.marginPercent);
		if (job.percent < floor) return skip(`below the ${config.marginPercent}% margin`);
		if (this.budgetExhausted) return skip("discard budget exhausted");
		if (this.candidate) return skip("a candidate is already prepared");
		if (this.inFlight) return skip("a prepare is already in flight");
		if (
			this.lastPrepareTurn !== null &&
			job.turnIndex !== undefined &&
			job.turnIndex - this.lastPrepareTurn < Math.max(0, config.minTurnsBetweenPrepares)
		) {
			return skip("minTurnsBetweenPrepares not reached");
		}

		// Region covered by the candidate: everything a compaction would discard at
		// this instant. This is the COPY: ids + digests + the message array, not a live
		// reference.
		let prevCompactionIndex = -1;
		job.entries.forEach((entry, index) => {
			if (prevCompactionIndex === -1 && entry.sourceEntry.type === "compaction" && entry.messages.length > 0) {
				prevCompactionIndex = index;
			}
		});
		const start = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0;
		const keptIndex = job.entries.findIndex(
			(entry) => entry.sourceEntry.id === job.preparation.firstKeptEntryId,
		);
		if (keptIndex < 0) return skip("the planned cut entry is absent");
		const region: PreparedCandidate["region"] = [];
		for (let index = start; index < keptIndex; index++) {
			const entry = job.entries[index]!;
			if (entry.sourceEntry.type === "compaction") continue;
			if (!entry.sourceEntry.id) continue;
			region.push({ id: entry.sourceEntry.id, digest: entryDigest(entry) });
		}
		if (region.length === 0) return skip("the region has no entries");
		const keptEntry = job.entries[keptIndex]!;
		const regionMessages: readonly unknown[] = [
			...(job.preparation.messagesToSummarize as readonly unknown[]),
			...(job.preparation.turnPrefixMessages as readonly unknown[]),
		];

		const candidateId = this.nextId++;
		this.inFlight = true;
		this.lastPrepareTurn = job.turnIndex ?? null;
		const abort = new AbortController();
		this.currentAbort = abort;
		const timer = setTimeout(() => abort.abort(), Math.max(1000, config.timeoutMs));
		if (typeof (timer as { unref?: () => void }).unref === "function") {
			(timer as { unref: () => void }).unref();
		}
		const startedAt = this.deps.now?.() ?? Date.now();

		void (async () => {
			try {
				const produced = await job.produce(abort.signal);
				if (abort.signal.aborted) {
					this.failed += 1;
					this.emit("failed", { candidateId, detail: "background summary aborted (timeout or session end)" });
					return;
				}
				this.candidate = {
					id: candidateId,
					preparedAtMs: this.deps.now?.() ?? Date.now(),
					generation: job.generation,
					modelKey: job.modelKey,
					promptVersion: job.promptVersion,
					authFingerprint: job.authFingerprint,
					prefixDigest: job.prefix.digest,
					prefixMessages: job.prefix.messageCount,
					estimatedRequestTokens: job.estimatedRequestTokens,
					region,
					regionMessages,
					firstKeptEntryId: job.preparation.firstKeptEntryId,
					firstKeptDigest: entryDigest(keptEntry),
					tokensBefore: job.preparation.tokensBefore,
					summary: produced.summary,
					usage: produced.usage,
					rawUsage: produced.rawUsage,
					fileOps: produced.fileOps,
					calls: produced.calls,
					durationMs: produced.durationMs || (this.deps.now?.() ?? Date.now()) - startedAt,
				};
				this.prepared += 1;
				this.preparedCostUsd += produced.usage.costUsd;
				this.emit("prepared", { candidateId, usage: produced.usage });
			} catch (error) {
				this.failed += 1;
				this.emit("failed", {
					candidateId,
					detail: error instanceof Error ? error.message : String(error),
				});
			} finally {
				clearTimeout(timer);
				if (this.currentAbort === abort) this.currentAbort = null;
				this.inFlight = false;
			}
		})();

		return { started: true, candidateId };
	}

	/** Decide the candidate at the compaction boundary. Never waits on an in-flight call. */
	take(input: TakeInput): TakeResult {
		const config = this.deps.config();
		if (!this.candidate) return { kind: "none" };
		const validity = validateCandidate({
			candidate: this.candidate,
			generation: input.generation,
			modelKey: input.modelKey,
			promptVersion: input.promptVersion,
			authFingerprint: input.authFingerprint,
			entries: input.entries,
			llmMessages: input.llmMessages,
			nowMs: input.nowMs,
			maxAgeMs: config.maxCandidateAgeMs,
		});
		const candidate = this.candidate;
		this.candidate = null;
		if (validity.valid) {
			this.spliced += 1;
			this.usedCostUsd += candidate.usage.costUsd;
			this.emit("spliced", { candidateId: candidate.id, usage: candidate.usage });
			return { kind: "spliced", candidate, validity };
		}
		this.discard(candidate, validity);
		return { kind: "discarded", candidate, validity };
	}

	/** Drop a candidate without a boundary decision (session reset, config off). */
	discardActive(reasons: string[], detail = "discarded outside a compaction boundary"): void {
		if (!this.candidate) return;
		const candidate = this.candidate;
		this.candidate = null;
		const validity: ValidityResult = {
			valid: false,
			reasons: ["session-generation"],
			details: [detail],
		};
		this.discard(candidate, validity, reasons);
	}

	private discard(candidate: PreparedCandidate, validity: ValidityResult, labels?: string[]): void {
		this.discarded += 1;
		this.discardedCostUsd += candidate.usage.costUsd;
		this.discardedInputTokens += candidate.usage.input;
		this.discardedCachedTokens += candidate.usage.cacheRead;
		this.discardedOutputTokens += candidate.usage.output;
		const reasons = labels ?? validity.reasons;
		for (const reason of reasons) {
			this.discardedByReason[reason] = (this.discardedByReason[reason] ?? 0) + 1;
		}
		this.emit("discarded", {
			candidateId: candidate.id,
			reasons,
			usage: candidate.usage,
			discardedCostUsd: this.discardedCostUsd,
			detail: validity.details.join("; "),
		});
		const config = this.deps.config();
		if (!this.budgetExhausted && this.discarded >= Math.max(0, config.maxDiscarded)) {
			this.budgetExhausted = true;
			this.emit("budget-exhausted", { discardedCostUsd: this.discardedCostUsd });
		}
	}

	recordWindowFallback(reason: string): void {
		this.windowFallbacks += 1;
		this.emit("window-fallback", { detail: reason });
	}

	stats(): PrepareAheadStats {
		const now = this.deps.now?.() ?? Date.now();
		return {
			enabled: this.deps.config().enabled,
			active: this.candidate
				? {
						id: this.candidate.id,
						ageMs: now - this.candidate.preparedAtMs,
						estimatedRequestTokens: this.candidate.estimatedRequestTokens,
					}
				: null,
			inFlight: this.inFlight,
			prepared: this.prepared,
			spliced: this.spliced,
			discarded: this.discarded,
			failed: this.failed,
			preparedCostUsd: this.preparedCostUsd,
			usedCostUsd: this.usedCostUsd,
			discardedCostUsd: this.discardedCostUsd,
			discardedInputTokens: this.discardedInputTokens,
			discardedCachedTokens: this.discardedCachedTokens,
			discardedOutputTokens: this.discardedOutputTokens,
			discardedByReason: { ...this.discardedByReason },
			wastedFraction: this.prepared === 0 ? null : this.discardedCostUsd / Math.max(this.preparedCostUsd, Number.EPSILON),
			discardRate:
				this.spliced + this.discarded === 0 ? null : this.discarded / (this.spliced + this.discarded),
			budgetExhausted: this.budgetExhausted,
			windowFallbacks: this.windowFallbacks,
			coverage: 1,
		};
	}

	/** One short line for the status bar / command output. */
	describe(): string {
		const stats = this.stats();
		const parts = [
			`prepared ${stats.prepared}`,
			`spliced ${stats.spliced}`,
			`discarded ${stats.discarded}`,
			`failed ${stats.failed}`,
		];
		if (stats.discarded > 0) {
			const reasons = Object.entries(stats.discardedByReason)
				.map(([reason, count]) => `${reason}=${count}`)
				.join(",");
			parts.push(`discard reasons ${reasons}`);
			parts.push(
				`wasted $${stats.discardedCostUsd.toFixed(6)} / $${stats.preparedCostUsd.toFixed(6)}` +
					` (${((stats.wastedFraction ?? 0) * 100).toFixed(1)}%)`,
			);
			parts.push(
				`discarded tokens ${stats.discardedInputTokens + stats.discardedCachedTokens + stats.discardedOutputTokens}`,
			);
		}
		if (stats.budgetExhausted) parts.push("BUDGET EXHAUSTED");
		if (stats.windowFallbacks > 0) parts.push(`aux window fallbacks ${stats.windowFallbacks}`);
		return parts.join(" · ");
	}

	/** Abort a background call and forget any candidate; counters are reset for a new session. */
	resetSession(): void {
		try {
			this.currentAbort?.abort();
		} catch {
			// ignore
		}
		this.currentAbort = null;
		this.candidate = null;
		this.inFlight = false;
		this.nextId = 1;
		this.lastPrepareTurn = null;
		this.budgetExhausted = false;
		this.prepared = 0;
		this.spliced = 0;
		this.discarded = 0;
		this.failed = 0;
		this.preparedCostUsd = 0;
		this.usedCostUsd = 0;
		this.discardedCostUsd = 0;
		this.discardedInputTokens = 0;
		this.discardedCachedTokens = 0;
		this.discardedOutputTokens = 0;
		this.discardedByReason = {};
		this.windowFallbacks = 0;
	}

	destroy(): void {
		try {
			this.currentAbort?.abort();
		} catch {
			// ignore
		}
		this.currentAbort = null;
		this.candidate = null;
		this.inFlight = false;
	}
}

export { DEFAULT_PREPARE_AHEAD_CONFIG };
