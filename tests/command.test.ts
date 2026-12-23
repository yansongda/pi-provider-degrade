import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMAND_COMPLETIONS, COMMAND_USAGE } from "../src/constants.ts";
import { completeCommandArgs, parseCommandArgs } from "../src/command.ts";

test("parseCommandArgs：默认与显式 status", () => {
	assert.deepEqual(parseCommandArgs(), { action: "status" });
	assert.deepEqual(parseCommandArgs("  "), { action: "status" });
	assert.deepEqual(parseCommandArgs("status"), { action: "status" });
	assert.deepEqual(parseCommandArgs("STATUS"), { action: "status" });
	assert.deepEqual(parseCommandArgs("status extra"), { action: "status", unknown: "extra" });
});

test("parseCommandArgs：degrade 与其别名、时长解析", () => {
	assert.deepEqual(parseCommandArgs("degrade"), { action: "degrade", durationMs: undefined });
	assert.deepEqual(parseCommandArgs("fallback 30m"), { action: "status", unknown: "fallback" }, "fallback 不再是子命令");
	assert.deepEqual(parseCommandArgs("degrade 2h"), { action: "degrade", durationMs: 7_200_000 });
	assert.deepEqual(parseCommandArgs("degrade abc"), { action: "degrade", durationMs: undefined });
});

test("parseCommandArgs：reset 别名与 reload", () => {
	for (const alias of ["reset", "primary", "clear"]) {
		assert.deepEqual(parseCommandArgs(alias), { action: "reset" }, alias);
	}
	assert.deepEqual(parseCommandArgs("reload"), { action: "reload" });
});

test("parseCommandArgs：未知子命令回落到 status 并带原文", () => {
	assert.deepEqual(parseCommandArgs("30m"), { action: "status", unknown: "30m" });
	assert.equal(COMMAND_USAGE.includes("degrade"), true);
});

test("completeCommandArgs：空输入返回全量，大小写与空白归一（装配层只转发）", () => {
	assert.deepEqual(completeCommandArgs("", COMMAND_COMPLETIONS), [...COMMAND_COMPLETIONS]);
	const spaced = completeCommandArgs("   ", COMMAND_COMPLETIONS);
	assert.equal(spaced.length, COMMAND_COMPLETIONS.length);
	assert.deepEqual(completeCommandArgs("  RES  ", COMMAND_COMPLETIONS).map((i) => i.value), ["reset"]);
});

test("completeCommandArgs：分词逐位前缀匹配（子命令与带参数项）", () => {
	assert.deepEqual(completeCommandArgs("r", COMMAND_COMPLETIONS).map((i) => i.value), ["reset", "reload"]);
	assert.deepEqual(completeCommandArgs("degrade 3", COMMAND_COMPLETIONS).map((i) => i.value), ["degrade 30m"]);
	assert.deepEqual(completeCommandArgs("DEGRADE 30", COMMAND_COMPLETIONS).map((i) => i.value), ["degrade 30m"]);
	assert.deepEqual(completeCommandArgs("status", COMMAND_COMPLETIONS).map((i) => i.value), ["status"]);
});

test("completeCommandArgs：无匹配返回空数组", () => {
	assert.deepEqual(completeCommandArgs("nope", COMMAND_COMPLETIONS), []);
	assert.deepEqual(completeCommandArgs("degrade 1h", COMMAND_COMPLETIONS), []);
	assert.deepEqual(completeCommandArgs("degrade 30m 额外", COMMAND_COMPLETIONS), []);
});
