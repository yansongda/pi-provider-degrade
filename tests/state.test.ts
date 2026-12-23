import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PRUNE_AFTER_MS } from "../src/constants.ts";
import { activeEntryOf, clearEntry, type DegradeEntry, readState, upsertEntry } from "../src/state.ts";

function tempStatePath(): string {
	return join(mkdtempSync(join(tmpdir(), "pf-state-")), "provider-degrade-state.json");
}

const NOW = 1_800_000_000_000;

function entry(overrides: Partial<DegradeEntry> = {}): DegradeEntry {
	return { level: 1, until: NOW + 3_600_000, reason: "test", at: NOW, ...overrides };
}

test("写入后可读回", () => {
	const path = tempStatePath();
	const result = upsertEntry(path, "volcengine", entry(), NOW);
	assert.equal(result.changed, true);
	assert.equal(result.writeError, undefined);
	assert.deepEqual(readState(path).degraded.volcengine, entry());
	assert.deepEqual(readState(path).degraded.volcengine, activeEntryOf(readState(path), "volcengine", NOW));
});

test("文件不存在或损坏 → 空状态，不抛异常", () => {
	const missing = tempStatePath();
	assert.deepEqual(readState(missing), { version: 1, degraded: {} });
	assert.equal(activeEntryOf(readState(missing), "volcengine", NOW), undefined);

	const broken = tempStatePath();
	writeFileSync(broken, "{ not json", "utf8");
	assert.doesNotThrow(() => readState(broken));
	assert.deepEqual(readState(broken), { version: 1, degraded: {} });
});

test("activeEntryOf：过期条目视为未降级", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry({ until: NOW - 1 }), NOW - 3_600_000);
	assert.equal(activeEntryOf(readState(path), "volcengine", NOW), undefined);
	assert.equal(readState(path).degraded.volcengine?.reason, "test");
});

test("合并：盘上更深的活跃档位不被回退（changed=false）", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry({ level: 2, until: NOW + 3_600_000 }), NOW);
	const result = upsertEntry(path, "volcengine", entry({ level: 1, until: NOW + 600_000, reason: "later" }), NOW);
	assert.equal(result.entry.level, 2);
	assert.equal(result.changed, false);
	assert.equal(readState(path).degraded.volcengine?.level, 2);
});

test("合并：与盘上完全一致且无可剪枝 → 跳过写盘（不改文件、不遗留 tmp）", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry(), NOW);
	const old = new Date(NOW - 3_600_000);
	utimesSync(path, old, old);
	const before = statSync(path).mtimeMs;

	const result = upsertEntry(path, "volcengine", entry(), NOW);
	assert.equal(result.changed, false);
	assert.deepEqual(result.entry, entry());
	assert.equal(statSync(path).mtimeMs, before, "内容未变不应重写文件");
	assert.deepEqual(readdirSync(join(path, "..")), ["provider-degrade-state.json"], "不应遗留 tmp 文件");
});

test("合并：仅 `at` 变化也要写盘（其实时落盘）", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry(), NOW);
	const result = upsertEntry(path, "volcengine", entry({ at: NOW + 1000 }), NOW);
	assert.equal(result.changed, false);
	assert.equal(readState(path).degraded.volcengine?.at, NOW + 1000);
});

test("合并：同档位盘上恢复时间更晚时保留盘上窗口，不被并发写改短", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry({ level: 1, until: NOW + 3_600_000 }), NOW);
	const shorter = upsertEntry(path, "volcengine", entry({ level: 1, until: NOW + 600_000, reason: "shorter" }), NOW);
	assert.equal(shorter.entry.until, NOW + 3_600_000);
	assert.equal(shorter.changed, false);
	assert.equal(readState(path).degraded.volcengine?.until, NOW + 3_600_000);

	const longer = upsertEntry(path, "volcengine", entry({ level: 1, until: NOW + 7_200_000, reason: "longer" }), NOW);
	assert.equal(longer.entry.until, NOW + 7_200_000);
	assert.equal(longer.changed, true);
	assert.equal(readState(path).degraded.volcengine?.reason, "longer");
});

test("合并：盘上条目已过期时允许回退与覆盖", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry({ level: 2, until: NOW - 1 }), NOW - 3_600_000);
	const result = upsertEntry(path, "volcengine", entry({ level: 1, until: NOW + 600_000, reason: "fresh" }), NOW);
	assert.equal(result.entry.level, 1);
	assert.equal(result.entry.reason, "fresh");
	assert.equal(result.changed, true);
});

test("合并：推进到更深的档位（changed=true）", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry({ level: 1 }), NOW);
	const result = upsertEntry(path, "volcengine", entry({ level: 2 }), NOW);
	assert.equal(result.entry.level, 2);
	assert.equal(result.changed, true);
	assert.equal(readState(path).degraded.volcengine?.level, 2);
});

test("清理：超过 24h 的历史条目被删除，未过期条目保留", () => {
	const path = tempStatePath();
	upsertEntry(path, "old", entry({ until: NOW - PRUNE_AFTER_MS - 1 }), NOW);
	upsertEntry(path, "kept", entry({ until: NOW - PRUNE_AFTER_MS + 60_000 }), NOW);
	upsertEntry(path, "active", entry({ until: NOW + 3_600_000 }), NOW);
	const degraded = readState(path).degraded;
	assert.equal(degraded.old, undefined);
	assert.ok(degraded.kept);
	assert.ok(degraded.active);
});

test("写入失败：返回 writeError、不抛异常、不遗留 tmp 文件", () => {
	const dir = mkdtempSync(join(tmpdir(), "pf-state-"));
	const result = upsertEntry(dir, "volcengine", entry(), NOW); // path 是已存在目录 → rename 失败
	assert.ok(result.writeError, "应返回 writeError");
	assert.equal(result.entry.level, 1);
	assert.deepEqual(readdirSync(dir), [], "不应遗留 tmp 文件");
});

test("clearEntry：清除后 state 不含该 key，重复清除仍成功", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry(), NOW);
	upsertEntry(path, "workbuddy", entry(), NOW);
	assert.equal(clearEntry(path, "volcengine").ok, true);
	assert.deepEqual(Object.keys(readState(path).degraded), ["workbuddy"]);
	assert.equal(clearEntry(path, "volcengine").ok, true);
});

test("clearEntry：key 不存在时也不写文件（避免无意义创建）", () => {
	const path = tempStatePath();
	assert.equal(clearEntry(path, "never", NOW).ok, true);
	assert.equal(existsSync(path), false);
});

test("clearEntry：key 不存在时仍清理过期历史条目（与 upsertEntry 一致）", () => {
	const path = tempStatePath();
	upsertEntry(path, "stale", entry({ until: NOW - PRUNE_AFTER_MS - 1000 }), NOW - PRUNE_AFTER_MS - 2000);
	assert.deepEqual(Object.keys(readState(path).degraded), ["stale"]);

	assert.equal(clearEntry(path, "never", NOW).ok, true);
	assert.deepEqual(Object.keys(readState(path).degraded), []);
});

test("clearEntry：写入时顺带清理过期历史条目（与 upsertEntry 一致）", () => {
	const path = tempStatePath();
	upsertEntry(path, "active", entry(), NOW);
	// 用较早的 now 落盘一条已过期的历史条目，避免被同一次写入清掉
	upsertEntry(path, "stale", entry({ until: NOW - PRUNE_AFTER_MS - 1000 }), NOW - PRUNE_AFTER_MS - 2000);
	assert.deepEqual(Object.keys(readState(path).degraded).sort(), ["active", "stale"]);

	assert.equal(clearEntry(path, "stale", NOW).ok, true);
	assert.deepEqual(Object.keys(readState(path).degraded), ["active"]);
});

test("readState：结构非法的条目被忽略，合法条目保留", () => {
	const path = tempStatePath();
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			degraded: {
				bad1: { level: "1", until: NOW + 1, reason: "x", at: 0 },
				bad2: null,
				bad3: { level: 1, until: NOW + 1, at: 0 },
				bad4: { level: 1, until: NOW + 1, reason: "", at: 0 },
				bad5: { level: 1, until: NOW + 1, reason: "x" },
				good: entry(),
			},
		}),
		"utf8",
	);
	assert.deepEqual(Object.keys(readState(path).degraded), ["good"]);
});

test("readState：degraded 为数组 → 视为空状态", () => {
	const path = tempStatePath();
	writeFileSync(path, JSON.stringify({ version: 1, degraded: [entry()] }), "utf8");
	assert.deepEqual(readState(path), { version: 1, degraded: {} });
});

test("readState：version 缺失或不是当前版本 → 空状态（不按错误语义读写）", () => {
	const path = tempStatePath();
	for (const content of [
		JSON.stringify({ degraded: { volcengine: entry() } }),
		JSON.stringify({ version: 2, degraded: { volcengine: entry() } }),
	]) {
		writeFileSync(path, content, "utf8");
		assert.deepEqual(readState(path), { version: 1, degraded: {} });
	}
});

test("readState：缺少 reason / at 或 reason 为空的条目视为非法被忽略（不猜默认值）", () => {
	const path = tempStatePath();
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			degraded: {
				noReason: { level: 1, until: NOW + 1, at: 0 },
				emptyReason: { level: 1, until: NOW + 1, reason: "", at: 0 },
				noAt: { level: 1, until: NOW + 1, reason: "AccountQuotaExceeded" },
			},
		}),
		"utf8",
	);
	assert.deepEqual(readState(path), { version: 1, degraded: {} });
});

test("readState：同 mtime/size 的外部改写也能读到（无陈旧缓存）", () => {
	const path = tempStatePath();
	const before = JSON.stringify({ version: 1, degraded: { volcengine: { level: 1, until: NOW + 1, reason: "aa", at: 0 } } });
	const after = JSON.stringify({ version: 1, degraded: { volcengine: { level: 2, until: NOW + 1, reason: "bb", at: 0 } } });
	assert.equal(before.length, after.length, "两段内容需等长才能复现 mtime+size 缓存问题");

	writeFileSync(path, before, "utf8");
	assert.equal(readState(path).degraded.volcengine?.level, 1);
	const stat = statSync(path);
	writeFileSync(path, after, "utf8");
	utimesSync(path, stat.atime, stat.mtime); // 强制 mtime 与首次读取时一致
	assert.equal(readState(path).degraded.volcengine?.level, 2);
});

test("状态文件为人类可读 JSON（缩进 2 + 末尾换行）", () => {
	const path = tempStatePath();
	upsertEntry(path, "volcengine", entry(), NOW);
	const raw = readFileSync(path, "utf8");
	assert.ok(raw.endsWith("}\n"));
	assert.ok(raw.includes('\n  "version": 1'));
});

test("clearEntry：写入失败时返回 ok:false 与错误信息，不抛异常", () => {
	const parent = mkdtempSync(join(tmpdir(), "pf-state-"));
	const path = join(parent, "state.json");
	writeFileSync(path, JSON.stringify({ version: 1, degraded: { volcengine: entry() } }), "utf8");
	chmodSync(parent, 0o555);
	try {
		const result = clearEntry(path, "volcengine", NOW);
		assert.equal(result.ok, false);
		assert.ok(result.error, "写入失败应带回错误原因");
		assert.deepEqual(readdirSync(parent), ["state.json"], "失败后原文件保留、不遗留 tmp 文件");
	} finally {
		chmodSync(parent, 0o755);
	}
});
