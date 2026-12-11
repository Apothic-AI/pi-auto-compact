/**
 * Failure discipline (Phase 4, item 18).
 *
 * A compaction that does not shrink the context, or whose result is inflated,
 * is ABORTED rather than checkpointed: splicing it would move the prefix,
 * break the cache, and buy nothing. The graded ladder then decides the next
 * rung — aux model, main (lane) one-shot, deterministic fallback summary,
 * and finally either fail-closed or warn-and-continue-uncompacted.
 *
 * THRASH CIRCUIT-BREAKER. Repeated no-progress compaction is stopped and the
 * dominant context consumer is surfaced by name, because the usual cause is
 * one giant consumer (a tool result, a log dump) that no summary can shrink.
 * Anti-thrash is judged on PROVIDER-REPORTED tokens: the breaker compares the
 * provider number before a compaction with the provider number after it, never
 * a heuristic estimate of either.
 *
 * Cooldowns are class-specific: an auth failure and a busy provider do not
 * deserve the same wait. Attempt keys make retries idempotent — the same
 * boundary attempted twice counts once. Every transition is observable via
 * `stats()`/`describe()` and the optional event sink (the extension's ledger).
 */

export type FailureClass =
	| "provider-error"
	| "no-progress"
	| "inflated-result"
	| "empty-result"
	| "auth"
	| "unknown-model"
	| "aborted";

export interface FailureConfig {
	/** Opt-in until Phase 6: unset means the single-attempt behaviour of earlier phases. */
	enabled: boolean;
	/** Total summary attempts at one boundary before the ladder is exhausted. */
	maxAttempts: number;
	/** Consecutive no-progress attempts that trip the breaker. */
	maxNoProgressAttempts: number;
	/** Minimum provider-token shrink a compaction must prove. */
	minShrinkTokens: number;
	/** Inflated-result ceiling in estimated tokens. 0 = the tokensBefore bound. */
	maxResultTokens: number;
	/** Character budget for the deterministic fallback summary. */
	fallbackMaxChars: number;
	/** Terminal rung: true = fail closed, false = warn and continue uncompacted. */
	failClosedOnExhaustion: boolean;
	/** Default cooldown after a trip, ms. */
	cooldownMs: number;
	/** Per-class cooldown overrides, ms. */
	cooldownMsByClass: Partial<Record<FailureClass, number>>;
}

export const DEFAULT_FAILURE_CONFIG: FailureConfig = {
	enabled: false,
	maxAttempts: 2,
	maxNoProgressAttempts: 3,
	minShrinkTokens: 1,
	maxResultTokens: 0,
	fallbackMaxChars: 8_000,
	failClosedOnExhaustion: false,
	cooldownMs: 30_000,
	cooldownMsByClass: {
		"provider-error": 30_000,
		"no-progress": 120_000,
		"inflated-result": 60_000,
		"empty-result": 30_000,
		auth: 300_000,
		"unknown-model": 300_000,
		aborted: 0,
	},
};

export function classifyFailure(error: unknown): FailureClass {
	const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
	if (/abort/i.test(message)) return "aborted";
	if (/not found in the model registry|unknown.*model|model.*not found/i.test(message)) return "unknown-model";
	if (/\b401\b|\b403\b|unauthori[sz]ed|invalid api key|authentication/i.test(message)) return "auth";
	if (/empty|nothing to summar|no (?:prior )?history/i.test(message)) return "empty-result";
	return "provider-error";
}

export function estimateSummaryTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

export interface ShrinkInput {
	/** Provider-reported tokens before compaction. */
	tokensBefore: number;
	/** Provider-reported tokens after compaction, when Pi has reported them. */
	tokensAfterProvider?: number | null;
	summaryText?: string | null;
	minShrinkTokens?: number;
	maxResultTokens?: number;
}

export interface ShrinkVerdict {
	ok: boolean;
	/** True when the produced summary is at least as large as what it replaces (or over the cap). */
	inflated: boolean;
	/** True when at least two failure classes apply is impossible; this names the no-shrink outcome. */
	noProgress: boolean;
	tokensBefore: number;
	tokensAfterProvider: number | null;
	summaryTokens: number;
	shrinkTokens: number | null;
	reason: string;
}

/**
 * Must-shrink / inflated-result verdict for one produced summary.
 *
 * With provider evidence after the compaction, the shrink is judged on those
 * provider numbers. Without them (the usual case at draft time, before Pi
 * reports the new usage), the summary's own estimated size is judged against
 * the provider-reported tokensBefore: a summary at least that large cannot
 * shrink anything, whatever produced it.
 */
export function evaluateShrink(input: ShrinkInput): ShrinkVerdict {
	const tokensBefore = Math.max(0, Math.floor(input.tokensBefore) || 0);
	const tokensAfter =
		typeof input.tokensAfterProvider === "number" && Number.isFinite(input.tokensAfterProvider)
			? Math.max(0, Math.floor(input.tokensAfterProvider))
			: null;
	const minShrink = Math.max(1, Math.floor(input.minShrinkTokens ?? 1) || 1);
	const maxResult = Math.max(0, Math.floor(input.maxResultTokens ?? 0) || 0);
	const summaryTokens = input.summaryText ? estimateSummaryTokens(input.summaryText) : 0;
	const inflatedByCap = maxResult > 0 && summaryTokens > maxResult;
	const inflatedBySize = tokensBefore > 0 && summaryTokens >= tokensBefore;
	const inflated = inflatedByCap || inflatedBySize;

	if (tokensBefore <= 0) {
		return {
			ok: false,
			inflated,
			noProgress: true,
			tokensBefore,
			tokensAfterProvider: tokensAfter,
			summaryTokens,
			shrinkTokens: null,
			reason: "no provider-reported tokens before compaction; there is nothing to shrink",
		};
	}
	if (tokensAfter !== null) {
		const shrinkTokens = tokensBefore - tokensAfter;
		const noProgress = shrinkTokens < minShrink;
		return {
			ok: !inflated && !noProgress,
			inflated,
			noProgress,
			tokensBefore,
			tokensAfterProvider: tokensAfter,
			summaryTokens,
			shrinkTokens,
			reason: inflated
				? `inflated result: summary is ~${summaryTokens} tokens${inflatedByCap ? ` (over the ${maxResult}-token cap)` : `, at least the ${tokensBefore} tokens it replaces`}`
				: noProgress
					? `no progress: provider tokens moved ${tokensBefore} -> ${tokensAfter} (shrink ${shrinkTokens} < ${minShrink})`
					: `shrank ${shrinkTokens} provider tokens`,
		};
	}
	return {
		ok: !inflated,
		inflated,
		noProgress: inflated,
		tokensBefore,
		tokensAfterProvider: null,
		summaryTokens,
		shrinkTokens: null,
		reason: inflated
			? `inflated result: summary is ~${summaryTokens} tokens${inflatedByCap ? ` (over the ${maxResult}-token cap)` : `, at least the ${tokensBefore} provider-reported tokens it replaces`}`
			: "provider post-compaction tokens unavailable; summary is smaller than the provider-reported context",
	};
}

/** The deterministic rung of the ladder: lifted lines, never a model call. */
export function deterministicFallbackSummary(
	lines: readonly string[],
	options: { maxChars?: number; reason?: string } = {},
): string {
	const maxChars = Math.max(200, Math.floor(options.maxChars ?? DEFAULT_FAILURE_CONFIG.fallbackMaxChars) || 8_000);
	const header = [
		"## Deterministic fallback checkpoint",
		"No model summary was available; the lines below are lifted verbatim from the compacted region, not summarised.",
		...(options.reason ? [`Reason: ${options.reason}`] : []),
		"",
	].join("\n");
	const seen = new Set<string>();
	const kept: string[] = [];
	let used = header.length;
	for (const raw of lines) {
		const line = typeof raw === "string" ? raw.trim().slice(0, 500) : "";
		if (line.length === 0 || seen.has(line)) continue;
		seen.add(line);
		if (used + line.length + 1 > maxChars) break;
		kept.push(line);
		used += line.length + 1;
	}
	return `${header}${kept.join("\n")}`;
}

/** Verbatim text lines lifted from arbitrary message shapes (depth-bounded walk). */
export function extractMessageLines(messages: readonly unknown[], maxDepth = 6): string[] {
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

export type LadderStep = "aux" | "main" | "deterministic-fallback" | "fail-closed" | "warn-continue";

export interface LadderPlan {
	steps: LadderStep[];
	terminal: "fail-closed" | "warn-continue";
}

/** aux -> main one-shot -> deterministic fallback -> terminal rung. */
export function planFailureLadder(input: {
	auxConfigured: boolean;
	failClosedOnExhaustion: boolean;
}): LadderPlan {
	const steps: LadderStep[] = [];
	if (input.auxConfigured) steps.push("aux");
	steps.push("main", "deterministic-fallback");
	const terminal: LadderPlan["terminal"] = input.failClosedOnExhaustion ? "fail-closed" : "warn-continue";
	steps.push(terminal);
	return { steps, terminal };
}

export function nextLadderStep(plan: LadderPlan, attempted: ReadonlySet<LadderStep>): LadderStep | undefined {
	return plan.steps.find((step) => !attempted.has(step));
}

export interface ContextConsumer {
	kind: string;
	tokens: number;
}

/** The largest consumer, ties broken by kind name so the answer is deterministic. */
export function dominantConsumer(consumers: readonly ContextConsumer[]): ContextConsumer | undefined {
	const valid = consumers.filter(
		(consumer) => consumer && typeof consumer.kind === "string" && Number.isFinite(consumer.tokens) && consumer.tokens > 0,
	);
	if (valid.length === 0) return undefined;
	return [...valid].sort((a, b) => b.tokens - a.tokens || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))[0];
}

export interface BreakerEvent {
	at: number;
	event: "failure" | "tripped" | "success-recorded" | "observation" | "cooldown-expired";
	failureClass?: FailureClass;
	attemptKey?: string;
	consecutiveNoProgress: number;
	providerTokens?: number;
	detail?: string;
}

export interface BreakerState {
	attempts: number;
	failuresByClass: Partial<Record<FailureClass, number>>;
	consecutiveNoProgress: number;
	tripped: boolean;
	tripClass: FailureClass | null;
	cooldownUntilMs: number | null;
	dominantConsumer: ContextConsumer | undefined;
	pendingObservation: boolean;
	claimedAttemptKeys: number;
}

export interface RecordFailureInput {
	failureClass: FailureClass;
	attemptKey?: string;
	detail?: string;
	consumers?: readonly ContextConsumer[];
	nowMs?: number;
}

export interface ProviderObservationInput {
	/** Provider-reported tokens at this boundary. */
	providerTokens: number;
	consumers?: readonly ContextConsumer[];
	nowMs?: number;
}

/**
 * The thrash circuit-breaker. Injected clock so every arm is deterministic.
 * Failed attempts and provider-observed no-shrink outcomes feed one streak;
 * a success resets it (once the provider confirms the shrink).
 */
export class ThrashBreaker {
	private maxNoProgressAttempts: number;
	private minShrinkTokens: number;
	private cooldownMs: number;
	private cooldownMsByClass: Partial<Record<FailureClass, number>>;
	private readonly nowFn: () => number;
	private readonly onEvent?: (event: BreakerEvent) => void;

	private attempts = 0;
	private failuresByClass: Partial<Record<FailureClass, number>> = {};
	private consecutiveNoProgress = 0;
	private cooldownUntilByClass: Partial<Record<FailureClass, number>> = {};
	private tripClass: FailureClass | null = null;
	private lastDominant: ContextConsumer | undefined;
	private pendingTokensBefore: number | null = null;
	private claimedKeys = new Set<string>();

	constructor(options: {
		config?: Partial<FailureConfig>;
		now?: () => number;
		onEvent?: (event: BreakerEvent) => void;
	} = {}) {
		const config = options.config ?? {};
		this.maxNoProgressAttempts = Math.max(1, Math.floor(config.maxNoProgressAttempts ?? DEFAULT_FAILURE_CONFIG.maxNoProgressAttempts) || 1);
		this.minShrinkTokens = Math.max(1, Math.floor(config.minShrinkTokens ?? DEFAULT_FAILURE_CONFIG.minShrinkTokens) || 1);
		this.cooldownMs = Math.max(0, Math.floor(config.cooldownMs ?? DEFAULT_FAILURE_CONFIG.cooldownMs) || 0);
		this.cooldownMsByClass = { ...(config.cooldownMsByClass ?? DEFAULT_FAILURE_CONFIG.cooldownMsByClass) };
		this.nowFn = options.now ?? (() => Date.now());
		this.onEvent = options.onEvent;
	}

	/** Hot-reload thresholds without losing the streak (extension wiring, Phase 4). */
	configure(config: Partial<FailureConfig>): void {
		if (typeof config.maxNoProgressAttempts === "number" && Number.isFinite(config.maxNoProgressAttempts)) {
			this.maxNoProgressAttempts = Math.max(1, Math.floor(config.maxNoProgressAttempts) || 1);
		}
		if (typeof config.minShrinkTokens === "number" && Number.isFinite(config.minShrinkTokens)) {
			this.minShrinkTokens = Math.max(1, Math.floor(config.minShrinkTokens) || 1);
		}
		if (typeof config.cooldownMs === "number" && Number.isFinite(config.cooldownMs)) {
			this.cooldownMs = Math.max(0, Math.floor(config.cooldownMs) || 0);
		}
		if (config.cooldownMsByClass) {
			this.cooldownMsByClass = { ...this.cooldownMsByClass, ...config.cooldownMsByClass };
		}
	}

	private emit(event: BreakerEvent["event"], extra: Partial<BreakerEvent> = {}): void {
		try {
			this.onEvent?.({
				at: this.nowFn(),
				event,
				consecutiveNoProgress: this.consecutiveNoProgress,
				...extra,
			});
		} catch {
			// Observability must never break the boundary it observes.
		}
	}

	private cooldownFor(failureClass: FailureClass): number {
		const perClass = this.cooldownMsByClass[failureClass];
		return typeof perClass === "number" && Number.isFinite(perClass) && perClass >= 0 ? perClass : this.cooldownMs;
	}

	/**
	 * Once-only guard: claim an idempotence key for one boundary attempt.
	 * Returns true the first time a key is seen, false on every repeat.
	 */
	claimAttemptKey(key: string): boolean {
		if (this.claimedKeys.has(key)) return false;
		this.claimedKeys.add(key);
		return true;
	}

	hasAttemptKey(key: string): boolean {
		return this.claimedKeys.has(key);
	}

	/** Record one failed compaction attempt; aborts (`aborted`) do not feed the streak. */
	recordFailure(input: RecordFailureInput): BreakerState {
		this.attempts += 1;
		this.failuresByClass[input.failureClass] = (this.failuresByClass[input.failureClass] ?? 0) + 1;
		const consumer = input.consumers ? dominantConsumer(input.consumers) : undefined;
		if (consumer) this.lastDominant = consumer;
		if (input.failureClass !== "aborted") this.consecutiveNoProgress += 1;
		this.emit("failure", {
			failureClass: input.failureClass,
			attemptKey: input.attemptKey,
			detail: input.detail,
		});
		this.tripIfStreak(input.failureClass, input.nowMs);
		return this.state();
	}

	/** Note a compaction whose shrink the provider has not confirmed yet. */
	recordCompactionSuccess(tokensBeforeProvider: number): BreakerState {
		this.pendingTokensBefore =
			typeof tokensBeforeProvider === "number" && Number.isFinite(tokensBeforeProvider) && tokensBeforeProvider > 0
				? Math.floor(tokensBeforeProvider)
				: null;
		this.emit("success-recorded", {
			providerTokens: this.pendingTokensBefore ?? undefined,
		});
		return this.state();
	}

	/**
	 * Judge the pending compaction against the provider number now reported.
	 * This is the anti-thrash measurement: provider tokens before vs after.
	 */
	recordProviderObservation(input: ProviderObservationInput): BreakerState {
		const now = input.nowMs ?? this.nowFn();
		const consumer = input.consumers ? dominantConsumer(input.consumers) : undefined;
		if (consumer) this.lastDominant = consumer;
		this.emit("observation", { providerTokens: input.providerTokens });
		if (this.pendingTokensBefore === null) return this.state();
		const before = this.pendingTokensBefore;
		this.pendingTokensBefore = null;
		const shrink = before - Math.max(0, Math.floor(input.providerTokens) || 0);
		if (shrink < this.minShrinkTokens) {
			this.consecutiveNoProgress += 1;
			this.emit("failure", {
				failureClass: "no-progress",
				detail: `provider tokens ${before} -> ${input.providerTokens} (shrink ${shrink} < ${this.minShrinkTokens})`,
			});
			this.tripIfStreak("no-progress", now);
		} else {
			this.consecutiveNoProgress = 0;
		}
		return this.state();
	}

	private tripIfStreak(failureClass: FailureClass, nowMs?: number): void {
		if (this.consecutiveNoProgress < this.maxNoProgressAttempts) return;
		const now = nowMs ?? this.nowFn();
		this.tripClass = failureClass;
		this.cooldownUntilByClass[failureClass] = now + this.cooldownFor(failureClass);
		this.emit("tripped", { failureClass, at: now });
	}

	/** Whether a new attempt may proceed. No argument checks the tripped class. */
	allowAttempt(options: { failureClass?: FailureClass; nowMs?: number } = {}): {
		allowed: boolean;
		reason: string;
		retryAtMs: number | null;
	} {
		const now = options.nowMs ?? this.nowFn();
		const failureClass = options.failureClass ?? this.tripClass ?? undefined;
		if (!failureClass) return { allowed: true, reason: "breaker closed", retryAtMs: null };
		const until = this.cooldownUntilByClass[failureClass];
		if (typeof until === "number" && until > now) {
			const dominant = this.lastDominant ? ` dominant consumer ${this.lastDominant.kind} (~${Math.floor(this.lastDominant.tokens)} tokens)` : "";
			return {
				allowed: false,
				reason: `thrash breaker open (${failureClass} cooldown until ${new Date(until).toISOString()})${dominant}`,
				retryAtMs: until,
			};
		}
		if (typeof until === "number" && until <= now) {
			// Expiry closes the breaker: clear the trip and the streak so the next
			// attempt is judged on its own outcome, not on the old run's failures.
			delete this.cooldownUntilByClass[failureClass];
			if (this.tripClass === failureClass) this.tripClass = null;
			this.consecutiveNoProgress = 0;
			this.emit("cooldown-expired", { failureClass });
		}
		return { allowed: true, reason: "breaker closed", retryAtMs: null };
	}

	state(): BreakerState {
		const tripClass = this.tripClass;
		const cooldownUntilMs =
			tripClass && typeof this.cooldownUntilByClass[tripClass] === "number"
				? (this.cooldownUntilByClass[tripClass] as number)
				: null;
		return {
			attempts: this.attempts,
			failuresByClass: { ...this.failuresByClass },
			consecutiveNoProgress: this.consecutiveNoProgress,
			tripped: cooldownUntilMs !== null && cooldownUntilMs > this.nowFn(),
			tripClass,
			cooldownUntilMs,
			dominantConsumer: this.lastDominant,
			pendingObservation: this.pendingTokensBefore !== null,
			claimedAttemptKeys: this.claimedKeys.size,
		};
	}

	describe(): string {
		const state = this.state();
		const failures = Object.entries(state.failuresByClass)
			.map(([failureClass, count]) => `${failureClass}=${count}`)
			.join(",");
		const parts = [
			`attempts ${state.attempts}`,
			failures ? `failures ${failures}` : "failures none",
			`no-progress streak ${state.consecutiveNoProgress}/${this.maxNoProgressAttempts}`,
		];
		if (state.tripped) {
			parts.push(`TRIPPED (${state.tripClass})`);
			if (state.dominantConsumer) {
				parts.push(
					`dominant consumer ${state.dominantConsumer.kind} (~${Math.floor(state.dominantConsumer.tokens)} tokens)`,
				);
			}
		}
		return parts.join(" · ");
	}

	resetSession(): void {
		this.attempts = 0;
		this.failuresByClass = {};
		this.consecutiveNoProgress = 0;
		this.cooldownUntilByClass = {};
		this.tripClass = null;
		this.lastDominant = undefined;
		this.pendingTokensBefore = null;
		this.claimedKeys.clear();
	}
}
