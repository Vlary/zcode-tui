// harnessConfig 单测：解析（合法/非法各分支）、write/read 往返与文件权限、
// 损坏文件抛错（错误消息不含文件内容）、redacted 脱敏（序列化后无 env 值）。
import { mkdtemp, readdir, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createHarnessConfigStore,
  parseHarnessConfig,
  type HarnessConfigFile,
} from "../../src/agent-harness/harnessConfig.js";

let dir: string | undefined;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "harness-config-test-"));
});

afterEach(async () => {
  await rm(dir!, { recursive: true, force: true });
  dir = undefined;
});

function storeOf(fileName = "agent-harness.json") {
  return createHarnessConfigStore({ filePath: path.join(dir!, fileName) });
}

const VALID: HarnessConfigFile = {
  version: 1,
  harnesses: [
    {
      id: "claude-code",
      name: "Claude Code",
      command: "claude-code-acp",
      args: ["--verbose"],
      env: { TOKEN: "PLACEHOLDER-SECRET-VALUE" },
      enabled: true,
    },
    { id: "gemini", command: "gemini-acp", enabled: false },
  ],
};

describe("parseHarnessConfig", () => {
  it("合法配置：已知键进产物、未知键忽略、enabled/args/env 缺省不注入", () => {
    const result = parseHarnessConfig({
      version: 1,
      futureKey: "ignored",
      harnesses: [
        { id: "a1", command: "cmd", unknownToo: 1 },
        { id: "b2", name: "B", command: "c2", args: ["-x"], env: { K: "V" }, enabled: false },
      ],
    });
    expect(result).toEqual({
      ok: true,
      config: {
        version: 1,
        harnesses: [
          { id: "a1", command: "cmd" },
          { id: "b2", name: "B", command: "c2", args: ["-x"], env: { K: "V" }, enabled: false },
        ],
      },
    });
  });

  it("非法分支：顶层/版本/harnesses/条目各错误都指出位置", () => {
    expect(parseHarnessConfig(null).ok).toBe(false);
    expect(parseHarnessConfig([]).ok).toBe(false);
    expect(parseHarnessConfig({ harnesses: [] })).toEqual({
      ok: false,
      error: "version must be 1, got undefined",
    });
    expect(parseHarnessConfig({ version: 1, harnesses: {} }).ok).toBe(false);
    const badEntry = parseHarnessConfig({ version: 1, harnesses: ["x"] });
    expect(badEntry.ok).toBe(false);
    if (!badEntry.ok) expect(badEntry.error).toContain("harnesses[0] must be an object");
  });

  it("id：非法字符/重复分别报错并指出第几项", () => {
    const invalid = parseHarnessConfig({ version: 1, harnesses: [{ id: "Bad_ID", command: "c" }] });
    expect(invalid).toEqual({
      ok: false,
      error: "harnesses[0].id must match ^[a-z0-9][a-z0-9-]{0,63}$: Bad_ID",
    });
    const dup = parseHarnessConfig({
      version: 1,
      harnesses: [
        { id: "a", command: "c1" },
        { id: "a", command: "c2" },
      ],
    });
    expect(dup).toEqual({ ok: false, error: "harnesses[1].id duplicate: a" });
  });

  it("command 空/非 string 与 args/env/enabled 类型错误整体判失败", () => {
    const result = parseHarnessConfig({
      version: 1,
      harnesses: [
        { id: "ok", command: "c" },
        { id: "b", command: "" },
        { id: "c", command: "c", args: [1] },
        { id: "d", command: "c", env: { K: 1 } },
        { id: "e", command: "c", enabled: "yes" },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("harnesses[1].command must be a non-empty string");
      expect(result.error).toContain("harnesses[2].args must contain only strings");
      expect(result.error).toContain("harnesses[3].env must contain only string values");
      expect(result.error).toContain("harnesses[4].enabled must be a boolean");
    }
  });

  it("name 空串规范化为不带 name 字段（与 upsert 清除展示名同形，区别于 name=id）", () => {
    const result = parseHarnessConfig({
      version: 1,
      harnesses: [
        { id: "cleared", name: "", command: "cmd" },
        { id: "named", name: "Named", command: "cmd" },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.harnesses[0]).not.toHaveProperty("name");
    expect(result.config.harnesses[1]).toMatchObject({ name: "Named" });
  });

  it("command 路径卫生（M3）：相对路径拒绝并说明原因；绝对路径与纯命令名放行", () => {
    // 含分隔符的相对路径：会在 RPC 指定的任意工作区目录（spawn cwd）下解析执行。
    const rejected = parseHarnessConfig({
      version: 1,
      harnesses: [
        { id: "a", command: "./agent.js" },
        { id: "b", command: "../agent.js" },
        { id: "c", command: "bin/agent" },
        { id: "d", command: "bin\\agent.exe" },
      ],
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      for (const index of [0, 1, 2, 3]) {
        expect(rejected.error).toContain(`harnesses[${index}].command must be an absolute path`);
      }
      expect(rejected.error).toContain("working directory is the RPC-provided workspace");
    }
    // 放行：绝对路径、不含分隔符的 basename（交 PATH 查找）。
    const accepted = parseHarnessConfig({
      version: 1,
      harnesses: [
        { id: "a", command: "/usr/local/bin/agent-acp" },
        { id: "b", command: "agent-acp" },
      ],
    });
    expect(accepted.ok).toBe(true);
  });
});

describe("createHarnessConfigStore", () => {
  it("read：文件不存在 → undefined（未配置）", async () => {
    await expect(storeOf().read()).resolves.toBeUndefined();
  });

  it("write/read 往返：目录 0700、文件 0600、内容可读回", async () => {
    const store = storeOf("nested/agent-harness.json");
    await store.write(VALID);
    const fileStat = await stat(path.join(dir!, "nested", "agent-harness.json"));
    // 只断言属主位（组/其他位必须为 0）；Windows 无 mode 语义，本仓 POSIX 部署面。
    expect(fileStat.mode & 0o777).toBe(0o600);
    const dirStat = await stat(path.join(dir!, "nested"));
    expect(dirStat.mode & 0o777).toBe(0o700);
    await expect(store.read()).resolves.toEqual(VALID);
    // 原子写不留临时文件。
    const entries = await readdir(path.join(dir!, "nested"));
    expect(entries).toEqual(["agent-harness.json"]);
  });

  it("损坏文件（非法 JSON）：read 抛错、消息含路径但不含文件里的 env 值", async () => {
    const filePath = path.join(dir!, "broken.json");
    // 占位字面量模拟 token（硬性纪律：不出现真实 env 值）。
    await writeFileRaw(
      filePath,
      `{ "version": 1, "harnesses": [{ "env": { "T": "PLACEHOLDER-SECRET" } } }`,
    );
    const store = createHarnessConfigStore({ filePath });
    const error = await store.read().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain(filePath);
    expect(error!.message).toContain("invalid harness config JSON");
    expect(error!.message).not.toContain("PLACEHOLDER-SECRET");
  });

  it("结构坏（JSON 合法但校验失败）：read 抛错、消息不含 env 值", async () => {
    const filePath = path.join(dir!, "bad-structure.json");
    await writeFileRaw(
      filePath,
      JSON.stringify({ version: 2, harnesses: [], note: "PLACEHOLDER-SECRET" }),
    );
    const store = createHarnessConfigStore({ filePath });
    const error = await store.read().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain("version must be 1");
    expect(error!.message).not.toContain("PLACEHOLDER-SECRET");
  });

  it("redacted：env 只暴露键名、args 只暴露个数；序列化后不含 env 值", () => {
    const store = storeOf();
    const redacted = store.redacted(VALID);
    expect(redacted).toEqual([
      {
        id: "claude-code",
        name: "Claude Code",
        command: "claude-code-acp",
        argCount: 1,
        enabled: true,
        envKeys: ["TOKEN"],
      },
      {
        id: "gemini",
        name: "gemini",
        command: "gemini-acp",
        argCount: 0,
        enabled: false,
        envKeys: [],
      },
    ]);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("PLACEHOLDER-SECRET-VALUE");
    expect(serialized).not.toContain("--verbose");
  });

  it("redacted：JSON 序列化后不含任何 args 原文（参数可能含密钥）与 env 值", () => {
    const store = storeOf();
    const secretInArgs: HarnessConfigFile = {
      version: 1,
      harnesses: [
        {
          id: "secretive",
          command: "agent-acp",
          // 占位密钥字面量：模拟 --api-key=… 形态的参数（硬性纪律：不出现真实 env 值）。
          args: ["--verbose", "--api-key=PLACEHOLDER_SECRET_123"],
          env: { TOKEN: "PLACEHOLDER-SECRET-VALUE" },
        },
      ],
    };
    const serialized = JSON.stringify(store.redacted(secretInArgs));
    expect(serialized).not.toContain("PLACEHOLDER_SECRET_123");
    expect(serialized).not.toContain("PLACEHOLDER-SECRET-VALUE");
    // 数量仍然可观测。
    expect(store.redacted(secretInArgs)[0]).toMatchObject({ argCount: 2 });
  });

  it("revealEntry：args 原文可见、env 只暴露键名；未知 id → null", () => {
    const store = storeOf();
    const revealed = store.revealEntry(VALID, "claude-code");
    expect(revealed).toEqual({
      id: "claude-code",
      name: "Claude Code",
      command: "claude-code-acp",
      args: ["--verbose"],
      enabled: true,
      envKeys: ["TOKEN"],
    });
    // env 值仍然不出（含序列化口径）。
    expect(JSON.stringify(revealed)).not.toContain("PLACEHOLDER-SECRET-VALUE");
    expect(store.revealEntry(VALID, "gemini")).toMatchObject({ args: [], name: "gemini" });
    expect(store.revealEntry(VALID, "no-such-id")).toBeNull();
  });
});

/** 测试专用的原始文件写入（绕过 store.write，构造损坏文件用）。 */
async function writeFileRaw(filePath: string, content: string): Promise<void> {
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}
