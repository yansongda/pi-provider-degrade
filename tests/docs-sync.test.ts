import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const README_FIELDS = [
	"virtualProvider",
	"models[].id",
	"models[].name",
	"models[].thinkingLevels",
	"models[].input",
	"models[].contextWindow",
	"models[].maxTokens",
	"models[].chain[]",
	"degradePatterns[]",
	"resetPattern",
	"defaultDegradeMs",
	"maxDegradeMs",
	"transcriptNotice",
	"stateFile",
];

function read(relative: string): string {
	return readFileSync(join(ROOT, relative), "utf8");
}

function fieldSection(markdown: string, field: string): string {
	const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`^\\| \`${escaped}\` \\|.*$`, "m").exec(markdown);
	assert.ok(match, `字段表缺少 ${field}`);
	return match[0];
}

/** 文档里的字段顺序：按行扫描字段表（contextWindow / maxTokens 已拆成独立行）。 */
function fieldsInOrder(markdown: string): string[] {
	const rows = markdown.split("\n").filter((line) => /^\| `[^`]+` \|/.test(line));
	const fields: string[] = [];
	for (const row of rows) {
		const cell = /^\| `([^`]+)` \|/.exec(row)?.[1] ?? "";
		const field = cell.trim().replace(/^`|`$/g, "");
		if (README_FIELDS.includes(field)) fields.push(field);
	}
	return fields;
}

test("README 与 examples 字段表：字段集合与顺序一致", () => {
	const zh = read("README.zh-CN.md");
	const en = read("README.md");
	const examples = read("examples/README.md");

	for (const doc of [zh, en, examples]) {
		assert.deepEqual(fieldsInOrder(doc), README_FIELDS, "字段表字段集合/顺序与权威清单一致");
	}
});

test("README 双语与 examples：字段默认值与关键语义同步", () => {
	const zh = read("README.zh-CN.md");
	const en = read("README.md");
	const examples = read("examples/README.md");

	// 默认值：1h / 30d / 1min 下限 / 24 项默认 pattern
	for (const doc of [zh, en, examples]) {
		assert.ok(doc.includes("3600000"), `${doc.slice(0, 40)} 缺 defaultDegradeMs 默认值 3600000`);
		assert.ok(doc.includes("2592000000"), `${doc.slice(0, 40)} 缺 maxDegradeMs 默认值 2592000000`);
		assert.ok(doc.includes("1min"), `${doc.slice(0, 40)} 缺 1min 下限说明`);
		assert.ok(doc.includes("24"), `${doc.slice(0, 40)} 缺 24 项默认 pattern 说明`);
	}

	// chain[].chain 不得指向虚拟模型：三份文档都要提到
	for (const doc of [zh, en, examples]) {
		assert.ok(doc.includes("虚拟模型") || doc.includes("virtual model"), "chain 虚拟模型限制说明缺失");
	}

	// transcriptNotice 默认 true
	assert.ok(fieldSection(zh, "transcriptNotice").includes("`true`"));
	assert.ok(fieldSection(en, "transcriptNotice").includes("`true`"));
	assert.ok(fieldSection(examples, "transcriptNotice").includes("`true`"));

	// stateFile 默认值一致
	for (const doc of [zh, en]) {
		assert.ok(fieldSection(doc, "stateFile").includes("provider-degrade-state.json"));
	}
	assert.ok(fieldSection(examples, "stateFile").includes("provider-degrade-state.json"));
});
