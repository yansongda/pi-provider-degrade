/**
 * 配置加载与校验（纯函数 + 只读 IO，无 pi 依赖）。
 *
 * 配置文件默认 `<agentDir>/provider-degrade.json`，状态文件默认
 * `<agentDir>/provider-degrade-state.json`，其中
 * `agentDir = $PI_CODING_AGENT_DIR || ~/.pi/agent`。
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	AGENT_DIR_ENV,
	AGENT_DIR_SEGMENTS,
	CONFIG_FILE_NAME,
	DEFAULT_DEGRADE_MS,
	MAX_DEGRADE_MS,
	MIN_DEGRADE_MS,
	MODEL_INPUT_KINDS,
	type ModelInputKind,
	STATE_FILE_NAME,
} from "./constants.ts";
import {
	clampDegradeMs,
	compileDegradePatterns,
	compilePatternMatcher,
	compileResetPattern,
	type Pattern,
	type PatternMatcher,
} from "./degrade.ts";
import { type ModelRef, parseRef } from "./model-ref.ts";

export interface ProviderDegradeModelConfig {
	id: string;
	name?: string;
	thinkingLevels?: string[];
	input?: ModelInputKind[];
	contextWindow?: number;
	maxTokens?: number;
	/** 链路：`chain[0]` 为主用，其后按顺序作为后备；至少一项且 `chain[0]` 必须合法 */
	chain: string[];
}

/** 归一化后的模型配置：不含原始 `chain` 字符串（已解析为 `LoadedModel.chain`）。 */
export type LoadedModelConfig = Omit<ProviderDegradeModelConfig, "chain">;

export interface LoadedModel {
	config: LoadedModelConfig;
	/** 状态文件的键：恒为 `chain[0]` 的 provider（同一 provider 下的虚拟模型共享档位） */
	stateKey: string;
	/** 解析后的链路：`[chain[0], ...合法 chain[1..]]`（至少一项） */
	chain: [ModelRef, ...ModelRef[]];
}

export interface LoadedConfig {
	virtualProvider: string;
	/** 实际加载的配置文件路径（`/provider-degrade status` 直接展示，不在渲染时重新推导） */
	configPath: string;
	stateFile: string;
	defaultDegradeMs: number;
	maxDegradeMs: number;
	transcriptNotice: boolean;
	patterns: Pattern[];
	/** 与 `patterns` 对应的合并匹配器：错误文本只扫描一次即可命中首个 pattern。 */
	patternMatcher: PatternMatcher | undefined;
	resetRe: RegExp;
	models: LoadedModel[];
}

export type LoadResult = { ok: true; loaded: LoadedConfig } | { ok: false; error: string };

/** 配置文件的原始结构（未经校验）。 */
interface RawProviderDegradeConfig {
	virtualProvider?: unknown;
	stateFile?: unknown;
	degradePatterns?: unknown;
	resetPattern?: unknown;
	defaultDegradeMs?: unknown;
	maxDegradeMs?: unknown;
	transcriptNotice?: unknown;
	models?: unknown;
}

export function agentDir(): string {
	return process.env[AGENT_DIR_ENV]?.trim() || join(homedir(), ...AGENT_DIR_SEGMENTS);
}

/** 展开 `~` 并把相对路径按 `baseDir` 解析（避免按进程 cwd 解析，父子进程各写一份状态）。 */
export function expandPath(p: string, baseDir: string = agentDir(), home: string = homedir()): string {
	if (p === "~") return home;
	if (p.startsWith("~/")) return join(home, p.slice(2));
	return isAbsolute(p) ? p : join(baseDir, p);
}

export function defaultConfigPath(dir: string = agentDir()): string {
	return join(dir, CONFIG_FILE_NAME);
}

export function defaultStateFile(dir: string = agentDir()): string {
	return join(dir, STATE_FILE_NAME);
}

/** 按 id 找虚拟模型：装配层与 router 共用的唯一查找实现（`models[]` 通常只有个位数条目，线性查找即可）。 */
export function modelOf(cfg: LoadedConfig, id: string): LoadedModel | undefined {
	return cfg.models.find((model) => model.config.id === id);
}

function optionalText(value: unknown): string | undefined {
	const text = typeof value === "string" ? value.trim() : "";
	return text || undefined;
}

function optionalPositiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveNumber(value: unknown, defaultValue: number): number {
	return optionalPositiveNumber(value) ?? defaultValue;
}

/** 归一化 `thinkingLevels`：只保留非空字符串；过滤后为空视为未声明（由装配层回落全部档位）。 */
function normalizeThinkingLevels(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const levels = value.map(optionalText).filter((level): level is string => !!level);
	return levels.length > 0 ? levels : undefined;
}

/**
 * 归一化 `input`：只保留宿主支持的输入类型（`MODEL_INPUT_KINDS`）并去重。
 * 过滤后为空视为未声明 —— 由装配层不传该字段，保持宿主默认（text + image）。
 */
function normalizeInput(value: unknown): ModelInputKind[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const kinds = value.filter(
		(v): v is ModelInputKind => typeof v === "string" && (MODEL_INPUT_KINDS as readonly string[]).includes(v),
	);
	const deduped = [...new Set(kinds)];
	return deduped.length > 0 ? deduped : undefined;
}

export function loadConfig(path: string = defaultConfigPath(), dir: string = agentDir()): LoadResult {
	if (!existsSync(path)) return { ok: false, error: `配置文件不存在 ${path}` };

	let raw: RawProviderDegradeConfig | null;
	try {
		raw = JSON.parse(readFileSync(path, "utf8")) as RawProviderDegradeConfig;
	} catch (err) {
		return { ok: false, error: `配置文件解析失败 ${err instanceof Error ? err.message : String(err)}` };
	}

	return buildLoadedConfig(raw, { path, agentDir: dir, home: homedir() });
}

/**
 * 把已解析的 JSON 文本归一化为 `LoadedConfig`（纯函数，不碰 IO）。
 *
 * `env` 注入配置路径解析所需的 agentDir / home，便于测试覆盖 `~` 与相对路径而不依赖真实环境。
 */
export function buildLoadedConfig(
	raw: RawProviderDegradeConfig | null,
	env: { path: string; agentDir: string; home: string },
): LoadResult {
	const virtualProvider = typeof raw?.virtualProvider === "string" ? raw.virtualProvider.trim() : "";
	if (!virtualProvider) return { ok: false, error: "缺少 virtualProvider" };
	if (!Array.isArray(raw?.models) || raw.models.length === 0) return { ok: false, error: "models[] 为空" };

	const models: LoadedModel[] = [];
	const seenIds = new Set<string>();
	for (const entry of raw.models as ProviderDegradeModelConfig[]) {
		const id = typeof entry?.id === "string" ? entry.id.trim() : "";
		const rawChain = Array.isArray(entry?.chain) ? entry.chain : [];
		const primaryRef = parseRef(String(rawChain[0] ?? ""));
		if (!id || !primaryRef) return { ok: false, error: `models[] 条目缺少 id 或合法 chain[0] ${JSON.stringify(entry)}` };
		if (seenIds.has(id)) return { ok: false, error: `models[] 存在重复 id ${id}` };
		seenIds.add(id);
		const chain: [ModelRef, ...ModelRef[]] = [primaryRef];
		// 链长建议 ≤ 5（业界网关默认上限）：链过长会让一次故障在多个 provider 上依次付出失败代价
		for (const item of rawChain.slice(1)) {
			const ref = parseRef(String(item));
			if (ref) chain.push(ref);
		}
		models.push({
			config: {
				id,
				name: optionalText(entry?.name),
				thinkingLevels: normalizeThinkingLevels(entry?.thinkingLevels),
				input: normalizeInput(entry?.input),
				contextWindow: optionalPositiveNumber(entry?.contextWindow),
				maxTokens: optionalPositiveNumber(entry?.maxTokens),
			},
			stateKey: primaryRef.provider,
			chain,
		});
	}

	// 宿主契约：虚拟模型不能路由到虚拟模型（`ModelRoute` 必须指向物理模型）。
	// chain[0] 指向本扩展注册的虚拟模型 → 整条配置报错；chain[1..] 同其它非法项一样静默丢弃。
	const virtualIds = new Set(models.map((m) => m.config.id));
	const isVirtualRef = (ref: ModelRef) => ref.provider === virtualProvider && virtualIds.has(ref.id);
	for (const model of models) {
		const primary = model.chain[0];
		if (isVirtualRef(primary)) {
			return { ok: false, error: `models[] 条目的 chain[0] 不能指向本扩展注册的虚拟模型 ${primary.provider}/${primary.id}` };
		}
		model.chain = [primary, ...model.chain.slice(1).filter((ref) => !isVirtualRef(ref))];
	}

	// degradePatterns 缺省 / 为空 / 全是空白 → 使用内置默认列表；非空列表完全覆盖默认值
	const patterns = compileDegradePatterns(Array.isArray(raw.degradePatterns) ? (raw.degradePatterns as string[]) : undefined);
	const patternMatcher = compilePatternMatcher(patterns);

	const configuredStateFile =
		typeof raw.stateFile === "string" && raw.stateFile.trim() ? raw.stateFile.trim() : undefined;

	// maxDegradeMs 是硬上限，同时不得低于 1min 下限：低于下限的配置按 1min 处理
	const maxDegradeMs = Math.max(positiveNumber(raw.maxDegradeMs, MAX_DEGRADE_MS), MIN_DEGRADE_MS);
	const defaultDegradeMs = clampDegradeMs(positiveNumber(raw.defaultDegradeMs, DEFAULT_DEGRADE_MS), maxDegradeMs);

	return {
		ok: true,
		loaded: {
			virtualProvider,
			configPath: env.path,
			stateFile: configuredStateFile
				? expandPath(configuredStateFile, env.agentDir, env.home)
				: defaultStateFile(env.agentDir),
			defaultDegradeMs,
			maxDegradeMs,
			transcriptNotice: raw.transcriptNotice !== false,
			patterns,
			patternMatcher,
			resetRe: compileResetPattern(typeof raw.resetPattern === "string" ? raw.resetPattern : undefined),
			models,
		},
	};
}
