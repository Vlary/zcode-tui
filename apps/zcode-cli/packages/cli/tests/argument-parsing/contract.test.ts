import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractDisallowedToolsArgs,
  isProtocolServerInvocation,
  parseGlobalArgs,
} from "../../src/arguments.js";
import type { CliArgumentsContract } from "../../src/argument-parsing/contract.js";

const contract: CliArgumentsContract = {
  extractDisallowedToolsArgs,
  isProtocolServerInvocation,
  parseGlobalArgs,
};

test("工具禁用规则与 ToolSearch 模式可同时解析且不修改原参数", () => {
  const argv = [
    "--disallowedTools",
    "web_search,Bash(git status)",
    "--toolsearch-mode",
    "local",
    "--prompt",
    "hello",
  ];
  const original = [...argv];
  const extracted = contract.extractDisallowedToolsArgs(argv);
  assert.deepEqual(extracted.toolDisallowlist, ["WebSearch", "Bash(git status)"]);
  assert.equal(contract.parseGlobalArgs(extracted.args).values["toolsearch-mode"], "local");
  assert.equal(contract.parseGlobalArgs(extracted.args).values.prompt, "hello");
  assert.deepEqual(argv, original);
});

test("全局参数保持严格校验且禁用规则不能缺失", () => {
  assert.throws(() => contract.parseGlobalArgs(["--unknown-argument"]));
  assert.throws(() => contract.extractDisallowedToolsArgs(["--disallowedTools"]));
});

test("协议入口识别与普通 prompt 调用保持分离", () => {
  assert.equal(contract.isProtocolServerInvocation(["app-server"]), true);
  assert.equal(contract.isProtocolServerInvocation(["agent-server"]), true);
  assert.equal(contract.isProtocolServerInvocation(["--prompt", "app-server"]), false);
});

test("app-server 的 --standalone 独立模式标志可解析且缺省关闭", () => {
  const standalone = contract.parseGlobalArgs(["app-server", "--standalone"]);
  assert.equal(standalone.positionals[0], "app-server");
  assert.equal(standalone.values.standalone, true);
  // 协议入口识别不受新标志影响：它仍是 app-server 协议命令。
  assert.equal(contract.isProtocolServerInvocation(["app-server", "--standalone"]), true);

  const plain = contract.parseGlobalArgs(["app-server"]);
  assert.equal(plain.values.standalone, undefined);

  // 只接受 boolean 形态：`--standalone=<值>` 在严格解析器里仍是非法参数。
  assert.throws(() => contract.parseGlobalArgs(["app-server", "--standalone=1"]));
});
