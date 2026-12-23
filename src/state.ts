/**
 * 降级状态文件（纯 IO 模块，无 pi 依赖）。
 *
 * - 读取即解析；文件缺失/损坏/**`version` 不符**一律视为空状态，不抛异常（文件仅数百字节，不做缓存，避免读到陈旧快照）
 * - 写入为 `tmp + rename` 原子替换
 * - 合并语义：同一 key 若盘上条目仍活跃且「档位更深」或「档位相同但恢复时间更晚」，保留盘上条目
 *   （单调前进）—— 避免父进程与子 agent 并发写时把已推进的档位回退，或把同一档位的窗口改短
 * - 每次写入清理 `until + PRUNE_AFTER_MS < now` 的历史条目
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PRUNE_AFTER_MS, STATE_TMP_SUFFIX, STATE_VERSION } from "./constants.ts";

export interface DegradeEntry {
	/** 生效档位：0 = 主用，1..n = `chain[1..]` 下标 */
	level: number;
	/** 降级截止时间戳（ms） */
	until: number;
	/** 降级原因（命中的 pattern 原文，或内部原因 `manual` / `unavailable` / `recovered`） */
	reason: string;
	/** 写入时间戳（ms） */
	at: number;
}

export interface StateFile {
	version: 1;
	degraded: Record<string, DegradeEntry>;
}

function stateWith(degraded: Record<string, DegradeEntry>): StateFile {
	return { version: STATE_VERSION, degraded };
}

function emptyState(): StateFile {
	return stateWith({});
}

function normalizeEntry(value: unknown): DegradeEntry | undefined {
	if (!value || typeof value !== "object") return undefined;
	const v = value as { level?: unknown; until?: unknown; reason?: unknown; at?: unknown };
	if (typeof v.level !== "number" || !Number.isFinite(v.level)) return undefined;
	if (typeof v.until !== "number" || !Number.isFinite(v.until)) return undefined;
	if (typeof v.reason !== "string" || !v.reason) return undefined;
	if (typeof v.at !== "number" || !Number.isFinite(v.at)) return undefined;
	return { level: Math.trunc(v.level), until: v.until, reason: v.reason, at: v.at };
}

export function readState(path: string): StateFile {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StateFile> | null;
		// 只认当前结构：缺失 version 或未来版本都当作空状态，避免按错误的语义读写
		if (!parsed || typeof parsed !== "object" || parsed.version !== STATE_VERSION) return emptyState();
		// 数组形态（外部改写）同样按空状态处理：对象语义才是 `<provider> → entry` 映射
		const raw =
			parsed.degraded && typeof parsed.degraded === "object" && !Array.isArray(parsed.degraded)
				? (parsed.degraded as Record<string, unknown>)
				: {};
		const degraded: Record<string, DegradeEntry> = {};
		for (const [key, value] of Object.entries(raw)) {
			const entry = normalizeEntry(value);
			if (entry) degraded[key] = entry;
		}
		return stateWith(degraded);
	} catch {
		return emptyState();
	}
}

/**
 * 快照里仍处于降级窗口内的条目（纯函数，不读盘）。
 *
 * 调用方已经持有 `state` 时用它，避免为每个读取点重复读状态文件。
 */
export function activeEntryOf(state: StateFile, provider: string, now: number): DegradeEntry | undefined {
	const entry = state.degraded[provider];
	if (!entry || entry.until <= now) return undefined;
	return entry;
}

function sameState(a: DegradeEntry | undefined, b: DegradeEntry): boolean {
	return !!a && a.level === b.level && a.until === b.until && a.reason === b.reason;
}

/** 逐字段全等（含 `at`）：用于判断写盘是否真的会改变文件内容（比 `sameState` 多比较写入时间）。 */
function sameStoredEntry(a: DegradeEntry | undefined, b: DegradeEntry): boolean {
	return !!a && sameState(a, b) && a.at === b.at;
}

function prune(state: StateFile, now: number): StateFile {
	const degraded: Record<string, DegradeEntry> = {};
	for (const [provider, entry] of Object.entries(state.degraded)) {
		if (entry.until + PRUNE_AFTER_MS >= now) degraded[provider] = entry;
	}
	return stateWith(degraded);
}

function writeState(path: string, data: StateFile): { ok: true } | { ok: false; error: string } {
	const tmp = `${path}.${process.pid}${STATE_TMP_SUFFIX}`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		renameSync(tmp, path);
		return { ok: true };
	} catch (err) {
		try {
			if (existsSync(tmp)) unlinkSync(tmp);
		} catch {
			/* 清理失败不影响返回值 */
		}
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * 写入一条降级状态。
 *
 * 读-改-写之间没有文件锁：与其它进程**同时**写入不同 key 时，极小概率丢一条记录
 * （该 provider 下次请求会重新降级，可自愈）。这里在写盘前紧邻读取盘上快照，尽量合并
 * 其它进程刚写入的 key；同 key 仍按「更深的活跃档位优先」单调合并。
 *
 * 返回值里的 `entry` 是**实际生效**的条目（可能因「单调前进」而保留盘上更深的档位）；
 * `changed` 表示相对盘上是否有变化（供 UI 去重提示）；写入失败时 `writeError` 有值且不抛异常。
 *
 * 参数 `provider` 是状态键：当前恒为链路主用的 provider（同一 provider 下的虚拟模型共享档位）。
 */
export function upsertEntry(
	path: string,
	provider: string,
	entry: DegradeEntry,
	now: number = Date.now(),
): { entry: DegradeEntry; changed: boolean; writeError?: string } {
	const current = readState(path); // 写盘前紧邻读取，缩小并发丢更新的窗口
	const previous = current.degraded[provider];
	// 盘上条目仍活跃时：更深档位优先；同档位取更晚的恢复时间（窗口不被并发写改短）
	const keepPrevious =
		!!previous &&
		previous.until > now &&
		(previous.level > entry.level || (previous.level === entry.level && previous.until > entry.until));
	const merged = keepPrevious ? previous : entry;
	const changed = !sameState(previous, merged);
	const pruned = prune({ ...current, degraded: { ...current.degraded, [provider]: merged } }, now);
	// 合并结果与盘上完全一致（含 `at`）且没有可剪枝条目 → 跳过写盘，与 `clearEntry` 保持一致，
	// 避免「盘上已有更深档位时再手动降级」这类幂等操作做无意义的重写
	if (sameStoredEntry(previous, merged) && Object.keys(pruned.degraded).length === Object.keys(current.degraded).length) {
		return { entry: merged, changed };
	}
	const written = writeState(path, pruned);
	if (!written.ok) return { entry: merged, changed, writeError: written.error };
	return { entry: merged, changed };
}

/**
 * 清除某个 provider 的降级状态（不存在也视为成功）。
 *
 * 与 `upsertEntry` 一致，清理时顺带剪枝：即使 key 不存在，也会写盘清掉过期历史条目；
 * 只有「key 不存在且没有任何可剪枝条目」时才跳过写盘（避免无意义的文件创建/改写）。
 */
export function clearEntry(path: string, provider: string, now: number = Date.now()): { ok: boolean; error?: string } {
	const state = readState(path);
	const hadProvider = provider in state.degraded;
	const degraded = { ...state.degraded };
	delete degraded[provider];
	const pruned = prune(stateWith(degraded), now);
	if (!hadProvider && Object.keys(pruned.degraded).length === Object.keys(state.degraded).length) return { ok: true };
	const written = writeState(path, pruned);
	if (!written.ok) return { ok: false, error: written.error };
	return { ok: true };
}
