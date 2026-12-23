import assert from "node:assert/strict";
import { test } from "node:test";
import type { LoadedModel } from "../src/config.ts";
import { DEGRADE_REASON, DEGRADE_TRIGGER, ENTRY_KIND, ENTRY_PREFIX, MESSAGES, UNAVAILABLE_REASON } from "../src/constants.ts";
import { formatClock } from "../src/degrade.ts";
import type { DegradeEntry } from "../src/state.ts";
import {
	commandStatusHeader,
	deeperLevelKeptLine,
	degradeNotice,
	describeModel,
	entryErrorDetail,
	entryErrorText,
	entryNoDataText,
	entryRenderPlan,
	footerActive,
	footerDegraded,
	levelBadge,
	reasonText,
	recoverNotice,
	renderStatusLines,
	unavailableDetailText,
	unavailableReasonText,
} from "../src/ui.ts";

const UNTIL = new Date(2026, 9, 28, 23, 59).getTime();
const UNTIL_TEXT = "2026-10-28 23:59";

const MODEL: LoadedModel = {
	config: { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash · auto" },
	stateKey: "volcengine",
	chain: [
		{ provider: "volcengine", id: "deepseek-v4.1-flash" },
		{ provider: "workbuddy", id: "deepseek-v4.1-flash" },
	],
};

const ACTIVE: DegradeEntry = { level: 1, until: UNTIL, reason: "AccountQuotaExceeded", at: UNTIL - 3_600_000 };
const STALE: DegradeEntry = { level: 1, until: UNTIL - 86_400_000, reason: "AccountQuotaExceeded", at: UNTIL - 90_000_000 };

test("formatClock：统一 YYYY-MM-DD HH:mm，不依赖 locale", () => {
	assert.equal(formatClock(UNTIL), UNTIL_TEXT);
	assert.equal(formatClock(new Date(2026, 0, 3, 4, 5).getTime()), "2026-01-03 04:05");
	assert.equal(formatClock(Number.NaN), "NaN");
});

test("levelBadge：0–9 用圈码，≥10 直接数字，异常值回落 0", () => {
	assert.equal(levelBadge(0), "⓪");
	assert.equal(levelBadge(1), "①");
	assert.equal(levelBadge(9), "⑨");
	assert.equal(levelBadge(10), "10");
	assert.equal(levelBadge(-1), "-1");
	assert.equal(levelBadge(Number.NaN), "⓪");
	assert.equal(levelBadge(1.9), "①", "非整数取整");
});

test("degradeNotice：额度降级 notify 与转录条目共用同一句，writeFailed 才追加说明", () => {
	const shared = `⚠ volcengine 额度受限（AccountQuotaExceeded）→ ① workbuddy/deepseek-v4.1-flash · ${UNTIL_TEXT} 恢复`;
	const data = {
		kind: ENTRY_KIND.DEGRADE,
		provider: "volcengine",
		from: "volcengine",
		level: 1,
		to: "workbuddy/deepseek-v4.1-flash",
		until: UNTIL,
		reason: "AccountQuotaExceeded",
		trigger: DEGRADE_TRIGGER.RETRY,
		errorMessage: "detail",
	} as const;
	assert.equal(degradeNotice(data), shared, "不传 writeFailed = 转录条目文案");
	assert.equal(degradeNotice(data, false), shared, "显式 false 与 notify 逐字一致");
	assert.equal(
		degradeNotice({ ...data, reason: "quota", to: "workbuddy/x", trigger: DEGRADE_TRIGGER.SETTLE }, true),
		`⚠ volcengine 额度受限（quota）→ ① workbuddy/x · ${UNTIL_TEXT} 恢复；状态写入失败，仅本进程生效`,
	);

	// 手动降级（/provider-degrade degrade）：不套用「额度受限」，换用专用句子
	const manual = { kind: ENTRY_KIND.MANUAL, provider: "volcengine", level: 1, to: "workbuddy/x", until: UNTIL } as const;
	assert.equal(degradeNotice(manual), `⚠ 手动降级 volcengine → ① workbuddy/x · ${UNTIL_TEXT} 恢复`);
	assert.equal(degradeNotice(manual).includes("额度受限"), false);
	assert.ok(degradeNotice(manual, true).endsWith("；状态写入失败，仅本进程生效"));
});

test("footer：档位徽标 + 目标；降级追加恢复方与最早恢复时间", () => {
	assert.equal(footerActive("volcengine/deepseek-v4.1-flash"), "⓪ volcengine/deepseek-v4.1-flash");
	assert.equal(
		footerDegraded({ level: 1, target: "workbuddy/deepseek-v4.1-flash", provider: "volcengine", until: UNTIL }),
		`① workbuddy/deepseek-v4.1-flash · volcengine ${UNTIL_TEXT} 恢复`,
	);
});

test("entry 文案：来源前缀统一为 [pi-provider-degrade]，恢复与路由异常回到 ⓪", () => {
	assert.equal(ENTRY_PREFIX, "[pi-provider-degrade]");
	assert.ok(
		degradeNotice({
			kind: ENTRY_KIND.DEGRADE,
			provider: "volcengine",
			from: "workbuddy",
			level: 2,
			to: "glm/x",
			until: UNTIL,
			reason: "AccountQuotaExceeded",
			trigger: DEGRADE_TRIGGER.RETRY,
			errorMessage: "",
		}).startsWith("⚠ workbuddy 额度受限（AccountQuotaExceeded）→ ② glm/x"),
		"档位 ≥ 1 时条目显示的必须是受限的那个 provider",
	);
	assert.equal(recoverNotice("volcengine"), "✓ 已恢复到 ⓪ volcengine");
	assert.equal(entryErrorText("volcengine"), "⚠ 路由异常（已回到 ⓪ volcengine）");
});

test("entry 文案：无数据 / 错误截断", () => {
	assert.equal(entryNoDataText(), "（无数据）");
	assert.equal(entryErrorDetail("x".repeat(700)).length, 600);
	assert.equal(entryErrorDetail("short"), "short");
});

test("deeperLevelKeptLine：状态未变化时的回显（徽标 + 实际生效目标）", () => {
	assert.equal(
		deeperLevelKeptLine({ level: 2, to: "glm/deepseek-v4.1-flash", until: UNTIL }),
		`⚠ 已有更深降级，保持 ② glm/deepseek-v4.1-flash · ${UNTIL_TEXT} 恢复`,
	);
	assert.equal(
		deeperLevelKeptLine({ level: 1, to: "workbuddy/deepseek-v4.1-flash", until: UNTIL }),
		`⚠ 已有更深降级，保持 ① workbuddy/deepseek-v4.1-flash · ${UNTIL_TEXT} 恢复`,
	);
});

test("recoverNotice：notify 与条目共用同一句", () => {
	assert.equal(recoverNotice("volcengine"), "✓ 已恢复到 ⓪ volcengine");
});

test("degradeNotice：不可用条目句首点名 provider/id，原因代码映射成文案", () => {
	const shared = `⚠ volcengine/deepseek-v4.1-flash 不可用（模型不存在，检查拼写/大小写）→ ① workbuddy/deepseek-v4.1-flash · ${UNTIL_TEXT} 恢复`;
	const data = {
		kind: ENTRY_KIND.UNAVAILABLE,
		provider: "volcengine",
		ref: "volcengine/deepseek-v4.1-flash",
		reason: UNAVAILABLE_REASON.MISSING,
		level: 1,
		to: "workbuddy/deepseek-v4.1-flash",
		until: UNTIL,
	} as const;
	assert.equal(degradeNotice(data), shared);
	assert.equal(
		degradeNotice({ ...data, reason: UNAVAILABLE_REASON.NOAUTH }, true),
		`⚠ volcengine/deepseek-v4.1-flash 不可用（未配置凭证）→ ① workbuddy/deepseek-v4.1-flash · ${UNTIL_TEXT} 恢复；状态写入失败，仅本进程生效`,
	);
});

test("unavailableReasonText / unavailableDetailText：原因代码 → 文案与展开后的清单", () => {
	assert.equal(unavailableReasonText(UNAVAILABLE_REASON.MISSING), MESSAGES.unavailableReasonMissing);
	assert.equal(unavailableReasonText(UNAVAILABLE_REASON.NOAUTH), MESSAGES.unavailableReasonNoAuth);
	assert.equal(unavailableDetailText({ ref: "baidu/X", reason: UNAVAILABLE_REASON.NOAUTH }), "不可用项: baidu/X（未配置凭证）");
	assert.equal(
		unavailableDetailText({ ref: "baidu/X", reason: UNAVAILABLE_REASON.MISSING }),
		"不可用项: baidu/X（模型不存在，检查拼写/大小写）",
	);
});

test("reasonText：内部原因映射成中文，pattern 原文原样", () => {
	assert.equal(reasonText(DEGRADE_REASON.UNAVAILABLE), "模型不可用");
	assert.equal(reasonText("AccountQuotaExceeded"), "AccountQuotaExceeded");
});

test("describeModel：不可用降级的 reason 展示为「模型不可用」", () => {
	const unavailable: DegradeEntry = { level: 1, until: UNTIL, reason: DEGRADE_REASON.UNAVAILABLE, at: UNTIL - 3_600_000 };
	const lines = describeModel({ virtualProvider: "yansongda", model: MODEL, active: unavailable });
	assert.equal(lines[3], `  原因: 模型不可用 · ${UNTIL_TEXT} 恢复`);
});

test("describeModel：降级中（含原因与恢复时间）", () => {
	const lines = describeModel({ virtualProvider: "yansongda", model: MODEL, active: ACTIVE });
	assert.equal(lines.length, 4);
	assert.equal(lines[0], "yansongda/deepseek-v4.1-flash");
	assert.equal(lines[1], "  链路: volcengine/deepseek-v4.1-flash → workbuddy/deepseek-v4.1-flash");
	assert.equal(lines[2], "  状态: ① workbuddy/deepseek-v4.1-flash");
	assert.equal(lines[3], `  原因: AccountQuotaExceeded · ${UNTIL_TEXT} 恢复`);
});

test("describeModel：已过期 / 档位 0", () => {
	const stale = describeModel({ virtualProvider: "yansongda", model: MODEL, stale: STALE });
	assert.equal(stale.length, 3);
	assert.equal(stale[2], "  状态: 已过期（下一请求回到 ⓪ volcengine）");

	const primary = describeModel({ virtualProvider: "yansongda", model: MODEL });
	assert.equal(primary.length, 3);
	assert.equal(primary[2], "  状态: ⓪ volcengine/deepseek-v4.1-flash");
});

test("describeModel：恢复墓碑（level 0）显示档位 ⓪，而不是「已过期」", () => {
	const recovered: DegradeEntry = { level: 0, until: STALE.until, reason: DEGRADE_REASON.RECOVERED, at: STALE.at };
	const lines = describeModel({ virtualProvider: "yansongda", model: MODEL, stale: recovered });
	assert.equal(lines[2], "  状态: ⓪ volcengine/deepseek-v4.1-flash");
});

test("describeModel：档位越界时按 clamp 后的实际档位显示徽标", () => {
	const lines = describeModel({ virtualProvider: "yansongda", model: MODEL, active: { ...ACTIVE, level: 9 } });
	assert.equal(lines[2], "  状态: ① workbuddy/deepseek-v4.1-flash");
});

test("describeModel：状态档位不可用 → 追加实际兜底档位；可用时不追加", () => {
	const lines = describeModel({
		virtualProvider: "yansongda",
		model: MODEL,
		active: ACTIVE,
		isProviderAvailable: (provider) => provider === "volcengine",
	});
	assert.equal(lines.length, 5);
	assert.equal(lines[2], "  状态: ① workbuddy/deepseek-v4.1-flash");
	assert.equal(lines[4], "  实际: ⓪ volcengine/deepseek-v4.1-flash");

	const available = describeModel({
		virtualProvider: "yansongda",
		model: MODEL,
		active: ACTIVE,
		isProviderAvailable: () => true,
	});
	assert.equal(available.length, 4, "档位可用时不追加实际档位");
});

test("commandStatusHeader：含配置与状态文件路径", () => {
	const lines = commandStatusHeader({
		selection: "yansongda/deepseek-v4.1-flash",
		configPath: "/tmp/pf/provider-degrade.json",
		stateFile: "/tmp/pf/provider-degrade-state.json",
	});
	assert.deepEqual(lines, [
		"当前: yansongda/deepseek-v4.1-flash",
		"配置: /tmp/pf/provider-degrade.json",
		"状态文件: /tmp/pf/provider-degrade-state.json",
		"",
	]);
	assert.equal(commandStatusHeader({ configPath: "c", stateFile: "s" })[0], "当前: （未选择）");
});

test("renderStatusLines：头部 + 活跃/过期状态 + 未知子命令（纯投影）", () => {
	const active = renderStatusLines({
		virtualProvider: "yansongda",
		models: [MODEL],
		state: { version: 1, degraded: { volcengine: ACTIVE } },
		now: UNTIL - 3_600_000,
		configPath: "/tmp/pf/provider-degrade.json",
		stateFile: "/tmp/pf/provider-degrade-state.json",
		selection: "yansongda/deepseek-v4.1-flash",
		unknown: "nope",
	});
	assert.deepEqual(active.slice(0, 4), [
		"当前: yansongda/deepseek-v4.1-flash",
		"配置: /tmp/pf/provider-degrade.json",
		"状态文件: /tmp/pf/provider-degrade-state.json",
		"",
	]);
	assert.deepEqual(active.slice(4, 6), ["未知子命令: nope（可用: /provider-degrade [status | degrade [时长] | reset | reload]）", ""]);
	assert.equal(active.at(-1), `  原因: AccountQuotaExceeded · ${UNTIL_TEXT} 恢复`);

	const stale = renderStatusLines({
		virtualProvider: "yansongda",
		models: [MODEL],
		state: { version: 1, degraded: { volcengine: STALE } },
		now: UNTIL,
		configPath: "c",
		stateFile: "s",
	});
	assert.ok(stale.at(-1)?.includes("已过期（下一请求回到 ⓪ volcengine）"), stale.at(-1));
});

test("ui 模块只做格式化：输出不含 undefined/NaN", () => {
	const text = [
		degradeNotice(
			{ kind: ENTRY_KIND.DEGRADE, provider: "k", from: "k", level: 2, to: "t", until: UNTIL, reason: "c", trigger: DEGRADE_TRIGGER.RETRY, errorMessage: "e" },
			true,
		),
		degradeNotice({ kind: ENTRY_KIND.MANUAL, provider: "k", level: 2, to: "t", until: UNTIL }),
		footerActive("t"),
		footerDegraded({ level: 2, target: "t", provider: "k", until: UNTIL }),
		recoverNotice("p"),
		degradeNotice({ kind: ENTRY_KIND.UNAVAILABLE, provider: "k", ref: "p/x", reason: UNAVAILABLE_REASON.MISSING, level: 2, to: "t", until: UNTIL }, true),
		unavailableDetailText({ ref: "p/x", reason: UNAVAILABLE_REASON.NOAUTH }),
		reasonText(DEGRADE_REASON.UNAVAILABLE),
		entryNoDataText(),
		entryErrorText("p"),
		entryErrorDetail("x"),
		deeperLevelKeptLine({ level: 2, to: "t", until: UNTIL }),
		...describeModel({ virtualProvider: "v", model: MODEL, active: ACTIVE }),
		...commandStatusHeader({ configPath: "c", stateFile: "s" }),
	].join("\n");
	assert.equal(/undefined|NaN/.test(text), false);
});

// ---------------------------------------------------------------------------
// entryRenderPlan：转录条目行计划（前缀 + 语义色 + 折叠判定，装配层只着色）
// ---------------------------------------------------------------------------

const DEGRADE_DATA = {
	kind: ENTRY_KIND.DEGRADE,
	provider: "volcengine",
	from: "volcengine",
	level: 1,
	to: "workbuddy/deepseek-v4.1-flash",
	until: UNTIL,
	reason: "AccountQuotaExceeded",
	trigger: DEGRADE_TRIGGER.RETRY,
	errorMessage: "AccountQuotaExceeded: detail",
} as const;

const MANUAL_DATA = { kind: ENTRY_KIND.MANUAL, provider: "volcengine", level: 1, to: "workbuddy/deepseek-v4.1-flash", until: UNTIL } as const;

/** 行计划 → 每行纯文本（按色段拼接，等价于装配层着色后的文本）。 */
function planText(data: Parameters<typeof entryRenderPlan>[0], input: Parameters<typeof entryRenderPlan>[1]): string[] {
	return entryRenderPlan(data, input).map((line) => line.map((s) => s.text).join(""));
}

test("entryRenderPlan：无数据 → 前缀 + 语义色占位文案", () => {
	const lines = entryRenderPlan(undefined, { expanded: false });
	assert.deepEqual(lines.map((l) => l.map((s) => s.tone)), [["accent", "dim"]]);
	assert.equal(planText(undefined, { expanded: false })[0], `${ENTRY_PREFIX} ${entryNoDataText()}`);
});

test("entryRenderPlan：恢复条目 → success 单行", () => {
	const data = { kind: ENTRY_KIND.RECOVER, provider: "volcengine" } as const;
	assert.deepEqual(entryRenderPlan(data, { expanded: false }).map((l) => l.map((s) => s.tone)), [["accent", "success"]]);
	assert.equal(planText(data, { expanded: false })[0], `${ENTRY_PREFIX} ${recoverNotice("volcengine")}`);
});

test("entryRenderPlan：错误条目折叠给展开提示，展开给原文且不再提示", () => {
	const data = { kind: ENTRY_KIND.ERROR, provider: "volcengine", message: "boom detail" } as const;

	const collapsed = entryRenderPlan(data, { expanded: false, hint: "展开错误详情" });
	assert.deepEqual(collapsed.map((l) => l.map((s) => s.tone)), [["accent", "warning"], ["dim"]]);
	assert.equal(collapsed[1][0].text, "展开错误详情");
	assert.equal(entryRenderPlan(data, { expanded: false }).length, 1, "旧宿主不传 hint 则不渲染提示");

	const expanded = planText(data, { expanded: true, hint: "展开错误详情" });
	assert.deepEqual(expanded, [`${ENTRY_PREFIX} ${entryErrorText("volcengine")}`, "boom detail"]);
});

test("entryRenderPlan：降级条目与 notify 同句，折叠提示 / 展开原文二选一", () => {
	const expected = degradeNotice(DEGRADE_DATA);

	assert.deepEqual(planText(DEGRADE_DATA, { expanded: false, hint: "展开错误详情" }), [
		`${ENTRY_PREFIX} ${expected}`,
		"展开错误详情",
	]);
	assert.deepEqual(planText(DEGRADE_DATA, { expanded: true, hint: "展开错误详情" }), [
		`${ENTRY_PREFIX} ${expected}`,
		"AccountQuotaExceeded: detail",
	]);
});

test("entryRenderPlan：不可用条目与 notify 同句，展开给清单与修复提示", () => {
	const data = {
		kind: ENTRY_KIND.UNAVAILABLE,
		provider: "volcengine",
		ref: "volcengine/deepseek-v4.1-flash",
		reason: UNAVAILABLE_REASON.MISSING,
		level: 1,
		to: "workbuddy/deepseek-v4.1-flash",
		until: UNTIL,
	} as const;
	const expected = degradeNotice(data);

	assert.deepEqual(planText(data, { expanded: false, hint: "展开错误详情" }), [
		`${ENTRY_PREFIX} ${expected}`,
		"展开错误详情",
	]);
	assert.deepEqual(planText(data, { expanded: true, hint: "展开错误详情" }), [
		`${ENTRY_PREFIX} ${expected}`,
		"不可用项: volcengine/deepseek-v4.1-flash（模型不存在，检查拼写/大小写）",
		MESSAGES.unavailableFixHint,
	]);
});

test("entryRenderPlan：手动降级没有可展开的详情 → 不提示展开", () => {
	assert.deepEqual(planText(MANUAL_DATA, { expanded: false, hint: "展开错误详情" }), [`${ENTRY_PREFIX} ${degradeNotice(MANUAL_DATA)}`]);
	assert.deepEqual(planText(MANUAL_DATA, { expanded: true, hint: "展开错误详情" }), planText(MANUAL_DATA, { expanded: false }));
});
