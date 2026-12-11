/**
 * DETERMINISTIC — Phase 4 (swarm-c6v4.6): live re-injection (item 16), trigger arithmetic (item 17), failure discipline (item 18).
 *
 * Every arm is forced: windows, caps, clocks and providers are fixtures, so a
 * failure here names the exact invariant that broke. Extension-level arms live
 * in test/smoke.ts beside the turn_end harness they drive.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildReinjection,
	classifyCompactionTiming,
	classifyFailure,
	DEFAULT_FAILURE_CONFIG,
	DEFAULT_REINJECT_CONFIG,
	DEFAULT_TRIGGER_CONFIG,
	deterministicFallbackSummary,
	dominantConsumer,
	estimateTextTokens,
	evaluateShrink,
	evaluateTrigger,
	extractInvokedSkills,
	extractMessageLines,
	extractRuledOutLines,
	extractToolActions,
	nextLadderStep,
	planFailureLadder,
	ThrashBreaker,
	type ReinjectConfig,
} from "../curator/index.ts";

function reinjectConfig(overrides: Partial<ReinjectConfig> = {}): ReinjectConfig {
	return { ...DEFAULT_REINJECT_CONFIG, enabled: true, ...overrides };
}

// --- item 17: trigger arithmetic -------------------------------------------

test("trigger: ~1M window, absolute cap picks the sane bound (min(percent, cap))", () => {
	const cfg = { ...DEFAULT_TRIGGER_CONFIG, enabled: true, absoluteCapTokens: 200_000, overheadTokens: 10_000, minBodyTokens: 8_000 };
	const at250k = evaluateTrigger({ percent: 40, contextWindow: 1_000_000, providerTokens: 250_000, ...cfg });
	assert.equal(at250k.percentTokens, 400_000);
	assert.equal(at250k.absoluteCapActive, true);
	assert.equal(at250k.triggerTokens, 200_000, "40% of 1M drifts to 400k; the configured 200k cap wins");
	assert.equal(at250k.shouldTrigger, true);
	const at150k = evaluateTrigger({ percent: 40, contextWindow: 1_000_000, providerTokens: 150_000, ...cfg });
	assert.equal(at150k.shouldTrigger, false);
	assert.equal(at150k.tokenSource, "provider");
});

test("trigger: small window, a large cap never raises the trigger above the percentage", () => {
	const at19k = evaluateTrigger({ percent: 40, contextWindow: 50_000, providerTokens: 19_000, absoluteCapTokens: 200_000, minBodyTokens: 0 });
	assert.equal(at19k.percentTokens, 20_000);
	assert.equal(at19k.absoluteCapActive, false);
	assert.equal(at19k.triggerTokens, 20_000);
	assert.equal(at19k.shouldTrigger, false);
	const at20k = evaluateTrigger({ percent: 40, contextWindow: 50_000, providerTokens: 20_000, absoluteCapTokens: 200_000, minBodyTokens: 0 });
	assert.equal(at20k.shouldTrigger, true);
});

test("trigger: overhead-aware floor prevents inevitable post-compaction refill", () => {
	const low = evaluateTrigger({ percent: 30, contextWindow: 100_000, providerTokens: 32_000, overheadTokens: 25_000, minBodyTokens: 8_000 });
	assert.equal(low.floorTokens, 33_000);
	assert.equal(low.floorActive, true, "30k trigger would refill immediately after compaction (25k fixed overhead)");
	assert.equal(low.triggerTokens, 33_000);
	assert.equal(low.shouldTrigger, false);
	const atFloor = evaluateTrigger({ percent: 30, contextWindow: 100_000, providerTokens: 33_000, overheadTokens: 25_000, minBodyTokens: 8_000 });
	assert.equal(atFloor.shouldTrigger, true);
});

test("trigger: provider usage anchors; heuristic-only estimate alone never triggers when required", () => {
	const refused = evaluateTrigger({ percent: 40, contextWindow: 1_000_000, providerTokens: null, estimatedTokens: 900_000, requireProviderUsage: true, minBodyTokens: 0 });
	assert.equal(refused.shouldTrigger, false);
	assert.match(refused.reason, /heuristic-only estimate refused/);
	assert.equal(refused.tokenSource, "estimate");
	const allowed = evaluateTrigger({ percent: 40, contextWindow: 1_000_000, providerTokens: null, estimatedTokens: 900_000, requireProviderUsage: false, minBodyTokens: 0 });
	assert.equal(allowed.shouldTrigger, true);
	const none = evaluateTrigger({ percent: 40, contextWindow: 1_000_000, providerTokens: null, estimatedTokens: null, minBodyTokens: 0 });
	assert.equal(none.shouldTrigger, false);
	assert.equal(none.tokenSource, "none");
});

test("trigger: body-after-prefix growth gate refuses a barely-grown context", () => {
	const early = evaluateTrigger({ percent: 40, contextWindow: 1_000_000, providerTokens: 500_000, prefixTokens: 480_000, minGrowthTokens: 50_000, minBodyTokens: 0 });
	assert.equal(early.bodyAfterPrefixTokens, 20_000);
	assert.equal(early.growthGateActive, true);
	assert.equal(early.shouldTrigger, false, "past the percentage but barely past its own prefix");
	const grown = evaluateTrigger({ percent: 40, contextWindow: 1_000_000, providerTokens: 540_000, prefixTokens: 480_000, minGrowthTokens: 50_000, minBodyTokens: 0 });
	assert.equal(grown.shouldTrigger, true);
});

test("trigger: timing prefers post-turn, task-boundary and idle; hard pressure earns now", () => {
	assert.equal(classifyCompactionTiming({ currentTokens: 900_000, triggerTokens: 400_000, contextWindow: 1_000_000, completed: false, willContinue: true }).timing, "defer");
	assert.equal(classifyCompactionTiming({ currentTokens: 500_000, triggerTokens: 400_000, contextWindow: 1_000_000, completed: true, willContinue: true }).timing, "post-turn");
	assert.equal(classifyCompactionTiming({ currentTokens: 500_000, triggerTokens: 400_000, contextWindow: 1_000_000, completed: true, willContinue: false, atTaskBoundary: true }).timing, "task-boundary");
	assert.equal(classifyCompactionTiming({ currentTokens: 500_000, triggerTokens: 400_000, contextWindow: 1_000_000, completed: true, willContinue: false, idle: true }).timing, "idle");
	assert.equal(classifyCompactionTiming({ currentTokens: 960_000, triggerTokens: 400_000, contextWindow: 1_000_000, completed: true, willContinue: true }).timing, "now");
});

// --- item 16: bounded live re-injection -------------------------------------

test("reinject: per-item cap truncates and total cap drops deterministically", () => {
	const long = "x".repeat(4000);
	const built = buildReinjection({ standingInstructions: [long] }, reinjectConfig({ perItemCapTokens: 100, totalCapTokens: 1000 }));
	assert.equal(built.items.length, 1);
	assert.equal(built.items[0]?.truncated, true);
	assert.ok((built.items[0]?.estimatedTokens ?? 9999) <= 100, "per-item cap asserted");
	assert.match(built.text, /truncated/);

	const capped = buildReinjection(
		{
			standingInstructions: ["one"],
			beadState: "bead line",
			gitStatus: "git line",
			backgroundLanes: ["lane-a"],
			recentFiles: [{ path: "a.ts", sizeBytes: 10, content: "code" }],
			skills: ["beads"],
			negativeState: { alreadyRead: ["a.ts"] },
		},
		reinjectConfig({ perItemCapTokens: 1000, totalCapTokens: 40 }),
	);
	assert.ok(capped.totalEstimatedTokens <= 40, "total cap asserted: " + capped.totalEstimatedTokens);
	assert.ok(capped.dropped.length > 0, "overflow kinds are named in dropped: " + capped.dropped.join(","));
});

test("reinject: recent file above the size cap is path-only and its content never appears", () => {
	const built = buildReinjection(
		{ recentFiles: [{ path: "big.bin", sizeBytes: 300_000, content: "SECRET-CONTENT-MARKER" }] },
		reinjectConfig({ fileSizeCapBytes: 200_000, totalCapTokens: 8000 }),
	);
	const file = built.items.find((item) => item.kind === "recent-file");
	assert.ok(file, "recent-file item present");
	assert.equal(file?.pathOnly, true);
	assert.match(file?.text ?? "", /path-only/);
	assert.doesNotMatch(built.text, /SECRET-CONTENT-MARKER/);
	const small = buildReinjection(
		{ recentFiles: [{ path: "small.ts", sizeBytes: 12, content: "hello code" }] },
		reinjectConfig({ totalCapTokens: 8000 }),
	);
	assert.match(small.text, /hello code/);
});

test("reinject: negative state (already-read / already-tried / already-ruled-out) is present", () => {
	const built = buildReinjection(
		{
			negativeState: {
				alreadyRead: ["src/a.ts", "src/b.ts"],
				alreadyTried: ["bash npm test"],
				alreadyRuledOut: ["ruled out: retrying the migration"],
			},
		},
		reinjectConfig({ totalCapTokens: 8000 }),
	);
	for (const kind of ["already-read", "already-tried", "already-ruled-out"]) {
		assert.ok(built.items.some((item) => item.kind === kind), kind + " present");
	}
	assert.match(built.text, /already-read/);
	assert.match(built.text, /src\/a\.ts/);
	assert.match(built.text, /ruled out: retrying the migration/);
});

test("reinject: live source is re-derived — changed snapshot wins over the summarised old one", () => {
	const cfg = reinjectConfig({ totalCapTokens: 8000 });
	const first = buildReinjection({ beadState: "status=OLD-STATE", gitStatus: "M old.ts" }, cfg);
	const second = buildReinjection({ beadState: "status=NEW-STATE", gitStatus: "M new.ts" }, cfg);
	assert.match(first.text, /OLD-STATE/);
	assert.match(second.text, /NEW-STATE/, "the new live value is injected, not the old summarised one");
	assert.doesNotMatch(second.text, /OLD-STATE/);
	assert.match(second.text, /new\.ts/);
	const again = buildReinjection({ beadState: "status=NEW-STATE", gitStatus: "M new.ts" }, cfg);
	assert.equal(again.text, second.text, "deterministic: same snapshot, byte-identical block");
});

test("reinject: disabled is empty; extractors surface skills, ruled-out lines and tool actions", () => {
	const off = buildReinjection({ standingInstructions: ["x"] }, { ...DEFAULT_REINJECT_CONFIG, enabled: false });
	assert.equal(off.text, "");
	assert.deepEqual(off.items, []);
	const messages = [
		{ role: "user", content: "[skill:beads] load it" },
		{ role: "user", content: "<skill name=\"herdr\">go</skill> skill: dagr now" },
		{ role: "assistant", content: [{ type: "text", text: "already tried npm test — ruled out\ndo not retry the migration" }] },
		{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }] },
	];
	const skills = extractInvokedSkills(messages);
	assert.ok(skills.includes("beads"), "skills: " + skills.join(","));
	assert.ok(skills.includes("herdr"));
	assert.ok(skills.includes("dagr"));
	const ruled = extractRuledOutLines(messages);
	assert.ok(ruled.some((line) => line.includes("ruled out")), "ruled-out lines: " + ruled.join(" | "));
	const actions = extractToolActions(messages);
	assert.ok(actions.some((line) => line.startsWith("read")), "tool actions: " + actions.join(" | "));
	assert.ok(estimateTextTokens("abcd") === 1);
});

// --- item 18: failure discipline (pure) -------------------------------------

test("failure: inflated result aborts (by size and by cap); provider no-progress aborts", () => {
	const bySize = evaluateShrink({ tokensBefore: 1000, summaryText: "x".repeat(5000) });
	assert.equal(bySize.inflated, true);
	assert.equal(bySize.ok, false);
	const byCap = evaluateShrink({ tokensBefore: 1_000_000, summaryText: "x".repeat(4000), maxResultTokens: 500 });
	assert.equal(byCap.summaryTokens, 1000);
	assert.equal(byCap.inflated, true);
	assert.equal(byCap.ok, false);
	const noProgress = evaluateShrink({ tokensBefore: 800_000, tokensAfterProvider: 799_500, summaryText: "small", minShrinkTokens: 1000 });
	assert.equal(noProgress.noProgress, true);
	assert.equal(noProgress.ok, false);
	assert.match(noProgress.reason, /no progress: provider tokens moved/);
	const shrank = evaluateShrink({ tokensBefore: 800_000, tokensAfterProvider: 100_000, summaryText: "small", minShrinkTokens: 1000 });
	assert.equal(shrank.ok, true);
	assert.equal(shrank.shrinkTokens, 700_000);
	const nothing = evaluateShrink({ tokensBefore: 0, summaryText: "small" });
	assert.equal(nothing.ok, false);
	assert.equal(nothing.noProgress, true);
});

test("failure: graded ladder aux -> main -> deterministic fallback -> terminal rung", () => {
	const warn = planFailureLadder({ auxConfigured: true, failClosedOnExhaustion: false });
	assert.deepEqual(warn.steps, ["aux", "main", "deterministic-fallback", "warn-continue"]);
	assert.equal(warn.terminal, "warn-continue");
	const closed = planFailureLadder({ auxConfigured: false, failClosedOnExhaustion: true });
	assert.deepEqual(closed.steps, ["main", "deterministic-fallback", "fail-closed"]);
	assert.equal(nextLadderStep(warn, new Set(["aux", "main"])), "deterministic-fallback");
	assert.equal(nextLadderStep(warn, new Set(warn.steps)), undefined);
});

test("failure: deterministic fallback lifts verbatim lines, dedupes, and respects its budget", () => {
	const lines = ["first line", "first line", "second line", "third"];
	const fallback = deterministicFallbackSummary(lines, { maxChars: 8000, reason: "provider down" });
	assert.match(fallback, /Deterministic fallback checkpoint/);
	assert.match(fallback, /provider down/);
	assert.equal(fallback.split("first line").length - 1, 1, "duplicate lifted once");
	assert.match(fallback, /second line/);
	const extracted = extractMessageLines([{ role: "user", content: "alpha\nbeta" }, { content: [{ type: "text", text: "gamma" }] }]);
	assert.deepEqual(extracted, ["alpha", "beta", "gamma"]);
});

test("failure: classification and dominant consumer naming are deterministic", () => {
	assert.equal(classifyFailure(new Error("401 Unauthorized")), "auth");
	assert.equal(classifyFailure(new Error("model nope not found in the model registry")), "unknown-model");
	assert.equal(classifyFailure(new Error("socket hang up")), "provider-error");
	const dominant = dominantConsumer([
		{ kind: "user", tokens: 1000 },
		{ kind: "toolResult:bash", tokens: 50_000 },
		{ kind: "assistant", tokens: 2000 },
	]);
	assert.equal(dominant?.kind, "toolResult:bash");
	const tie = dominantConsumer([
		{ kind: "zebra", tokens: 10 },
		{ kind: "alpha", tokens: 10 },
	]);
	assert.equal(tie?.kind, "alpha", "ties break by kind name");
});

test("breaker: trips after repeated no-progress, names the dominant consumer, cools down per class", () => {
	let now = 1_000_000;
	const events: string[] = [];
	const breaker = new ThrashBreaker({
		config: { maxNoProgressAttempts: 3, minShrinkTokens: 1000, cooldownMsByClass: { "no-progress": 120_000 } },
		now: () => now,
		onEvent: (event) => events.push(event.event),
	});
	const consumers = [
		{ kind: "toolResult:bash", tokens: 50_000 },
		{ kind: "user", tokens: 1000 },
	];
	for (let i = 0; i < 3; i++) {
		breaker.recordFailure({ failureClass: "no-progress", attemptKey: "k" + i, consumers });
	}
	const tripped = breaker.state();
	assert.equal(tripped.tripped, true);
	assert.equal(tripped.tripClass, "no-progress");
	assert.equal(tripped.dominantConsumer?.kind, "toolResult:bash");
	assert.match(breaker.describe(), /TRIPPED \(no-progress\)/);
	assert.match(breaker.describe(), /dominant consumer toolResult:bash/);
	const blocked = breaker.allowAttempt();
	assert.equal(blocked.allowed, false);
	assert.match(blocked.reason, /thrash breaker open/);
	assert.match(blocked.reason, /toolResult:bash/);
	assert.ok(events.includes("tripped"), "trip is observable");
	now += 120_001;
	assert.equal(breaker.allowAttempt().allowed, true, "cooldown expiry re-opens the breaker");
	assert.equal(breaker.state().consecutiveNoProgress, 0, "expiry clears the streak");
	assert.ok(events.includes("cooldown-expired"));
});

test("breaker: once-only attempt keys, aborts do not feed the streak, provider shrink resets it", () => {
	const breaker = new ThrashBreaker({ config: { maxNoProgressAttempts: 2, minShrinkTokens: 1000 }, now: () => 5000 });
	assert.equal(breaker.claimAttemptKey("same-key"), true);
	assert.equal(breaker.claimAttemptKey("same-key"), false, "second claim of one attempt key is refused");
	assert.equal(breaker.hasAttemptKey("same-key"), true);
	for (let i = 0; i < 5; i++) breaker.recordFailure({ failureClass: "aborted" });
	assert.equal(breaker.state().consecutiveNoProgress, 0);
	assert.equal(breaker.state().tripped, false);
	breaker.recordCompactionSuccess(800_000);
	breaker.recordProviderObservation({ providerTokens: 799_999 });
	assert.equal(breaker.state().consecutiveNoProgress, 1, "provider-reported no-shrink feeds the streak");
	breaker.recordCompactionSuccess(800_000);
	breaker.recordProviderObservation({ providerTokens: 100_000 });
	assert.equal(breaker.state().consecutiveNoProgress, 0, "provider-reported shrink resets the streak");
});

test("failure: defaults stay disabled (unconfigured behaviour is byte-identical)", () => {
	assert.equal(DEFAULT_TRIGGER_CONFIG.enabled, false);
	assert.equal(DEFAULT_REINJECT_CONFIG.enabled, false);
	assert.equal(DEFAULT_FAILURE_CONFIG.enabled, false);
	assert.equal(DEFAULT_FAILURE_CONFIG.failClosedOnExhaustion, false);
});
