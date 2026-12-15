/**
 * provider-degrade — 虚拟模型 + 链路路由 + 配额耗尽自动降级。
 *
 * 读取 `<agentDir>/provider-degrade.json`（`agentDir = $PI_CODING_AGENT_DIR || ~/.pi/agent`），为每条
 * `models[]` 注册一个虚拟模型（默认 provider = `yansongda`），把请求路由到 `chain[0]`，命中额度/订阅/欠费类
 * 错误时自动沿 `chain[1..]` 推进：
 * - 只有额度类错误才降级；429 瞬时限流 / 5xx / 网络错误不干预，交回 Pi 自身重试
 * - 降级状态写入共享文件（跨 session、跨进程、跨前后台 subagent 生效）
 * - 两条触发路径：reason === "retry" 快路径；agent_before_settle 兜底路径
 * - 页脚常驻：档位 0 显示 `⓪ <目标>`；降级中显示 `① <当前目标> · <恢复方> <时间> 恢复`（时间统一 `YYYY-MM-DD HH:mm`）
 *
 * 本文件只做「装配」：注册虚拟模型 / 事件 / 命令 / 渲染器，并把 pi 的 `ctx` 适配成 router 端口。
 * 档位推进、路由决策、恢复判定、页脚与命令输出在 `../src/router.ts`；常量与文案在 `../src/constants.ts`。
 */

import type { ExtensionAPI, ExtensionContext, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { parseCommandArgs } from "../src/command.ts";
import { type LoadedModel, loadConfig } from "../src/config.ts";
import {
	COMMAND_COMPLETIONS, COMMAND_NAME, DEGRADE_TRIGGER, ENTRY_KIND, ENTRY_PREFIX, ENTRY_TYPE, MESSAGES,
	NOTIFY_KIND, STATUS_KEY, THEME_COLOR, THINKING_LEVELS, VIRTUAL_MODEL_API, type NotifyKind,
} from "../src/constants.ts";
import { refOf, refText, type ModelRef } from "../src/model-ref.ts";
import { createRouter, type RouterPorts } from "../src/router.ts";
import { clearEntry, readState, upsertEntry } from "../src/state.ts";
import { findFailingAssistant, locateEntryIdFor, type RouteEntryData } from "../src/transcript.ts";
import { degradeLine, entryErrorDetail, entryErrorText, entryNoDataText, recoverNotice } from "../src/ui.ts";

// --- 类型别名（宿主注册表 / 思考档位） ---
type ThinkingLevels = NonNullable<VirtualModelDefinition["thinkingLevels"]>;
type ThinkingLevel = ThinkingLevels[number];
type Registry = NonNullable<ExtensionContext["modelRegistry"]>;
/** 宿主注册表里的物理模型（即 router 的 `M`）。 */
type RegistryModel = NonNullable<ReturnType<Registry["find"]>>;

export default function (pi: ExtensionAPI) {
	const result = loadConfig();

	// --- 转录内可见条目（不进模型上下文） ---
	pi.registerEntryRenderer<RouteEntryData>(ENTRY_TYPE, (entry, options, theme) => {
		const data = entry.data;
		const box = new Box(1, 1, (text) => theme.bg(THEME_COLOR.CUSTOM_MESSAGE_BG, text));
		// 前缀统一加在渲染层：所有条目（含无数据）同一出口，模板本身不带前缀
		const prefix = theme.fg(THEME_COLOR.ACCENT, ENTRY_PREFIX);
		// 折叠时用宿主注入的 keyHint（用户改键绑定也正确）；旧宿主不传该函数则省略提示
		const expandHint = (): string | undefined =>
			options.expanded ? undefined : options.keyHint?.("app.tools.expand", MESSAGES.entryExpandHint);
		if (!data) {
			box.addChild(new Text(`${prefix} ${theme.fg(THEME_COLOR.DIM, entryNoDataText())}`, 0, 0));
			return box;
		}
		if (data.kind === ENTRY_KIND.RECOVER) {
			box.addChild(new Text(`${prefix} ${theme.fg(THEME_COLOR.SUCCESS, recoverNotice(data.provider))}`, 0, 0));
		} else if (data.kind === ENTRY_KIND.ERROR) {
			box.addChild(new Text(`${prefix} ${theme.fg(THEME_COLOR.WARNING, entryErrorText(data.provider))}`, 0, 0));
			if (options.expanded) box.addChild(new Text(theme.fg(THEME_COLOR.DIM, entryErrorDetail(data.message)), 0, 0));
			const hint = expandHint();
			if (hint) box.addChild(new Text(theme.fg(THEME_COLOR.DIM, hint), 0, 0));
		} else {
			// 文案与 notify 同一句
			const line = degradeLine({
				trigger: data.trigger,
				provider: data.from,
				reason: data.reason,
				level: data.level,
				to: data.to,
				until: data.until,
			});
			box.addChild(new Text(`${prefix} ${theme.fg(THEME_COLOR.WARNING, line)}`, 0, 0));
			// 手动降级没有错误原文（`errorMessage` 只是占位符 `MANUAL_DEGRADE_NOTE`）：不提示展开，展开也不回显占位文本
			const hasErrorDetail = data.trigger !== DEGRADE_TRIGGER.MANUAL;
			if (options.expanded && hasErrorDetail)
				box.addChild(new Text(theme.fg(THEME_COLOR.DIM, entryErrorDetail(data.errorMessage)), 0, 0));
			const hint = hasErrorDetail ? expandHint() : undefined;
			if (hint) box.addChild(new Text(theme.fg(THEME_COLOR.DIM, hint), 0, 0));
		}
		return box;
	});

	// --- 配置不可用：提示原因，不做任何路由接管 ---
	if (!result.ok) {
		const reason = result.error;
		pi.on("session_start", (_event, ctx) => {
			if (ctx.hasUI) ctx.ui.notify(MESSAGES.disabled(reason), NOTIFY_KIND.ERROR);
		});
		pi.registerCommand(COMMAND_NAME, {
			description: MESSAGES.commandDescriptionDisabled,
			handler: async (_args, ctx) => {
				if (ctx.hasUI) ctx.ui.notify(MESSAGES.disabled(reason), NOTIFY_KIND.ERROR);
			},
		});
		return;
	}

	const cfg = result.loaded;
	const models = cfg.models;
	const byId = new Map(models.map((m) => [m.config.id, m] as const));
	/** `message_end` 只需判断 provider 是否属于任一链路的 `chain[0]`，预先建 Set 避免每轮线性扫描。 */
	const stateKeys = new Set(models.map((m) => m.stateKey));
	/** 页脚文案去重：内容未变则不重复调用 `ctx.ui.setStatus`（避免每轮响应重绘）。 */
	let lastStatus: string | undefined;

	function notifyUi(ctx: ExtensionContext, message: string, kind: NotifyKind): void {
		if (!ctx.hasUI) return;
		try {
			ctx.ui.notify(message, kind);
		} catch {
			/* 提示失败不影响路由 */
		}
	}

	/**
	 * 把 pi 的 `ctx` 适配成 router 端口 —— 本文件唯一接触宿主 IO/UI 的地方。
	 *
	 * router 自身无状态（状态都在状态文件里），因此每次调用按当前 `ctx` 现建一个即可。
	 */
	function portsFor(ctx: ExtensionContext): RouterPorts<RegistryModel> {
		const registry = ctx.modelRegistry;
		const find = (ref: ModelRef): RegistryModel | undefined => {
			try {
				return registry?.find(ref.provider, ref.id);
			} catch {
				return undefined;
			}
		};
		return {
			now: () => Date.now(),
			selection: () => {
				const selected = ctx.model;
				return selected ? { provider: selected.provider, id: selected.id } : undefined;
			},
			readState: () => readState(cfg.stateFile),
			upsert: (provider, entry, now) => upsertEntry(cfg.stateFile, provider, entry, now),
			clear: (provider, now) => clearEntry(cfg.stateFile, provider, now),
			/** 只有「模型存在且已配置凭证」才算可用；返回的模型供 route() 直接派发。 */
			resolve: (ref) => {
				const model = find(ref);
				if (!model) return undefined;
				// 宿主契约：`ModelRoute` 必须指向物理模型；虚拟 provider 的 `hasConfiguredAuth` 也会返回 true，因此先排除
				if (model.api === VIRTUAL_MODEL_API) return undefined;
				try {
					return registry?.hasConfiguredAuth(model) ? model : undefined;
				} catch {
					return undefined;
				}
			},
			/** 兜底：目录里的主用对象（让 Pi 报出真实错误）。 */
			catalog: find,
			notify: (message, kind) => notifyUi(ctx, message, kind),
			append: (data) => {
				if (!cfg.transcriptNotice) return;
				try {
					pi.appendEntry(ENTRY_TYPE, data);
				} catch {
					/* 转录不可写不影响路由 */
				}
			},
			setStatus: (text) => {
				if (text === lastStatus) return; // 文案未变不重绘
				lastStatus = text;
				if (!ctx.hasUI) return;
				try {
					ctx.ui.setStatus(STATUS_KEY, text);
				} catch {
					/* ignore */
				}
			},
		};
	}

	const routerFor = (ctx: ExtensionContext) => createRouter<RegistryModel, ThinkingLevel>(cfg, portsFor(ctx));

	// --- 注册虚拟模型 ---
	for (const model of models) {
		pi.registerVirtualModel({
			provider: cfg.virtualProvider,
			id: model.config.id,
			name: model.config.name ?? model.config.id,
			thinkingLevels: (model.config.thinkingLevels ?? THINKING_LEVELS) as ThinkingLevels,
			// 未声明时不传该字段，保持宿主默认（text + image）
			input: model.config.input,
			contextWindow: model.config.contextWindow,
			maxTokens: model.config.maxTokens,
			route(request, ctx) {
				return routerFor(ctx).route(model, request);
			},
		});
	}

	// --- 重载清理：宿主 /reload 复用同一个 ModelRuntime，旧虚拟模型注册不会自动失效 ---
	// 只有 reload 需要清理（new/resume/fork 会重建 ModelRuntime，quit 无需）；否则配置里删掉/改名的
	// 虚拟模型会继续留在 /model 并用旧配置路由。
	pi.on("session_shutdown", (event) => {
		if (event.reason !== "reload") return;
		for (const model of models) {
			try {
				pi.unregisterVirtualModel(cfg.virtualProvider, model.config.id);
			} catch {
				/* 清理失败不影响 reload */
			}
		}
	});

	// --- 兜底路径：不可重试的额度错误（403 订阅过期等），剔除失败消息并续跑一次 ---
	pi.on("agent_before_settle", (event, ctx) => {
		if (event.outcome !== "error") return;

		const selection = ctx.model;
		if (!selection || selection.provider !== cfg.virtualProvider) return;
		const model = byId.get(selection.id);
		if (!model || model.chain.length < 2) return;

		const context = event.context;
		const assistant = findFailingAssistant(context?.contextMessages ?? []);
		if (!assistant) return;

		// 先写降级状态：即便找不到失败消息所在的 entry（无法续跑），下一次请求也会走备用
		const entry = routerFor(ctx).applyFailure(model, {
			errorText: String(assistant.errorMessage),
			failedRef: refOf(assistant),
			trigger: DEGRADE_TRIGGER.SETTLE,
		});
		if (!entry) return;

		const targetId = locateEntryIdFor(context?.contextEntries ?? [], assistant);
		if (!targetId) return;

		return {
			entries: [...(event.entries ?? []), { type: "context_edit", targetId, replacement: null }],
			continue: true,
		};
	});

	// --- 恢复提示 + 页脚保真（每条成功响应后按选中模型刷新） ---
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (!message || message.role !== "assistant") return;
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		if (!stateKeys.has(message.provider)) return;
		const router = routerFor(ctx);
		// 恢复判定与页脚刷新共用同一份已读快照（不再二次读状态 / 二次刷新）
		router.notePrimarySuccess(message.provider);
	});

	// --- 模型切换：页脚常驻内容随选中模型变化 ---
	pi.on("model_select", (_event, ctx) => {
		routerFor(ctx).refreshStatus();
	});

	// --- 会话启动：把当前选中模型的目标与恢复时间显示到页脚 ---
	pi.on("session_start", (_event, ctx) => {
		routerFor(ctx).refreshStatus();
	});

	// --- /provider-degrade 命令 ---
	pi.registerCommand(COMMAND_NAME, {
		description: MESSAGES.commandDescription,
		getArgumentCompletions: (prefix: string) => {
			const text = prefix.trim().toLowerCase();
			if (!text) return [...COMMAND_COMPLETIONS];
			// 逐词前缀匹配：既支持子命令（"res" → reset），也支持带参数项（"degrade 3" → "degrade 30m"）
			const tokens = text.split(/\s+/);
			return COMMAND_COMPLETIONS.filter((item) => {
				const valueTokens = item.value.toLowerCase().split(/\s+/);
				return tokens.every((token, index) => (valueTokens[index] ?? "").startsWith(token));
			});
		},
		handler: async (args, ctx) => {
			const parsed = parseCommandArgs(args);

			if (parsed.action === "reload") {
				// 宿主 1.10 起 `ctx.reload()` 在流式/压缩中会抛错：先判空闲，再兜住压缩等其它情况
				if (!ctx.isIdle()) {
					notifyUi(ctx, MESSAGES.reloadBusy, NOTIFY_KIND.WARNING);
					return;
				}
				notifyUi(ctx, MESSAGES.reloading, NOTIFY_KIND.INFO);
				try {
					await ctx.reload();
				} catch (err) {
					notifyUi(ctx, MESSAGES.reloadFailed(err instanceof Error ? err.message : String(err)), NOTIFY_KIND.WARNING);
				}
				return;
			}

			const selection = ctx.model;
			const selected =
				selection && selection.provider === cfg.virtualProvider ? byId.get(selection.id) : undefined;
			const target: LoadedModel | undefined = selected ?? models[0];
			if (!target) {
				notifyUi(ctx, MESSAGES.noVirtualModel, NOTIFY_KIND.ERROR);
				return;
			}

			const router = routerFor(ctx);
			let outcome: { text: string; kind: NotifyKind };
			if (parsed.action === "reset") {
				outcome = router.reset(target);
			} else if (parsed.action === "degrade") {
				outcome = router.manualDegrade(target, parsed.durationMs);
			} else {
				const selectionText = selection ? `${selection.provider}/${selection.id}` : undefined;
				outcome = {
					text: router.statusLines({ selection: selectionText, unknown: parsed.unknown }).join("\n"),
					kind: NOTIFY_KIND.INFO,
				};
			}
			// 手动降级的成功反馈由降级通知承担 → 回显可能为空，不弹空提示（status 的空行分隔不受影响）
			if (outcome.text.trim()) notifyUi(ctx, outcome.text, outcome.kind);
		},
	});
}
