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
 * 本文件只做「装配」：默认导出按配置把宿主接到 router —— 注册渲染器 / 命令 / 虚拟模型 / 事件，
 * 并把 pi 的 `ctx` 适配成 router 端口（`createRuntime` 内的 `portsFor` 是唯一接触宿主 IO/UI 的地方）。
 * 档位推进、路由决策、恢复判定、页脚、命令输出与条目行计划在 `../src/router.ts` 与 `../src/ui.ts`；
 * 常量与文案在 `../src/constants.ts`。
 */

import type { ExtensionAPI, ExtensionContext, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { completeCommandArgs, parseCommandArgs } from "../../src/command.ts";
import { type LoadedConfig, type LoadedModel, loadConfig, modelOf } from "../../src/config.ts";
import {
	COMMAND_COMPLETIONS, COMMAND_NAME, DEGRADE_TRIGGER, ENTRY_TYPE, MESSAGES, NOTIFY_KIND, STATUS_KEY,
	THEME_COLOR, THINKING_LEVELS, VIRTUAL_MODEL_API, type NotifyKind,
} from "../../src/constants.ts";
import { refOf, type ModelRef } from "../../src/model-ref.ts";
import { createRouter, type Router, type RouterPorts } from "../../src/router.ts";
import { clearEntry, readState, upsertEntry } from "../../src/state.ts";
import { findFailingAssistant, locateEntryIdFor, type RouteEntryData } from "../../src/transcript.ts";
import { entryRenderPlan, type EntryTone } from "../../src/ui.ts";

// --- 类型别名（宿主注册表 / 思考档位） ---
type ThinkingLevels = NonNullable<VirtualModelDefinition["thinkingLevels"]>;
type ThinkingLevel = ThinkingLevels[number];
type Registry = NonNullable<ExtensionContext["modelRegistry"]>;
/** 宿主注册表里的物理模型（即 router 的 `M`）。 */
type RegistryModel = NonNullable<ReturnType<Registry["find"]>>;
type DegradeRouter = Router<RegistryModel, ThinkingLevel>;

/** `src/ui.ts` 只给语义色，这里映射到宿主前景色名（渲染层唯一知道 pi-tui 的地方；背景色不在此列）。 */
type FgColor = (typeof THEME_COLOR)["DIM" | "ACCENT" | "WARNING" | "SUCCESS"];
const TONE_COLOR: Record<EntryTone, FgColor> = {
	accent: THEME_COLOR.ACCENT,
	success: THEME_COLOR.SUCCESS,
	warning: THEME_COLOR.WARNING,
	dim: THEME_COLOR.DIM,
};

/** 提示：无 UI（`ctx.hasUI === false`）时静默跳过，UI 抛错不影响路由。 */
function notifyUi(ctx: ExtensionContext, message: string, kind: NotifyKind): void {
	if (!ctx.hasUI) return;
	try {
		ctx.ui.notify(message, kind);
	} catch {
		/* 提示失败不影响路由 */
	}
}

// ---------------------------------------------------------------------------
// 运行时：配置 + 闭包状态 + `ctx` → 端口的适配
// ---------------------------------------------------------------------------

/** 装配层运行时：`createRuntime` 产出，供各 `register*` 共用（不含策略，只有适配与索引）。 */
interface Runtime {
	readonly cfg: LoadedConfig;
	/** `message_end` 只需判断 provider 是否属于任一链路的成员（含后备），预先建 Set 避免每轮线性扫描。 */
	readonly chainProviders: ReadonlySet<string>;
	/** 每次按当前 `ctx` 现建 router（router 无状态，档位一律现读状态文件）。 */
	routerFor(ctx: ExtensionContext): DegradeRouter;
}

function createRuntime(pi: ExtensionAPI, cfg: LoadedConfig): Runtime {
	const chainProviders = new Set(cfg.models.flatMap((m) => m.chain.map((ref) => ref.provider)));
	/**
	 * 页脚文案去重：内容未变则不重复调用 `ctx.ui.setStatus`（避免每轮响应重绘）。
	 * 跨 session 共享是有意设计（同一进程内页脚内容一致，无需重绘）。
	 */
	let lastStatus: string | undefined;

	/** 把 `ctx` 适配成 router 端口 —— 本文件唯一接触宿主 IO/UI 的地方。 */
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

	return {
		cfg,
		chainProviders,
		routerFor: (ctx) => createRouter<RegistryModel, ThinkingLevel>(cfg, portsFor(ctx)),
	};
}

// ---------------------------------------------------------------------------
// 注册（每条 `pi.register*` / `pi.on` 一个函数，默认导出只负责按配置编排）
// ---------------------------------------------------------------------------

/**
 * 转录条目渲染器（与配置无关：配置不可用时历史条目仍要能渲染）。
 * 行计划（文案 + 折叠/展开判定 + 前缀）来自 `entryRenderPlan`，这里只做着色与装箱。
 */
function registerEntryRenderer(pi: ExtensionAPI): void {
	pi.registerEntryRenderer<RouteEntryData>(ENTRY_TYPE, (entry, options, theme) => {
		const box = new Box(1, 1, (text) => theme.bg(THEME_COLOR.CUSTOM_MESSAGE_BG, text));
		// 折叠时用宿主注入的 keyHint（用户改键绑定也正确）；旧宿主不传该函数则省略提示
		const hint = options.keyHint?.("app.tools.expand", MESSAGES.entryExpandHint);
		for (const line of entryRenderPlan(entry.data, { expanded: options.expanded, hint })) {
			box.addChild(new Text(line.map((s) => theme.fg(TONE_COLOR[s.tone], s.text)).join(""), 0, 0));
		}
		return box;
	});
}

/** 命令层的两种形态：配置不可用（提示原因后返回）或可用（走 runtime）。 */
type CommandMode = { ok: true; runtime: Runtime } | { ok: false; reason: string };

/** `/provider-degrade`：只解析参数并把要显示的文本交给 router（策略与文案都不在这里）。 */
function registerCommand(pi: ExtensionAPI, mode: CommandMode): void {
	pi.registerCommand(COMMAND_NAME, {
		description: mode.ok ? MESSAGES.commandDescription : MESSAGES.commandDescriptionDisabled,
		getArgumentCompletions: (prefix) => completeCommandArgs(prefix, COMMAND_COMPLETIONS),
		handler: async (args, ctx) => {
			if (!mode.ok) {
				notifyUi(ctx, MESSAGES.disabled(mode.reason), NOTIFY_KIND.ERROR);
				return;
			}
			const { runtime } = mode;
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
				selection && selection.provider === runtime.cfg.virtualProvider ? modelOf(runtime.cfg, selection.id) : undefined;
			const target: LoadedModel | undefined = selected ?? runtime.cfg.models[0];
			if (!target) {
				notifyUi(ctx, MESSAGES.noVirtualModel, NOTIFY_KIND.ERROR);
				return;
			}

			const router = runtime.routerFor(ctx);
			let outcome: { text?: string; kind: NotifyKind };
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
			// 手动降级的成功反馈由降级通知承担 → 没有回显时不弹提示
			if (outcome.text) notifyUi(ctx, outcome.text, outcome.kind);
		},
	});
}

/** 每个虚拟模型一个注册项：`route()` 每次请求现建 router（策略在 `src/router.ts`）。 */
function registerVirtualModels(pi: ExtensionAPI, runtime: Runtime): void {
	for (const model of runtime.cfg.models) {
		pi.registerVirtualModel({
			provider: runtime.cfg.virtualProvider,
			id: model.config.id,
			name: model.config.name ?? model.config.id,
			thinkingLevels: (model.config.thinkingLevels ?? THINKING_LEVELS) as ThinkingLevels,
			// 未声明时不传该字段，保持宿主默认（text + image）
			input: model.config.input,
			contextWindow: model.config.contextWindow,
			maxTokens: model.config.maxTokens,
			route(request, ctx) {
				return runtime.routerFor(ctx).route(model, request);
			},
		});
	}
}

/** 事件装配：重载清理 / 兜底降级 / 恢复提示与页脚刷新。 */
function registerEvents(pi: ExtensionAPI, runtime: Runtime): void {
	// 重载清理：宿主 /reload 复用同一个 ModelRuntime，旧虚拟模型注册不会自动失效。
	// 只有 reload 需要清理（new/resume/fork 会重建 ModelRuntime，quit 无需）；否则配置里删掉/改名的
	// 虚拟模型会继续留在 /model 并用旧配置路由。
	pi.on("session_shutdown", (event) => {
		if (event.reason !== "reload") return;
		for (const model of runtime.cfg.models) {
			try {
				pi.unregisterVirtualModel(runtime.cfg.virtualProvider, model.config.id);
			} catch {
				/* 清理失败不影响 reload */
			}
		}
	});

	// 兜底路径：不可重试的额度错误（403 订阅过期等），剔除失败消息并续跑一次。
	pi.on("agent_before_settle", (event, ctx) => {
		if (event.outcome !== "error") return;

		const selection = ctx.model;
		if (!selection || selection.provider !== runtime.cfg.virtualProvider) return;
		const model = modelOf(runtime.cfg, selection.id);
		if (!model || model.chain.length < 2) return;

		const context = event.context;
		const assistant = findFailingAssistant(context?.contextMessages ?? []);
		if (!assistant) return;

		// 先写降级状态：即便找不到失败消息所在的 entry（无法续跑），下一次请求也会走备用
		const entry = runtime.routerFor(ctx).applyFailure(model, {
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

	// 恢复提示 + 页脚保真（每条成功响应后按选中模型刷新）。
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (!message || message.role !== "assistant") return;
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		if (!runtime.chainProviders.has(message.provider)) return;
		const selection = ctx.model;
		const selected =
			selection && selection.provider === runtime.cfg.virtualProvider
				? modelOf(runtime.cfg, selection.id)
				: undefined;
		if (!selected) return;
		// 只有「响应 provider 就是当前选中模型的状态键」且窗口刚过期时才需要读状态 / 写墓碑；
		// 备用 provider 的成功响应只需刷新页脚（刷新内部自带 lastStatus 去重，不读盘）。
		if (message.provider === selected.stateKey) {
			runtime.routerFor(ctx).notePrimarySuccess(message.provider);
			return;
		}
		runtime.routerFor(ctx).refreshStatus();
	});

	// 模型切换：页脚常驻内容随选中模型变化。
	pi.on("model_select", (_event, ctx) => {
		runtime.routerFor(ctx).refreshStatus();
	});

	// 会话启动：把当前选中模型的目标与恢复时间显示到页脚。
	pi.on("session_start", (_event, ctx) => {
		runtime.routerFor(ctx).refreshStatus();
	});
}

export default function (pi: ExtensionAPI) {
	const result = loadConfig();
	registerEntryRenderer(pi);

	// --- 配置不可用：提示原因，不做任何路由接管 ---
	if (!result.ok) {
		const reason = result.error;
		registerCommand(pi, { ok: false, reason });
		pi.on("session_start", (_event, ctx) => notifyUi(ctx, MESSAGES.disabled(reason), NOTIFY_KIND.ERROR));
		return;
	}

	const runtime = createRuntime(pi, result.loaded);
	registerCommand(pi, { ok: true, runtime });
	registerVirtualModels(pi, runtime);
	registerEvents(pi, runtime);
}
