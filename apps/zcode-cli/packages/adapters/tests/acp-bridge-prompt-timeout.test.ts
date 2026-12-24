import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACP_PROMPT_TIMEOUT_ENV,
  promptFallbackTimeoutMs,
  resetPromptFallbackTimeoutMsForTests,
  resolvePromptTimeoutMs,
} from "../src/acp/app-server-client.js";

// prompt 兜底超时环境变量解析（ZCODE_ACP_PROMPT_TIMEOUT_MS）的纯函数单测 +
// cli 侧 `zcode acp` console→stderr 边界的入口结构断言。纯函数不进集成 harness
//（helpers/acp-bridge-harness.ts 是 fake app-server 端到端工装，与 env 解析无
// 关）；console 边界的行为级单测在 cli 包（tests/cli.unit.test.ts
// "redirects every protocol console level to stderr..."、tests/tui-console.test.ts，
// node:test），这里断言 acp-bridge.ts 确实在 bridge.connect 之前安装了它——cli
// 包无 vitest 基建，这条结构断言是 vitest 门禁能覆盖到的唯一落点。

describe("resolvePromptTimeoutMs", () => {
  /** 收集 onInvalid 调用；返回读数器。 */
  const spy = (): { calls: string[]; warn: (message: string) => void } => {
    const calls: string[] = [];
    return { calls, warn: (message) => calls.push(message) };
  };

  it("未设置 → 默认 600000，不警告", () => {
    const { calls, warn } = spy();
    expect(resolvePromptTimeoutMs(undefined, warn)).toBe(600_000);
    expect(calls).toEqual([]);
  });

  it("合法值：下界 60000、上界 86400000、中间值逐字生效且不警告", () => {
    const { calls, warn } = spy();
    expect(resolvePromptTimeoutMs("60000", warn)).toBe(60_000);
    expect(resolvePromptTimeoutMs("1800000", warn)).toBe(1_800_000);
    expect(resolvePromptTimeoutMs("86400000", warn)).toBe(86_400_000);
    expect(calls).toEqual([]);
  });

  it("非法值（空串/非数字/小数/带空格/越界/符号/科学计数）→ 默认 600000 且各警告一次", () => {
    const { calls, warn } = spy();
    for (const raw of [
      "",
      "abc",
      "60000.5",
      " 60000",
      "60000 ",
      "-1",
      "+60000",
      "59999",
      "86400001",
      "1e6",
    ]) {
      expect(resolvePromptTimeoutMs(raw, warn)).toBe(600_000);
    }
    expect(calls).toHaveLength(10);
    // 警告带变量名与原始值，可定位是哪个环境变量配置错了。
    expect(calls[0]).toContain(ACP_PROMPT_TIMEOUT_ENV);
    expect(calls[0]).toContain('""');
    expect(calls[5]).toContain('"-1"');
  });

  it("不传 onInvalid 时非法值静默回退默认（WS 宿主无 stderr 通道时同路径不炸）", () => {
    expect(resolvePromptTimeoutMs("nope")).toBe(600_000);
    expect(resolvePromptTimeoutMs(undefined)).toBe(600_000);
  });
});

describe("promptFallbackTimeoutMs（惰性求值 + 只解析一次）", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetPromptFallbackTimeoutMsForTests();
  });

  it("未设置环境变量时首次调用返回默认 600000", () => {
    resetPromptFallbackTimeoutMsForTests();
    expect(process.env[ACP_PROMPT_TIMEOUT_ENV]).toBeUndefined();
    expect(promptFallbackTimeoutMs()).toBe(600_000);
  });

  it("合法值首次调用即生效", () => {
    resetPromptFallbackTimeoutMsForTests();
    vi.stubEnv(ACP_PROMPT_TIMEOUT_ENV, "2400000");
    expect(promptFallbackTimeoutMs()).toBe(2_400_000);
  });

  it("非法值只在首次调用警告一次，再次调用不再调用 onInvalid（缓存命中）", () => {
    resetPromptFallbackTimeoutMsForTests();
    vi.stubEnv(ACP_PROMPT_TIMEOUT_ENV, "abc");
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(promptFallbackTimeoutMs()).toBe(600_000);
      expect(warn).toHaveBeenCalledTimes(1);
      const first = String(warn.mock.calls[0]?.[0] ?? "");
      expect(first).toContain(ACP_PROMPT_TIMEOUT_ENV);
      expect(first).toContain('"abc"');
      // 第二次：缓存命中，不再解析、不再告警。
      expect(promptFallbackTimeoutMs()).toBe(600_000);
      expect(warn).toHaveBeenCalledTimes(1);
      // 运行期改环境变量也不影响已缓存的值（「首次调用读一次」语义）。
      vi.stubEnv(ACP_PROMPT_TIMEOUT_ENV, "900000");
      expect(promptFallbackTimeoutMs()).toBe(600_000);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("惰性求值：模块加载期不解析、不告警；首次调用才解析并只告警一次", async () => {
    // 必须在「全新模块实例」上断言：本文件顶部已静态 import 过该模块，加载期输出
    // 发生在任何 spy 之前，对同一实例装 spy 只能观察运行时写入（恒真）。resetModules
    // + 动态 import 把「加载期」重新变成可观察对象。
    vi.resetModules();
    vi.stubEnv(ACP_PROMPT_TIMEOUT_ENV, "abc");
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const mod = await import("../src/acp/app-server-client.js");
      // 加载期零输出：惰性实现此刻还没读过环境变量。
      expect(warn).not.toHaveBeenCalled();
      expect(mod.promptFallbackTimeoutMs()).toBe(600_000);
      // 首次调用才解析、只告警一次。
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain('"abc"');
      expect(mod.promptFallbackTimeoutMs()).toBe(600_000);
      expect(warn).toHaveBeenCalledTimes(1);
      mod.resetPromptFallbackTimeoutMsForTests();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("acp bridge console boundary (cli/src/acp-bridge.ts)", () => {
  const acpBridgeSource = readFileSync(
    fileURLToPath(new URL("../../cli/src/acp-bridge.ts", import.meta.url)),
    "utf8",
  );
  const sourceLines = acpBridgeSource.split("\n");

  it("runAcpServer 在 bridge.connect 之前安装 console→stderr 边界（stdout 是 NDJSON 协议通道）", () => {
    expect(acpBridgeSource).toContain('from "./protocol-console.js"');
    // 必须定位到「独立成行的调用」：子串搜索会命中注释掉的文本，把调用注释掉
    // 断言依旧通过（恒真）。trim 后严格相等 → 行首带 // 的注释行天然不匹配。
    const boundaryLine = sourceLines.findIndex(
      (line) => line.trim() === "installStderrConsoleBoundary(process.stderr);",
    );
    expect(boundaryLine).toBeGreaterThan(-1);
    const connectLine = sourceLines.findIndex((line) => line.includes("bridge.connect("));
    expect(connectLine).toBeGreaterThan(-1);
    // 边界必须先于桥接线：晚于 connect 安装放不过首条早到的普通输出。
    expect(boundaryLine).toBeLessThan(connectLine);
  });
});
