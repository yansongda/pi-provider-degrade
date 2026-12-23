import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_RESET_PATTERN, DEGRADE_TRIGGER, ENTRY_KIND, MAX_ERROR_STORE_CHARS, UNAVAILABLE_REASON } from "../src/constants.ts";
import { compileDegradePatterns, compilePatternMatcher, parseDegradeWith } from "../src/degrade.ts";
import { degradeEntry, findFailingAssistant, locateEntryIdFor, type RouteEntryData } from "../src/transcript.ts";

const FAILING = { role: "assistant", stopReason: "error", errorMessage: "AccountQuotaExceeded" };

test("findFailingAssistant：命中最后一条错误 assistant", () => {
	assert.equal(findFailingAssistant([{ role: "user" }, FAILING]), FAILING);
});

test("findFailingAssistant：跳过后面的非 assistant 消息", () => {
	assert.equal(findFailingAssistant([FAILING, { role: "toolResult" }, { role: "user" }]), FAILING);
});

test("findFailingAssistant：最后一条 assistant 正常结束 → 不接管（即使更早存在错误）", () => {
	assert.equal(findFailingAssistant([FAILING, { role: "assistant", stopReason: "endTurn" }]), undefined);
});

test("findFailingAssistant：aborted / 无 errorMessage / 空数组 → undefined", () => {
	assert.equal(findFailingAssistant([{ role: "assistant", stopReason: "aborted", errorMessage: "x" }]), undefined);
	assert.equal(findFailingAssistant([{ role: "assistant", stopReason: "error" }]), undefined);
	assert.equal(findFailingAssistant([]), undefined);
});

test("findFailingAssistant：errorMessage 非字符串（如数字）不接管", () => {
	assert.equal(
		findFailingAssistant([{ role: "assistant", stopReason: "error", errorMessage: 123 }]),
		undefined,
		"非字符串 errorMessage 不能当作失败文案",
	);
});

test("locateEntryIdFor：命中返回 sourceEntry id", () => {
	const entries = [
		{ sourceEntry: { id: "entry-1" }, messages: [FAILING] },
		{ sourceEntry: { id: "entry-2" }, messages: [] },
	];
	assert.equal(locateEntryIdFor(entries, FAILING), "entry-1");
});

test("locateEntryIdFor：无 id / 无匹配 / 无 messages → undefined", () => {
	assert.equal(locateEntryIdFor([{ sourceEntry: {}, messages: [FAILING] }], FAILING), undefined);
	assert.equal(locateEntryIdFor([{ sourceEntry: { id: "e" }, messages: [] }], FAILING), undefined);
	assert.equal(locateEntryIdFor([{ sourceEntry: { id: "e" } }], FAILING), undefined);
	assert.equal(locateEntryIdFor([], FAILING), undefined);
});

test("RouteEntryData：五种 kind 的判别联合可用", () => {
	const entries: RouteEntryData[] = [
		{
			kind: ENTRY_KIND.DEGRADE,
			provider: "volcengine",
			from: "volcengine",
			level: 1,
			to: "workbuddy/deepseek-v4.1-flash",
			until: 1,
			reason: "AccountQuotaExceeded",
			trigger: DEGRADE_TRIGGER.RETRY,
			errorMessage: "err",
		},
		{ kind: ENTRY_KIND.MANUAL, provider: "volcengine", level: 1, to: "workbuddy/x", until: 1 },
		{ kind: ENTRY_KIND.UNAVAILABLE, provider: "volcengine", ref: "volcengine/x", reason: UNAVAILABLE_REASON.MISSING, level: 1, to: "workbuddy/x", until: 1 },
		{ kind: ENTRY_KIND.RECOVER, provider: "volcengine" },
		{ kind: ENTRY_KIND.ERROR, provider: "volcengine", message: "boom" },
	];
	assert.deepEqual(
		entries.map((entry) => entry.kind),
		["degrade", "manual", "unavailable", "recover", "error"],
	);
});

test("degradeEntry：三种事件各只带自己需要的字段，生效档位以 outcome 为准", () => {
	const outcome = { level: 2, to: "glm/x", until: 42 };
	assert.deepEqual(
		degradeEntry(
			"volcengine",
			{ kind: "degrade", from: "workbuddy", trigger: DEGRADE_TRIGGER.SETTLE, reason: "quota", errorMessage: "boom", level: 1, until: 1 },
			outcome,
		),
		{ kind: ENTRY_KIND.DEGRADE, provider: "volcengine", from: "workbuddy", trigger: DEGRADE_TRIGGER.SETTLE, reason: "quota", errorMessage: "boom", ...outcome },
	);
	assert.deepEqual(degradeEntry("volcengine", { kind: "manual", level: 1, until: 1 }, outcome), {
		kind: ENTRY_KIND.MANUAL,
		provider: "volcengine",
		...outcome,
	});
	assert.deepEqual(
		degradeEntry("volcengine", { kind: "unavailable", ref: "volcengine/x", reason: UNAVAILABLE_REASON.NOAUTH, level: 1, until: 1 }, outcome),
		{ kind: ENTRY_KIND.UNAVAILABLE, provider: "volcengine", ref: "volcengine/x", reason: UNAVAILABLE_REASON.NOAUTH, ...outcome },
	);
});

test("degradeEntry：错误原文截断到 MAX_ERROR_STORE_CHARS", () => {
	const entry = degradeEntry(
		"p",
		{ kind: "degrade", from: "p", trigger: DEGRADE_TRIGGER.RETRY, reason: "r", errorMessage: "x".repeat(MAX_ERROR_STORE_CHARS + 500), level: 1, until: 1 },
		{ level: 1, to: "t", until: 1 },
	);
	assert.equal(entry.kind, "degrade");
	if (entry.kind !== "degrade") return;
	assert.equal(entry.errorMessage.length, MAX_ERROR_STORE_CHARS);
});

test("parseDegradeWith：合并匹配器一次扫描命中首个 pattern，顺序与 parseDegrade 一致", () => {
	const patterns = compileDegradePatterns();
	const matcher = compilePatternMatcher(patterns);
	const samples = [
		"AccountQuotaExceeded: your account quota is exhausted",
		"error: insufficient_quota",
		"InvalidSubscription: subscription has expired",
		"rebilling failed",
		"cannot connect to host",
		"",
	];
	for (const sample of samples) {
		const expected = patterns.find((p) => {
			p.re.lastIndex = 0;
			return p.re.test(sample);
		});
		const actual = parseDegradeWith(matcher, patterns, sample);
		assert.equal(actual?.source, expected?.source, `sample: ${JSON.stringify(sample)}`);
	}
	// 重复调用不残留 lastIndex
	assert.equal(parseDegradeWith(matcher, patterns, "insufficient_quota")?.source, "insufficient_quota");
	assert.equal(parseDegradeWith(matcher, patterns, "insufficient_quota")?.source, "insufficient_quota");
	assert.equal(parseDegradeWith(undefined, patterns, "insufficient_quota"), undefined);
});
