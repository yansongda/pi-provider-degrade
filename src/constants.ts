/**
 * 全项目常量与用户文案模板（叶子模块：不 import 项目内任何模块、不碰 IO）。
 *
 * - 机器常量：键名、文件名、字面量枚举值、默认值 —— 避免同一字符串散落在多个文件里被改歪
 * - 用户文案：`MESSAGES` 里「一句话 = 一个模板」；模板只接收原始值或**已格式化**字符串
 *   （时间由调用方 `formatClock` 之后传入），因此本模块保持零依赖
 */

// ---------------------------------------------------------------------------
// 身份与键
// ---------------------------------------------------------------------------

/** 扩展名：同时作为状态键、转录条目类型与文件名前缀（有意共用同一命名空间）。 */
export const EXTENSION_NAME = "provider-degrade";
/** 页脚常驻状态的键（`ctx.ui.setStatus` 的第一个参数）。 */
export const STATUS_KEY = EXTENSION_NAME;
/** 转录条目类型（`pi.appendEntry` / `registerEntryRenderer` 的 customType）。 */
export const ENTRY_TYPE = EXTENSION_NAME;
export const COMMAND_NAME = "provider-degrade";
export const COMMAND_USAGE = `/${COMMAND_NAME} [status | degrade [时长] | reset | reload]`;
/** 用户文案里的来源前缀（包名；转录条目与「未启用」提示共用）。 */
export const CHAIN_PREFIX = "[pi-provider-degrade]";
/** 转录内可见条目的前缀（与来源前缀同字，便于对照）。 */
export const ENTRY_PREFIX = CHAIN_PREFIX;

/**
 * 档位徽标：0–9 用圈码，≥10 直接数字（链长建议 ≤5，这里只做防御）。
 * 页脚、`/provider-degrade status`、降级/恢复文案一律用它表达「链路档位」，不再出现 `level=N`。
 */
export const LEVEL_BADGES = ["⓪", "①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨"] as const;
/** 档位 0（链路第一个 provider）的徽标。 */
export const PRIMARY_BADGE = LEVEL_BADGES[0];

// ---------------------------------------------------------------------------
// 路径与文件名
// ---------------------------------------------------------------------------

export const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
/** agentDir 的默认位置：`<home>/.pi/agent`。 */
export const AGENT_DIR_SEGMENTS = [".pi", "agent"] as const;
export const CONFIG_FILE_NAME = `${EXTENSION_NAME}.json`;
export const STATE_FILE_NAME = `${EXTENSION_NAME}-state.json`;
/** 原子写的临时文件后缀（前缀为状态文件路径 + pid）。 */
export const STATE_TMP_SUFFIX = ".tmp";

// ---------------------------------------------------------------------------
// 状态文件与转录条目的字面量
// ---------------------------------------------------------------------------

export const STATE_VERSION = 1;

/** 降级原因（`DegradeEntry.reason`）：命中 pattern 时写 pattern 原文；以下为内部原因。 */
export const DEGRADE_REASON = {
	RECOVERED: "recovered",
	MANUAL: "manual",
	/** 链路项不可用（模型不存在 / 未配置凭证）：非额度错误，但同样推进档位。 */
	UNAVAILABLE: "unavailable",
} as const;

/**
 * 额度类错误的触发路径（转录条目 `trigger`，仅落盘留痕）：`retry` 快路径与 `agent_before_settle` 兜底路径。
 * 手动降级与链路项不可用由条目种类（`ENTRY_KIND.MANUAL` / `ENTRY_KIND.UNAVAILABLE`）表达，不混入这里。
 */
export const DEGRADE_TRIGGER = {
	RETRY: "retry",
	SETTLE: "settle",
} as const;

export type DegradeTrigger = (typeof DEGRADE_TRIGGER)[keyof typeof DEGRADE_TRIGGER];

export const NOTIFY_KIND = { INFO: "info", WARNING: "warning", ERROR: "error" } as const;
export type NotifyKind = (typeof NOTIFY_KIND)[keyof typeof NOTIFY_KIND];

/** 转录条目种类（`RouteEntryData.kind`）：即事件本身，渲染层据此选模板。 */
export const ENTRY_KIND = {
	DEGRADE: "degrade",
	/** 手动 `/provider-degrade degrade`：没有错误原文，也没有受限方以外的信息。 */
	MANUAL: "manual",
	RECOVER: "recover",
	ERROR: "error",
	UNAVAILABLE: "unavailable",
} as const;

/** 链路项不可用的原因（转录条目 `unavailable.reason`，由渲染层映射成文案）。 */
export const UNAVAILABLE_REASON = {
	/** 目录里查不到（多半是拼写/大小写） */
	MISSING: "missing",
	/** 目录里有但未配置凭证 */
	NOAUTH: "noauth",
} as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASON)[keyof typeof UNAVAILABLE_REASON];

/** TUI 主题色名（渲染层用）。 */
export const THEME_COLOR = {
	DIM: "dim",
	ACCENT: "accent",
	WARNING: "warning",
	SUCCESS: "success",
	CUSTOM_MESSAGE_BG: "customMessageBg",
} as const;

/** 虚拟模型可声明的输入类型（宿主契约：缺省为 text + image）。 */
export const MODEL_INPUT_KINDS = ["text", "image"] as const;
/** 宿主虚拟模型目录条目的 api 标记（`ModelRoute` 不能指向虚拟模型，resolve 时据此过滤）。 */
export const VIRTUAL_MODEL_API: string = "pi-virtual";
export type ModelInputKind = (typeof MODEL_INPUT_KINDS)[number];

// ---------------------------------------------------------------------------
// 默认值
// ---------------------------------------------------------------------------

/**
 * 内置额度类错误关键词（子串、忽略大小写）。
 *
 * 后 10 项对齐宿主 pi-ai 的 `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`：这些错误宿主判为
 * 「不可重试的额度/订阅限制」，只会走 `agent_before_settle` 兜底，因此必须在这里命中才会降级
 *（宿主用正则表达式的几处，这里只取等价的字面子串；Zhipu 的 `"code": 1308` 因空白变体多，子串匹配覆盖不全）。
 */
export const DEFAULT_DEGRADE_PATTERNS: readonly string[] = [
	"AccountQuotaExceeded",
	"QuotaExceeded",
	"AgentPlanQuotaExceeded",
	"SetLimitExceeded",
	"InvalidSubscription",
	"subscription has expired",
	"AccountOverdueError",
	"ServiceOverdue",
	"overdue balance",
	"usage quota",
	"exceeded the quota",
	"insufficient_quota",
	"out of budget",
	"billing",
	// --- 对齐宿主 pi-ai 的不可重试额度错误清单（1.10） ---
	"GoUsageLimitError",
	"FreeUsageLimitError",
	"Monthly usage limit reached",
	"available balance",
	"subscription_sharing_usage_limit_exceeded",
	"subscription_sharing_workplace_individual_usage_limit_exceeded",
	"Monthly Google AI Ultra allowance reached",
	"is not available on the Google AI Ultra plan",
	"reached your monthly",
	"reached today's",
];

export const DEFAULT_RESET_PATTERN =
	"reset at\\s+(\\d{4}-\\d{2}-\\d{2})[ T](\\d{2}:\\d{2}:\\d{2})(?:\\s*([+-]\\d{2}:?\\d{2}))?";

export const DEFAULT_DEGRADE_MS = 60 * 60 * 1000;
export const MAX_DEGRADE_MS = 30 * 24 * 60 * 60 * 1000;
/** 降级时长下限：`clampDegradeMs` 统一钳制，`maxDegradeMs` 低于它时按它处理。 */
export const MIN_DEGRADE_MS = 60 * 1000;

/** 过期条目保留时长：超过 `until + PRUNE_AFTER_MS` 的条目在写入时被清理。 */
export const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;

/** 全部思考档位（`models[].thinkingLevels` 缺省时使用）。 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 转录条目里保存的错误原文上限（防止会话文件被超长错误撑大）。 */
export const MAX_ERROR_STORE_CHARS = 2000;
/** 转录条目展开时展示的错误原文上限。 */
export const MAX_ERROR_DISPLAY_CHARS = 600;

// ---------------------------------------------------------------------------
// 用户文案模板（一句话 = 一个模板）
// ---------------------------------------------------------------------------

/** 状态文件写入失败时追加到降级提示后的说明（仅 notify 传，转录条目不带）。 */
export const WRITE_FAILED_SUFFIX = "；状态写入失败，仅本进程生效";

/** 降级类通知的公共字段：徽标、目标、已格式化恢复时间，以及仅 notify 需要的写失败说明。 */
interface NoticeBase {
	badge: string;
	to: string;
	untilText: string;
	writeFailed?: boolean;
}

export const MESSAGES = {
	// --- 启动 / 未启用 ---
	/** 配置加载失败：扩展未启用（notify，error）。 */
	disabled: (reason: string) => `${CHAIN_PREFIX} 未启用（${reason}）`,
	commandDescription: `虚拟模型路由：${COMMAND_USAGE}`,
	commandDescriptionDisabled: "虚拟模型路由（未启用）",

	// --- 运行时：降级 / 恢复 ---
	/** 降级文案：notify 与转录条目共用同一句（`writeFailed` 仅 notify 传，追加「仅本进程生效」说明）。 */
	quotaLimited: (p: NoticeBase & { provider: string; reason: string }) =>
		`⚠ ${p.provider} 额度受限（${p.reason}）→ ${p.badge} ${p.to} · ${p.untilText} 恢复${p.writeFailed ? WRITE_FAILED_SUFFIX : ""}`,
	/** 手动降级文案（`/provider-degrade degrade`）：同样被 notify 与转录条目共用；没有「受限原因」可述，故不套用上面那句。 */
	manualDegradeNotice: (p: NoticeBase & { provider: string }) =>
		`⚠ 手动降级 ${p.provider} → ${p.badge} ${p.to} · ${p.untilText} 恢复${p.writeFailed ? WRITE_FAILED_SUFFIX : ""}`,
	/** 链路项不可用文案：notify 与转录条目共用同一句（句首点名被跳过的 `provider/id`）。 */
	unavailableNotice: (p: NoticeBase & { ref: string; reason: string }) =>
		`⚠ ${p.ref} 不可用（${p.reason}）→ ${p.badge} ${p.to} · ${p.untilText} 恢复${p.writeFailed ? WRITE_FAILED_SUFFIX : ""}`,
	/** 不可用原因：目录里查不到（多半是拼写/大小写）与目录里有但没凭证，处置方式不同，必须分开说。 */
	unavailableReasonMissing: "模型不存在，检查拼写/大小写",
	unavailableReasonNoAuth: "未配置凭证",
	/** 转录条目展开后的不可用项清单（一次跳过多个时逐项列出）。 */
	unavailableDetail: (items: string) => `不可用项: ${items}`,
	/** 不可用项清单的单项。 */
	unavailableItem: (p: { ref: string; reason: string }) => `${p.ref}（${p.reason}）`,
	/** 转录条目展开后的修复提示（状态窗口内不会回探主用，可手动清除立即生效）。 */
	unavailableFixHint: "修好配置后可 /provider-degrade reset 立即回到主用",
	/** `/provider-degrade status` 里 `reason: "unavailable"` 的可读文案。 */
	reasonUnavailable: "模型不可用",
	/** 恢复文案：notify 与转录条目共用同一句（`⓪` 后的 provider 是恢复方）。 */
	recovered: (provider: string) => `✓ 已恢复到 ${PRIMARY_BADGE} ${provider}`,
	/** 路由异常（已回到档位 0）的转录条目文案。 */
	routeError: (provider: string) => `⚠ 路由异常（已回到 ${PRIMARY_BADGE} ${provider}）`,
	/** 决策档位与解析结果不一致的异常文案（理论上不出现，兜底留痕）。 */
	routeResolveMismatch: (ref: string) => `路由决策 ${ref} 解析失败，已回落主用`,
	/** 全链路不可用且主用也无法回落时的抛错文案。 */
	unavailable: (primaryRef: string) => `${CHAIN_PREFIX} ${primaryRef} 与全部后备链路均不可用`,

	// --- 转录条目 ---
	entryNoData: "（无数据）",

	// --- 页脚（常驻显示当前选中模型的目标物理模型） ---
	/** 档位 0 / 降级都用「徽标 + 目标」；`badge` 由 `levelBadge` 选择。 */
	footerActive: (p: { badge: string; target: string }) => `${p.badge} ${p.target}`,
	/**
	 * 降级中（档位 ≥ 1）：`<徽标> <当前目标> · <恢复方> <恢复时间> 恢复`。
	 * 恢复时间与 provider 由 router 的 `earliestRecovery` 给出（链路内活跃条目里最早者）；页脚不用 `⚠`，
	 * 警示语义保留在 notify 与转录条目（那里是「事件」）。
	 */
	footerDegraded: (p: { badge: string; target: string; provider: string; untilText: string }) =>
		`${p.badge} ${p.target} · ${p.provider} ${p.untilText} 恢复`,

	// --- /provider-degrade status ---
	headerCurrent: (ref: string) => `当前: ${ref}`,
	headerConfig: (path: string) => `配置: ${path}`,
	headerStateFile: (path: string) => `状态文件: ${path}`,
	notSelected: "（未选择）",
	describeLink: (chainText: string) => `  链路: ${chainText}`,
	describeState: (status: string) => `  状态: ${status}`,
	/** 活跃档位不可用（模型不存在 / 未配置凭证）时，实际会派发的兜底档位。 */
	describeEffective: (p: { badge: string; ref: string }) => `  实际: ${p.badge} ${p.ref}`,
	describeReason: (p: { reason: string; untilText: string }) => `  原因: ${p.reason} · ${p.untilText} 恢复`,
	/** 链路分隔符（`describeLink` 用）。 */
	chainSeparator: " → ",
	/** 档位 0 与降级共用：`⓪ <目标>` / `① <目标>`。 */
	stateAt: (badge: string, ref: string) => `${badge} ${ref}`,
	/** 窗口已过期（尚未被下一条主用成功响应确认）：回到档位 0 的目标用 provider 标识。 */
	stateExpired: (primary: string) => `已过期（下一请求回到 ${PRIMARY_BADGE} ${primary}）`,

	// --- /provider-degrade degrade | reset | reload ---
	reloading: "重新加载 pi-provider-degrade 扩展与配置…",
	/** 宿主 1.10 起 `ctx.reload()` 在流式/压缩中会抛错：命令层先判空闲，非空闲直接提示。 */
	reloadBusy: "⚠ 正在回答或压缩中，请空闲后再 /provider-degrade reload",
	reloadFailed: (reason: string) => `⚠ 重新加载失败: ${reason}`,
	/** 转录条目折叠时的展开提示（与宿主注入的 `keyHint()` 拼用）。 */
	entryExpandHint: "展开错误详情",
	noVirtualModel: "⚠ 配置中没有可用的虚拟模型",
	noSpareChain: (model: string) => `⚠ ${model} 未配置后备链路，无法切换`,
	/** `/provider-degrade degrade`：状态未变化（盘上已有更深档位）时的回显；状态已变化时回显为空（反馈由降级通知承担）。 */
	deeperLevelKept: (p: { badge: string; to: string; untilText: string }) =>
		`⚠ 已有更深降级，保持 ${p.badge} ${p.to} · ${p.untilText} 恢复`,
	cleared: (provider: string) => `✓ 已清除 ${provider} 的降级状态，下一请求回到 ${PRIMARY_BADGE} ${provider}`,
	clearFailed: (provider: string, error: string) => `⚠ 清除 ${provider} 的降级状态失败: ${error}`,
	unknownError: "未知错误",
	unknownSubcommand: (unknown: string) => `未知子命令: ${unknown}（可用: ${COMMAND_USAGE}）`,
} as const;

/** `/provider-degrade` 子命令补全项（value / label / description 均为用户可见文案）。 */
export const COMMAND_COMPLETIONS = [
	{ value: "status", label: "status", description: "显示当前选中模型、链路与降级状态" },
	{ value: "degrade 30m", label: "degrade [时长]", description: "手动降级到 ①（第一后备）（30m / 2h / 1d）" },
	{ value: "reset", label: "reset", description: "清除当前 provider 的降级状态，下一请求回到 ⓪" },
	{ value: "reload", label: "reload", description: "重新加载扩展与配置" },
] as const;
