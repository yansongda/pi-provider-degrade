/**
 * `/provider-degrade` 命令参数解析（纯函数模块，无 IO、无 pi 依赖）。
 *
 * - action 归一化：`degrade` → degrade，`reset` / `primary` / `clear` → reset
 * - 空参数或未识别的首个子命令 → status（未识别时带原文，供命令层追加提示）
 * - 时长文本交给 `parseDurationMs` 解析，非法时长返回 undefined（由命令层回落默认值）
 */

import { parseDurationMs } from "./degrade.ts";

export type CommandAction = "status" | "degrade" | "reset" | "reload";

export interface ParsedCommand {
	action: CommandAction;
	/** `degrade` 的时长（ms）；未提供或非法时为 undefined */
	durationMs?: number;
	/** 未识别的首个子命令原文（供提示） */
	unknown?: string;
}

/**
 * `/provider-degrade` 子命令补全：按空白分词做**逐词前缀**匹配（纯函数）。
 *
 * - 空输入返回全量（宿主首次唤出补全）
 * - 逐位比较前缀：既支持子命令（`res` → `reset`），也支持带参数项（`degrade 3` → `degrade 30m`）
 * - 泛型化 `{ value: string }`，避免与 `constants.ts` 的补全项类型耦合
 */
export function completeCommandArgs<T extends { value: string }>(prefix: string, items: readonly T[]): T[] {
	const text = prefix.trim().toLowerCase();
	if (!text) return [...items];
	const tokens = text.split(/\s+/);
	return items.filter((item) => {
		const valueTokens = item.value.toLowerCase().split(/\s+/);
		return tokens.every((token, index) => (valueTokens[index] ?? "").startsWith(token));
	});
}

export function parseCommandArgs(args?: string): ParsedCommand {
	const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
	const head = (parts[0] ?? "status").toLowerCase();

	switch (head) {
		case "status":
			return parts.length > 1 ? { action: "status", unknown: parts[1] } : { action: "status" };
		case "degrade":
			return { action: "degrade", durationMs: parseDurationMs(parts[1]) };
		case "reset":
		case "primary":
		case "clear":
			return { action: "reset" };
		case "reload":
			return { action: "reload" };
		default:
			return { action: "status", unknown: parts[0] };
	}
}
