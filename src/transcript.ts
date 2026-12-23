/**
 * 转录条目契约与会话数据遍历（纯函数模块，无 pi 依赖）。
 *
 * - `RouteEntryData`：写入会话转录（`pi.appendEntry`）的数据结构，**不进模型上下文**；`degradeEntry` 由降级事件构造条目
 * - `findFailingAssistant` / `locateEntryIdFor`：`agent_before_settle` 兜底路径的两步纯查询
 *   （宿主事件里的消息与 entry 用结构化泛型描述，因此本模块不依赖 pi 类型）
 */

import { ENTRY_KIND, MAX_ERROR_STORE_CHARS, type DegradeTrigger, type UnavailableReason } from "./constants.ts";

/**
 * 转录内可见条目的数据结构（判别联合）：按**事件种类**各自只带需要的字段，全部必填、不做缺字段兼容。
 * `kind` 即事件本身；`provider` 恒为状态键（链路主用 provider）。
 */
export type RouteEntryData =
	| {
			kind: typeof ENTRY_KIND.DEGRADE;
			/** 状态键 = 链路主用 provider */
			provider: string;
			/** 受限的 provider（触发本次降级的失败模型所属 provider；档位 ≥ 1 时不是状态键） */
			from: string;
			level: number;
			/** 降级到的物理模型 `provider/id` */
			to: string;
			until: number;
			/** 降级原因（命中的 pattern 原文） */
			reason: string;
			/** 触发路径（仅落盘留痕，不渲染） */
			trigger: DegradeTrigger;
			/** 错误原文（展开时展示） */
			errorMessage: string;
	  }
	| {
			kind: typeof ENTRY_KIND.MANUAL;
			/** 状态键 = 受限方 provider（手动降级只有 0 → 1） */
			provider: string;
			level: number;
			to: string;
			until: number;
	  }
	| {
			kind: typeof ENTRY_KIND.UNAVAILABLE;
			/** 状态键 = 链路主用 provider */
			provider: string;
			/** 不可用的物理模型 `provider/id`（句首点名，用户要看的就是它拼错与否） */
			ref: string;
			/** 不可用原因代码（展开时与 `ref` 一起渲染成清单） */
			reason: UnavailableReason;
			level: number;
			/** 推进到的物理模型 `provider/id` */
			to: string;
			until: number;
	  }
	| { kind: typeof ENTRY_KIND.RECOVER; provider: string }
	| { kind: typeof ENTRY_KIND.ERROR; provider: string; message: string };

/** 三种降级事件的条目：notify 与转录条目共用同一份数据渲染（`degradeNotice`），因此必然是同一句话。 */
export type DegradedEntry = Extract<RouteEntryData, { kind: "degrade" | "manual" | "unavailable" }>;

/**
 * 一次降级事件（router 产出）：`level` / `until` 是**请求值**，实际生效值以 `upsert` 的单调合并结果为准。
 * 手动降级只有 0 → 1、受限方即状态键，因此没有 `from` / `reason`；不可用的 `reason` 是代码，由渲染层映射成文案。
 */
export type DegradeEvent =
	| { kind: "degrade"; from: string; trigger: DegradeTrigger; reason: string; errorMessage: string; level: number; until: number }
	| { kind: "manual"; level: number; until: number }
	| { kind: "unavailable"; ref: string; reason: UnavailableReason; level: number; until: number };

/** `upsert` 之后实际生效的档位视图（单调合并可能保留盘上更深的档位，因此不等于事件里的请求值）。 */
export interface DegradeOutcome {
	level: number;
	/** 降级到的物理模型 `provider/id` */
	to: string;
	until: number;
}

/** 由事件与实际生效档位构造转录条目；错误原文截断到 `MAX_ERROR_STORE_CHARS`（防止会话文件被超长错误撑大）。 */
export function degradeEntry(provider: string, event: DegradeEvent, outcome: DegradeOutcome): DegradedEntry {
	const { level, to, until } = outcome;
	switch (event.kind) {
		case "degrade":
			return {
				kind: ENTRY_KIND.DEGRADE,
				provider,
				from: event.from,
				level,
				to,
				until,
				reason: event.reason,
				trigger: event.trigger,
				errorMessage: event.errorMessage.slice(0, MAX_ERROR_STORE_CHARS),
			};
		case "manual":
			return { kind: ENTRY_KIND.MANUAL, provider, level, to, until };
		case "unavailable":
			return { kind: ENTRY_KIND.UNAVAILABLE, provider, ref: event.ref, reason: event.reason, level, to, until };
	}
}

/** 已确认「以错误结束」的 assistant 字段（调用方按结构化类型使用，不依赖 pi 的消息联合类型）。 */
export type FailingAssistant<T> = T & { stopReason: string; errorMessage: string };

/**
 * 会话消息里**最后一条** assistant 是否为「以错误结束」的失败响应。
 *
 * 只认最后一条 assistant（与宿主 `agent_before_settle` 的 settle 语义一致）：
 * 若最后一条 assistant 不是 error（例如已被剔除或正常结束），返回 undefined。
 */
export function findFailingAssistant<T extends { role?: unknown; stopReason?: unknown; errorMessage?: unknown }>(
	messages: readonly T[],
): FailingAssistant<T> | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		if (message.stopReason !== "error" || typeof message.errorMessage !== "string" || !message.errorMessage) return undefined;
		// 上面几个判断已保证 errorMessage 是非空字符串
		return message as FailingAssistant<T>;
	}
	return undefined;
}

/** 该消息所在的 session entry id（用于 `context_edit` 剔除消息）；定位不到返回 undefined。 */
export function locateEntryIdFor<TMessage>(
	entries: readonly { sourceEntry?: { id?: string } | undefined; messages?: readonly TMessage[] | undefined }[],
	assistant: TMessage,
): string | undefined {
	for (const entry of entries) {
		if (!(entry.messages ?? []).includes(assistant)) continue;
		const id = entry.sourceEntry?.id;
		return id || undefined;
	}
	return undefined;
}
