import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * 装配层集成测试：stub pi + 临时 AGENT_DIR。
 *
 * 覆盖：虚拟模型注册、无降级时走主用、状态文件里有降级时走备用、
 * retry 命中额度错误时自动推进档位并写状态、配置缺失时的降级路径、/provider-degrade 命令注册与执行。
 */

interface RouteResult {
	model: { provider: string; id: string };
	thinkingLevel?: string;
}

interface CapturedModel {
	provider: string;
	id: string;
	name: string;
	thinkingLevels?: readonly string[];
	input?: readonly string[];
	route: (request: unknown, ctx: unknown) => RouteResult | Promise<RouteResult>;
}

interface StubPi {
	registerEntryRenderer: (type: string, renderer: unknown) => void;
	registerVirtualModel: (definition: CapturedModel) => void;
	unregisterVirtualModel: (provider: string, id: string) => void;
	registerCommand: (name: string, options: Omit<CapturedCommand, "name">) => void;
	on: (type: string, handler: (event: unknown, ctx: unknown) => unknown) => void;
	appendEntry: (type: string, data?: unknown) => void;
}

interface CapturedCommand {
	name: string;
	description?: string;
	getArgumentCompletions?: (prefix: string) => Array<{ value: string }> | null;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

const CONFIG = {
	virtualProvider: "yansongda",
	models: [
		{
			id: "deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash · auto",
			thinkingLevels: ["low", "high", "max"],
			chain: ["volcengine/deepseek-v4.1-flash", "workbuddy/deepseek-v4.1-flash"],
		},
	],
};

function makeAgentDir(options: { config?: unknown; state?: unknown } = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "pf-entry-"));
	if (options.config !== undefined) writeFileSync(join(dir, "provider-degrade.json"), JSON.stringify(options.config, null, 2), "utf8");
	if (options.state !== undefined) writeFileSync(join(dir, "provider-degrade-state.json"), JSON.stringify(options.state, null, 2), "utf8");
	return dir;
}

const CONFIG2 = {
	virtualProvider: "yansongda",
	models: [
		{ id: "a", chain: ["volcengine/a", "workbuddy/a"] },
		{ id: "b", chain: ["openrouter/b", "glm/b"] },
	],
};

/** `loadExtension` 会临时改写 `PI_CODING_AGENT_DIR`；每个用例结束后恢复，避免测试间环境污染。 */
let restoreAgentDir: (() => void) | undefined;

afterEach(() => {
	restoreAgentDir?.();
	restoreAgentDir = undefined;
});

async function loadExtension(dir: string) {
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	restoreAgentDir = () => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	};
	const factory = (await import("../extensions/provider-degrade/index.ts")).default;
	const captured: {
		models: CapturedModel[];
		unregistered: string[];
		renderer: unknown;
		commands: string[];
		commandOptions: Map<string, CapturedCommand>;
		handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
		entries: unknown[];
	} = {
		models: [],
		unregistered: [],
		renderer: undefined,
		commands: [],
		commandOptions: new Map(),
		handlers: new Map(),
		entries: [],
	};
	const stub: StubPi = {
		registerEntryRenderer: (_type, renderer) => {
			captured.renderer = renderer;
		},
		registerVirtualModel: (definition) => captured.models.push(definition),
		unregisterVirtualModel: (provider, id) => {
			captured.unregistered.push(`${provider}/${id}`);
		},
		registerCommand: (name, options) => {
			captured.commands.push(name);
			captured.commandOptions.set(name, { name, ...options });
		},
		on: (type, handler) => captured.handlers.set(type, handler),
		appendEntry: (_type, data) => captured.entries.push(data),
	};
	factory(stub as unknown as ExtensionAPI);
	return captured;
}

function makeCtx(options: { idle?: boolean; reloadError?: string; missing?: string[] } = {}) {
	const notifications: Array<{ message: string; kind: string }> = [];
	const status: Array<string | undefined> = [];
	const calls = { reload: 0 };
	return {
		ctx: {
			hasUI: true,
			model: { provider: "yansongda", id: "deepseek-v4.1-flash" },
			modelRegistry: {
				// `missing` 里的 `provider/id` 在目录里查不到（模拟拼写/大小写写错）
				find: (provider: string, id: string) =>
					options.missing?.includes(`${provider}/${id}`) ? undefined : { provider, id },
				hasConfiguredAuth: () => true,
			},
			ui: {
				notify: (message: string, kind: string) => notifications.push({ message, kind }),
				setStatus: (_key: string, text: string | undefined) => status.push(text),
			},
			isIdle: () => options.idle ?? true,
			reload: async () => {
				calls.reload++;
				if (options.reloadError) throw new Error(options.reloadError);
			},
		},
		notifications,
		status,
		calls,
	};
}

function readDegraded(dir: string) {
	return JSON.parse(readFileSync(join(dir, "provider-degrade-state.json"), "utf8")) as {
		degraded: Record<string, { level: number; reason: string; until: number }>;
	};
}

test("注册虚拟模型与 /provider-degrade 命令（provider / id / 思考档位来自配置）", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	assert.deepEqual(captured.commands, ["provider-degrade"]);
	const command = captured.commandOptions.get("provider-degrade");
	assert.ok(command?.description?.includes("degrade"), "description 应含主要子命令 degrade");
	assert.deepEqual(
		command?.getArgumentCompletions?.("res")?.map((item) => item.value),
		["reset"],
	);
	assert.deepEqual(
		command?.getArgumentCompletions?.("degrade 3")?.map((item) => item.value),
		["degrade 30m"],
		"逐词前缀：参数也能补全",
	);
	assert.equal(command?.getArgumentCompletions?.("")?.length, 4);
	assert.equal(captured.models.length, 1);
	const model = captured.models[0];
	assert.ok(model);
	assert.equal(model.provider, "yansongda");
	assert.equal(model.id, "deepseek-v4.1-flash");
	assert.equal(model.name, "DeepSeek V4.1 Flash · auto");
	assert.deepEqual(model.thinkingLevels, ["low", "high", "max"]);
	assert.ok(captured.handlers.has("agent_before_settle"));
	assert.ok(captured.handlers.has("message_end"));
	assert.ok(captured.handlers.has("session_start"));
	assert.ok(captured.handlers.has("model_select"));
});

test("无降级状态：route() 返回主用物理模型", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const { ctx } = makeCtx();
	const decision = await captured.models[0]!.route({ reason: "user", thinkingLevel: "max", messages: [] }, ctx);
	assert.deepEqual(decision, { model: { provider: "volcengine", id: "deepseek-v4.1-flash" }, thinkingLevel: "max" });
});

test("状态文件已降级：route() 返回备用物理模型", async () => {
	const dir = makeAgentDir({
		config: CONFIG,
		state: {
			version: 1,
			degraded: { volcengine: { level: 1, until: Date.now() + 3_600_000, reason: "e2e", at: Date.now() } },
		},
	});
	const captured = await loadExtension(dir);
	const { ctx } = makeCtx();
	const decision = await captured.models[0]!.route({ reason: "user", thinkingLevel: "high", messages: [] }, ctx);
	assert.equal(decision.model.provider, "workbuddy");
	assert.equal(decision.thinkingLevel, "high");
});

test("retry 命中额度错误：自动推进档位、写状态、notify 一次，并保留失败请求的思考档位", async () => {
	const dir = makeAgentDir({ config: CONFIG });
	const captured = await loadExtension(dir);
	const { ctx, notifications } = makeCtx();
	const decision = await captured.models[0]!.route(
		{
			reason: "retry",
			thinkingLevel: "max",
			messages: [],
			failed: {
				model: { provider: "volcengine", id: "deepseek-v4.1-flash" },
				thinkingLevel: "low",
				message: { stopReason: "error", errorMessage: "AccountQuotaExceeded: reset at 2030-01-01 00:00:00" },
			},
		},
		ctx,
	);
	// 推进后失败模型不再是当前档位 → 不 keep，用请求档位
	assert.equal(decision.model.provider, "workbuddy");
	assert.equal(decision.thinkingLevel, "max");

	const state = readDegraded(dir);
	assert.equal(state.degraded.volcengine?.level, 1);
	assert.equal(state.degraded.volcengine?.reason, "AccountQuotaExceeded");
	assert.equal(notifications.length, 1);
	assert.ok(notifications[0]!.message.includes("AccountQuotaExceeded"));
	assert.ok(notifications[0]!.message.includes("workbuddy/deepseek-v4.1-flash"));
});

test("models[].input：声明则透传给注册定义，未声明则不携带该字段", async () => {
	const declared = await loadExtension(
		makeAgentDir({ config: { ...CONFIG, models: [{ ...CONFIG.models[0], input: ["text"] }] } }),
	);
	assert.deepEqual(declared.models[0]?.input, ["text"]);

	const omitted = await loadExtension(makeAgentDir({ config: CONFIG }));
	assert.equal(omitted.models[0]?.input, undefined, "未声明时不传，保持宿主默认（text + image）");
});

test("配置缺失：不注册虚拟模型，session_start 提示未启用", async () => {
	const captured = await loadExtension(makeAgentDir());
	assert.equal(captured.models.length, 0);
	assert.deepEqual(captured.commands, ["provider-degrade"]);
	const { ctx, notifications } = makeCtx();
	captured.handlers.get("session_start")?.({ type: "session_start" }, ctx);
	assert.equal(notifications.length, 1);
	assert.ok(notifications[0]!.message.includes("未启用"));
	assert.equal(notifications[0]!.kind, "error");
});

test("agent_before_settle：额度错误 → 写降级状态、剔除失败消息并续跑一次", async () => {
	const dir = makeAgentDir({ config: CONFIG });
	const captured = await loadExtension(dir);
	const { ctx, notifications } = makeCtx();
	const failedAssistant = {
		role: "assistant",
		provider: "volcengine",
		model: "deepseek-v4.1-flash",
		stopReason: "error",
		errorMessage: "403 InvalidSubscription: subscription has expired, reset at 2030-01-01 00:00:00",
	};
	const result = captured.handlers.get("agent_before_settle")?.(
		{
			outcome: "error",
			entries: [],
			continue: false,
			context: {
				contextEntries: [{ sourceEntry: { id: "entry-1" }, messages: [failedAssistant] }],
				contextMessages: [failedAssistant],
			},
		},
		ctx,
	);

	assert.deepEqual(result, { entries: [{ type: "context_edit", targetId: "entry-1", replacement: null }], continue: true });
	const state = readDegraded(dir);
	assert.equal(state.degraded.volcengine?.level, 1);
	assert.equal(state.degraded.volcengine?.reason, "InvalidSubscription");
	assert.equal(notifications.length, 1);
	assert.ok(notifications[0]!.message.includes("workbuddy/deepseek-v4.1-flash"));
	assert.ok(notifications[0]!.message.startsWith("⚠ volcengine 额度受限"));
	const entry = captured.entries.at(-1) as { kind?: string; from?: string; provider?: string } | undefined;
	assert.equal(entry?.kind, "degrade");
	assert.equal(entry?.from, "volcengine", "settle 路径的受限 provider 取自失败消息");
	assert.equal(entry?.provider, "volcengine", "状态键不变");
});

test("agent_before_settle：非额度错误不接管", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const { ctx } = makeCtx();
	const result = captured.handlers.get("agent_before_settle")?.(
		{
			outcome: "error",
			entries: [],
			continue: false,
			context: {
				contextEntries: [],
				contextMessages: [
					{ role: "assistant", provider: "volcengine", id: "deepseek-v4.1-flash", stopReason: "error", errorMessage: "ECONNRESET" },
				],
			},
		},
		ctx,
	);
	assert.equal(result, undefined);
});

test("agent_before_settle：找不到失败消息所在 entry 时，仍写降级状态但不续跑", async () => {
	const dir = makeAgentDir({ config: CONFIG });
	const captured = await loadExtension(dir);
	const { ctx, notifications } = makeCtx();
	const failedAssistant = {
		role: "assistant",
		provider: "volcengine",
		model: "deepseek-v4.1-flash",
		stopReason: "error",
		errorMessage: "AccountQuotaExceeded: no reset info",
	};
	const result = captured.handlers.get("agent_before_settle")?.(
		{
			outcome: "error",
			entries: [],
			continue: false,
			context: {
				contextEntries: [{ sourceEntry: {}, messages: [failedAssistant] }], // 无 id → 无法剔除
				contextMessages: [failedAssistant],
			},
		},
		ctx,
	);

	assert.equal(result, undefined, "不应续跑");
	assert.equal(readDegraded(dir).degraded.volcengine?.level, 1, "仍应写入降级状态，让下一次请求走备用");
	assert.equal(notifications.length, 1);
});

test("message_end：过期降级后的首次主用成功 → 提示恢复、写墓碑、不重复提示", async () => {
	const dir = makeAgentDir({
		config: CONFIG,
		state: {
			version: 1,
			degraded: { volcengine: { level: 1, until: Date.now() - 1000, reason: "AccountQuotaExceeded", at: Date.now() - 3_600_000 } },
		},
	});
	const captured = await loadExtension(dir);
	const { ctx, notifications, status } = makeCtx();
	const messageEnd = captured.handlers.get("message_end");
	const success = { role: "assistant", provider: "volcengine", model: "deepseek-v4.1-flash", stopReason: "endTurn" };

	messageEnd?.({ message: success }, ctx);
	assert.equal(notifications.length, 1);
	assert.ok(notifications[0]!.message.includes("已恢复"));
	assert.equal(readDegraded(dir).degraded.volcengine?.level, 0, "应写入 level=0 墓碑");
	assert.equal(readDegraded(dir).degraded.volcengine?.reason, "recovered");
	assert.equal(status.at(-1), "⓪ volcengine/deepseek-v4.1-flash", "页脚回到档位 0 的目标");

	messageEnd?.({ message: success }, ctx);
	assert.equal(notifications.length, 1, "墓碑存在时不应重复提示");
});

test("message_end：非主用 provider 的成功响应不触发恢复逻辑", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const { ctx, notifications } = makeCtx();
	captured.handlers.get("message_end")?.({ message: { role: "assistant", provider: "workbuddy", stopReason: "endTurn" } }, ctx);
	assert.equal(notifications.length, 0);
});

test("/provider-degrade degrade 与 reset：手动降级写状态，reset 清除并刷新页脚", async () => {
	const dir = makeAgentDir({ config: CONFIG });
	const captured = await loadExtension(dir);
	const { ctx, notifications, status } = makeCtx();
	const command = captured.commandOptions.get("provider-degrade");
	assert.ok(command);

	await command.handler("degrade 30m", ctx);
	assert.equal(notifications.length, 1, "一次手动降级只提示一条：状态已变化 → 命令不再重复回显");
	assert.ok(
		notifications.at(-1)?.message.startsWith("⚠ 手动降级 volcengine →"),
		"降级 notify 走手动文案，不再是「额度受限（manual）」",
	);
	const state = readDegraded(dir);
	assert.equal(state.degraded.volcengine?.level, 1);
	assert.equal(state.degraded.volcengine?.reason, "manual");
	assert.ok(status.at(-1)?.startsWith("① workbuddy"), "页脚应显示降级后的目标 provider");

	await command.handler("reset", ctx);
	assert.equal(readDegraded(dir).degraded.volcengine, undefined);
	assert.ok(notifications.at(-1)?.message.includes("已清除"));
	assert.equal(status.at(-1), "⓪ volcengine/deepseek-v4.1-flash", "reset 后页脚回到档位 0 的目标");
});

test("/provider-degrade degrade：盘上已有更深档位时，提示实际生效的档位与恢复时间", async () => {
	const config = {
		virtualProvider: "yansongda",
		models: [
			{
				id: "deepseek-v4.1-flash",
				chain: ["volcengine/deepseek-v4.1-flash", "workbuddy/deepseek-v4.1-flash", "glm/deepseek-v4.1-flash"],
			},
		],
	};
	const activeUntil = Date.now() + 7_200_000;
	const dir = makeAgentDir({
		config,
		state: { version: 1, degraded: { volcengine: { level: 2, until: activeUntil, reason: "AccountQuotaExceeded", at: Date.now() } } },
	});
	const captured = await loadExtension(dir);
	const { ctx, notifications } = makeCtx();
	const command = captured.commandOptions.get("provider-degrade");
	assert.ok(command);

	await command.handler("degrade 30m", ctx);

	const output = notifications.at(-1)!.message;
	assert.ok(output.includes("保持 ② glm/deepseek-v4.1-flash"), output);
	assert.ok(output.includes("glm/deepseek-v4.1-flash"), output);
	assert.equal(output.includes("workbuddy/deepseek-v4.1-flash"), false, "不应提示未生效的第 1 档");
	const state = readDegraded(dir).degraded.volcengine;
	assert.equal(state?.level, 2, "不应把档位打回 1");
	assert.equal(state?.until, activeUntil, "不应改写恢复时间");
});

test("/provider-degrade status：未知子命令给出提示，已知 status 输出链路", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const { ctx, notifications } = makeCtx();
	const command = captured.commandOptions.get("provider-degrade");
	assert.ok(command);

	await command.handler("nope", ctx);
	assert.ok(notifications.at(-1)?.message.includes("未知子命令: nope"));

	await command.handler("status", ctx);
	const output = notifications.at(-1)!.message;
	assert.ok(output.includes("yansongda/deepseek-v4.1-flash"));
	assert.ok(output.includes("volcengine/deepseek-v4.1-flash → workbuddy/deepseek-v4.1-flash"));
});

test("session_start：页脚只反映当前选中模型的降级（不再汇总其它 provider）", async () => {
	const dir = makeAgentDir({
		config: CONFIG2,
		state: {
			version: 1,
			degraded: {
				volcengine: { level: 1, until: Date.now() + 3_600_000, reason: "q", at: Date.now() },
				openrouter: { level: 1, until: Date.now() + 3_600_000, reason: "q", at: Date.now() },
			},
		},
	});
	const captured = await loadExtension(dir);
	const { ctx, status } = makeCtx();
	ctx.model = { provider: "yansongda", id: "a" };
	captured.handlers.get("session_start")?.({ type: "session_start" }, ctx);
	assert.ok(status.at(-1)?.startsWith("① workbuddy/a · "), status.at(-1));
	assert.ok(status.at(-1)?.includes("volcengine"), status.at(-1));
	assert.ok(status.at(-1)?.endsWith(" 恢复"), status.at(-1));

	// 切到模型 b：页脚跟随选中模型，显示 b 所在链路的目标与最早恢复时间
	ctx.model = { provider: "yansongda", id: "b" };
	captured.handlers.get("model_select")?.({ type: "model_select" }, ctx);
	assert.ok(status.at(-1)?.startsWith("① glm/b · "), status.at(-1));
	assert.ok(status.at(-1)?.includes("openrouter"), status.at(-1));
	assert.ok(status.at(-1)?.endsWith(" 恢复"), status.at(-1));
});

test("页脚去重：同一文案不重复调用 setStatus", async () => {
	const dir = makeAgentDir({ config: CONFIG });
	const captured = await loadExtension(dir);
	const { ctx, status } = makeCtx();

	captured.handlers.get("session_start")?.({ type: "session_start" }, ctx);
	assert.equal(status.at(-1), "⓪ volcengine/deepseek-v4.1-flash");
	const count = status.length;

	captured.handlers.get("model_select")?.({ type: "model_select" }, ctx);
	captured.handlers.get("message_end")?.(
		{ message: { role: "assistant", provider: "volcengine", model: "deepseek-v4.1-flash", stopReason: "endTurn" } },
		ctx,
	);
	assert.equal(status.length, count, "文案未变不重复写页脚");
});

test("message_end：成功响应后刷新页脚（链路内 provider 都算；非链路 provider 不触发）", async () => {
	const dir = makeAgentDir({
		config: CONFIG,
		state: { version: 1, degraded: { volcengine: { level: 1, until: Date.now() + 3_600_000, reason: "q", at: Date.now() } } },
	});
	const captured = await loadExtension(dir);
	const { ctx, status } = makeCtx();

	captured.handlers.get("message_end")?.(
		{ message: { role: "assistant", provider: "openrouter", stopReason: "endTurn" } },
		ctx,
	);
	assert.equal(status.length, 0, "不属于任何链路的 provider 不触发页脚刷新");

	// chain[1] 的 provider（备用）成功响应也要刷新页脚，否则页脚会停在旧快照
	captured.handlers.get("message_end")?.(
		{ message: { role: "assistant", provider: "workbuddy", stopReason: "endTurn" } },
		ctx,
	);
	assert.ok(status.at(-1)?.startsWith("① workbuddy/deepseek-v4.1-flash · "), status.at(-1));

	const before = status.length;
	captured.handlers.get("message_end")?.(
		{ message: { role: "assistant", provider: "volcengine", model: "deepseek-v4.1-flash", stopReason: "endTurn" } },
		ctx,
	);
	assert.equal(status.length, before, "文案未变不重复写页脚");
});

test("message_end：选中非本扩展模型时，链路内 provider 的成功响应不读状态 / 不刷新页脚", async () => {
	const dir = makeAgentDir({
		config: CONFIG,
		state: { version: 1, degraded: { volcengine: { level: 1, until: Date.now() - 1000, reason: "AccountQuotaExceeded", at: Date.now() - 3_600_000 } } },
	});
	const captured = await loadExtension(dir);
	const { ctx, notifications, status } = makeCtx();
	ctx.model = { provider: "volcengine", id: "deepseek-v4.1-flash" };

	captured.handlers.get("message_end")?.(
		{ message: { role: "assistant", provider: "volcengine", model: "deepseek-v4.1-flash", stopReason: "endTurn" } },
		ctx,
	);
	assert.equal(notifications.length, 0, "非虚拟模型选中时不触发恢复墓碑");
	assert.equal(status.length, 0, "非虚拟模型选中时不刷新页脚");
	assert.equal(readDegraded(dir).degraded.volcengine?.level, 1, "状态不被改写");
});

test("链路项不可用：chain[0] 拼错（目录查不到）→ 走备用 + 写状态 + 通知 + 转录条目 + 页脚", async () => {
	const dir = makeAgentDir({ config: CONFIG });
	const captured = await loadExtension(dir);
	const { ctx, notifications, status } = makeCtx({ missing: ["volcengine/deepseek-v4.1-flash"] });

	const decision = await captured.models[0]!.route({ reason: "user", thinkingLevel: "max", messages: [] }, ctx);
	assert.equal(decision.model.provider, "workbuddy");
	assert.equal(decision.thinkingLevel, "max");

	const state = readDegraded(dir);
	assert.equal(state.degraded.volcengine?.level, 1);
	assert.equal(state.degraded.volcengine?.reason, "unavailable");
	assert.equal(notifications.length, 1);
	assert.ok(notifications[0]!.message.includes("volcengine/deepseek-v4.1-flash 不可用（模型不存在"), notifications[0]!.message);
	assert.ok(notifications[0]!.message.includes("① workbuddy/deepseek-v4.1-flash"), notifications[0]!.message);
	const entry = captured.entries.at(-1) as { kind?: string; ref?: string; reason?: string } | undefined;
	assert.equal(entry?.kind, "unavailable");
	assert.equal(entry?.ref, "volcengine/deepseek-v4.1-flash");
	assert.equal(entry?.reason, "missing", "条目只存原因代码，文案由渲染层映射");
	assert.ok(status.at(-1)?.startsWith("① workbuddy/deepseek-v4.1-flash · "), status.at(-1));
});

test("/provider-degrade status：不可用降级的 reason 展示为「模型不可用」", async () => {
	const dir = makeAgentDir({
		config: CONFIG,
		state: { version: 1, degraded: { volcengine: { level: 1, until: Date.now() + 3_600_000, reason: "unavailable", at: Date.now() } } },
	});
	const captured = await loadExtension(dir);
	const { ctx, notifications } = makeCtx();
	await captured.commandOptions.get("provider-degrade")!.handler("status", ctx);
	const output = notifications.at(-1)!.message;
	assert.ok(output.includes("原因: 模型不可用 · "), output);
});


test("session_shutdown(reason=reload)：撤销本扩展注册的虚拟模型；其它 reason 不撤销", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const shutdown = captured.handlers.get("session_shutdown");
	assert.ok(shutdown, "应注册 session_shutdown 清理");
	shutdown({ type: "session_shutdown", reason: "new" }, makeCtx().ctx);
	assert.deepEqual(captured.unregistered, [], "new/resume/fork 会重建 ModelRuntime，不需要清理");
	shutdown({ type: "session_shutdown", reason: "reload" }, makeCtx().ctx);
	assert.deepEqual(captured.unregistered, ["yansongda/deepseek-v4.1-flash"]);
});

test("/provider-degrade reload：非空闲时提示稍后重载且不触发 reload", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const command = captured.commandOptions.get("provider-degrade");
	assert.ok(command);

	const busy = makeCtx({ idle: false });
	await command.handler("reload", busy.ctx);
	assert.equal(busy.calls.reload, 0, "忙碌时不应调用宿主 reload");
	assert.equal(busy.notifications.length, 1);
	assert.equal(busy.notifications[0]?.kind, "warning");
	assert.ok(busy.notifications[0]?.message.includes("空闲后"), busy.notifications[0]?.message);

	const idle = makeCtx({ idle: true });
	await command.handler("reload", idle.ctx);
	assert.equal(idle.calls.reload, 1);
	assert.equal(idle.notifications.at(-1)?.message, "重新加载 pi-provider-degrade 扩展与配置…");
});

test("/provider-degrade reload：宿主拒绝重载时提示失败原因", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const command = captured.commandOptions.get("provider-degrade");
	assert.ok(command);

	const { ctx, notifications, calls } = makeCtx({
		idle: true,
		reloadError: "Wait for compaction to finish before reloading.",
	});
	await command.handler("reload", ctx);
	assert.equal(calls.reload, 1);
	assert.ok(notifications.at(-1)?.message.includes("重新加载失败"));
	assert.ok(notifications.at(-1)?.message.includes("Wait for compaction"));
});

test("条目渲染：折叠时用宿主注入的 keyHint 提示展开，旧宿主（无 keyHint）省略", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const renderer = captured.renderer as (
		entry: { data: unknown },
		options: { expanded: boolean; keyHint?: (binding: string, description: string) => string },
		theme: { bg: (color: string, text: string) => string; fg: (color: string, text: string) => string },
	) => { render(width: number): readonly string[] };
	const theme = { bg: (_color: string, text: string) => text, fg: (_color: string, text: string) => text };
	const data = {
		kind: "degrade",
		provider: "volcengine",
		from: "volcengine",
		level: 1,
		to: "workbuddy/deepseek-v4.1-flash",
		until: new Date(2026, 9, 28, 23, 59).getTime(),
		reason: "AccountQuotaExceeded",
		trigger: "retry",
		errorMessage: "AccountQuotaExceeded: detail",
	};

	const collapsed = renderer({ data }, { expanded: false, keyHint: (binding, desc) => `${binding}:${desc}` }, theme)
		.render(200)
		.join("\n");
	assert.ok(collapsed.includes("[pi-provider-degrade]"), collapsed);
	assert.ok(collapsed.includes("app.tools.expand:展开错误详情"), collapsed);

	const legacy = renderer({ data }, { expanded: false }, theme).render(200).join("\n");
	assert.equal(legacy.includes("展开错误详情"), false, "旧宿主不传 keyHint 时不渲染提示");

	const expanded = renderer({ data }, { expanded: true, keyHint: (_binding, desc) => desc }, theme)
		.render(200)
		.join("\n");
	assert.ok(expanded.includes("AccountQuotaExceeded: detail"), expanded);
	assert.equal(expanded.includes("展开错误详情"), false, "已展开不加提示");
});

test("条目渲染：手动降级没有可展开的详情，不提示展开", async () => {
	const captured = await loadExtension(makeAgentDir({ config: CONFIG }));
	const renderer = captured.renderer as (
		entry: { data: unknown },
		options: { expanded: boolean; keyHint?: (binding: string, description: string) => string },
		theme: { bg: (color: string, text: string) => string; fg: (color: string, text: string) => string },
	) => { render(width: number): readonly string[] };
	const theme = { bg: (_color: string, text: string) => text, fg: (_color: string, text: string) => text };
	const keyHint = (binding: string, desc: string) => `${binding}:${desc}`;
	const data = {
		kind: "manual",
		provider: "volcengine",
		level: 1,
		to: "workbuddy/deepseek-v4.1-flash",
		until: new Date(2026, 9, 28, 23, 59).getTime(),
	};

	const collapsed = renderer({ data }, { expanded: false, keyHint }, theme).render(200).join("\n");
	assert.ok(collapsed.includes("手动降级 volcengine"), collapsed);
	assert.equal(collapsed.includes("展开错误详情"), false, "手动降级不提示展开");

	const expanded = renderer({ data }, { expanded: true, keyHint }, theme).render(200).join("\n");
	assert.equal(expanded, collapsed, "展开与折叠一致：没有可展开的详情");
});
