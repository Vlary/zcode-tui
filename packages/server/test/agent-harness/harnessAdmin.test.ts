// harnessAdmin 单测：upsert（新增/替换/幂等/校验失败不写文件；复审 N3 id 必填、
// S8 缺省合并语义、S2 并发互斥）、remove（幂等）、list（脱敏视图）、test 连接探测
// 三态（成功/失败/超时，timeout 注入 1 秒）与脱敏断言（error 不含 args/env 值）、
// S1 并发上限、热生效（upsert 后经 facade 直接创建新 harness 会话）。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Emitter } from "@zcode/rpc";
import type { IZCodeAgentService } from "@zcode/services";
import { createHarnessAdmin } from "../../src/agent-harness/harnessAdmin.js";
import { createHarnessConfigStore } from "../../src/agent-harness/harnessConfig.js";
import { createHarnessHandshakeRegistry } from "../../src/agent-harness/harnessHandshakeRegistry.js";
import { createHarnessHostAssembly } from "../../src/agent-harness/harnessHostAssembly.js";

vi.setConfig({ testTimeout: 30_000 });

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

let dataDir: string | undefined;
let configPath: string | undefined;
let storeDir: string | undefined;
let workspace: string | undefined;
const disposals: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "harness-admin-test-"));
  configPath = path.join(dataDir, "agent-harness.json");
  storeDir = path.join(dataDir, "agent-harness", "sessions");
  workspace = path.join(dataDir, "ws");
  await mkdir(workspace, { recursive: true });
});

afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose();
  await rm(dataDir!, { recursive: true, force: true });
  dataDir = undefined;
  configPath = undefined;
  storeDir = undefined;
  workspace = undefined;
});

function adminOf(options: { testTimeoutMs?: number } = {}) {
  // 握手登记处逐用例隔离（module 级单例会跨用例串味）。
  const handshakeRegistry = createHarnessHandshakeRegistry();
  return {
    registry: handshakeRegistry,
    admin: createHarnessAdmin({
      assembly: createHarnessHostAssembly({
        configFilePath: configPath!,
        storeDir: storeDir!,
        log: () => {},
      }),
      configStore: createHarnessConfigStore({ filePath: configPath!, log: () => {} }),
      handshakeRegistry,
      log: () => {},
      hasAuthToken: false,
      allowLan: false,
      ...(options.testTimeoutMs !== undefined ? { testTimeoutMs: options.testTimeoutMs } : {}),
    }),
  };
}

const ECHO_ENTRY = {
  id: "echo",
  name: "Echo",
  command: process.execPath,
  args: [echoAgentPath],
};

describe("upsert / remove（配置读写）", () => {
  it("新增：文件创建且原子写保持 0600 语义；返回脱敏视图（env 只暴露键名）", async () => {
    const { admin } = adminOf();
    const result = await admin.upsert({
      ...ECHO_ENTRY,
      env: { SECRET_VAR: "ENV_SECRET_XYZ" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 启动时无配置文件 → 路由层未装配 → 写入的配置要重启才生效。
    expect(result.requiresRestart).toBe(true);
    expect(result.harness).toEqual({
      id: "echo",
      name: "Echo",
      command: process.execPath,
      // 脱敏视图只暴露参数个数（args 原文可能含密钥），原文经 reveal 回填。
      argCount: 1,
      enabled: true,
      envKeys: ["SECRET_VAR"],
    });
    const raw = await readFile(configPath!, "utf8");
    // 配置文件本身存 env 值（0600 权限保护；脱敏只在接口视图）。
    expect(raw).toContain("ENV_SECRET_XYZ");
    expect(JSON.parse(raw).harnesses).toHaveLength(1);
  });

  it("替换与幂等：同 id 覆盖、重复 upsert 内容稳定", async () => {
    const { admin } = adminOf();
    expect((await admin.upsert(ECHO_ENTRY)).ok).toBe(true);
    expect((await admin.upsert(ECHO_ENTRY)).ok).toBe(true);
    expect((await admin.upsert({ ...ECHO_ENTRY, name: "Echo2" })).ok).toBe(true);
    const raw = JSON.parse(await readFile(configPath!, "utf8"));
    expect(raw.harnesses).toHaveLength(1);
    expect(raw.harnesses[0].name).toBe("Echo2");
  });

  it("校验失败不写文件（相对路径 command、坏 id、args 非字符串）", async () => {
    const { admin } = adminOf();
    await admin.upsert(ECHO_ENTRY);
    const before = await readFile(configPath!, "utf8");
    for (const bad of [
      { id: "x", command: "relative/path" },
      { id: "BAD_ID", command: "echo" },
      { id: "x", command: "echo", args: [1] },
      { id: "x", command: "echo", env: { K: 1 } },
      "not-an-object",
    ]) {
      const result = await admin.upsert(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).not.toContain("ENV_SECRET");
    }
    expect(await readFile(configPath!, "utf8")).toBe(before);
  });

  it("reveal：args 原文可见、env 只暴露键名；未知 id → null", async () => {
    const { admin } = adminOf();
    // 未配置（无文件）→ null。
    expect(await admin.reveal("echo")).toBeNull();
    expect((await admin.upsert({ ...ECHO_ENTRY, env: { SECRET_VAR: "ENV_SECRET_XYZ" } })).ok).toBe(
      true,
    );
    const revealed = await admin.reveal("echo");
    expect(revealed).toEqual({
      id: "echo",
      name: "Echo",
      command: process.execPath,
      args: [echoAgentPath],
      enabled: true,
      envKeys: ["SECRET_VAR"],
    });
    // env 值任何路径都不出（含序列化口径）。
    expect(JSON.stringify(revealed)).not.toContain("ENV_SECRET_XYZ");
    expect(await admin.reveal("no-such-id")).toBeNull();
  });

  it("remove：存在则移除并 reload；不存在幂等成功且不改文件", async () => {
    const { admin } = adminOf();
    await admin.upsert(ECHO_ENTRY);
    const removed = await admin.remove({ id: "echo" });
    expect(removed).toEqual({ ok: true, requiresRestart: true });
    // reload 后配置文件仍在（空 harnesses 数组）。
    expect(JSON.parse(await readFile(configPath!, "utf8")).harnesses).toEqual([]);
    const again = await admin.remove({ id: "echo" });
    expect(again).toEqual({ ok: true, requiresRestart: true });
    expect(await admin.remove({ id: "never-existed" })).toMatchObject({ ok: true });
    expect(await admin.remove({})).toMatchObject({ ok: false });
    expect(await admin.remove({ id: "" })).toMatchObject({ ok: false });
  });

  it("复审 N3：缺 id / 空 id / 坏 id 一律 ok:false，不再静默写占位 id、不写文件", async () => {
    const { admin } = adminOf();
    for (const bad of [
      { command: "/bin/echo" },
      { id: "", command: "/bin/echo" },
      { id: "   ", command: "/bin/echo" },
      { id: "BAD_ID", command: "/bin/echo" },
      { id: "Echo", command: "/bin/echo" },
      { id: "a".repeat(65), command: "/bin/echo" },
      { id: 7, command: "/bin/echo" },
    ]) {
      const result = await admin.upsert(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("harness.id");
    }
    // 文件从未被写出（占位 id 的旁路已封死）。
    await expect(readFile(configPath!, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("复审 S8：只传 name 不丢 env/args；缺省字段保留原值", async () => {
    const { admin } = adminOf();
    expect(
      (
        await admin.upsert({
          id: "echo",
          name: "Echo",
          command: process.execPath,
          args: [echoAgentPath],
          env: { SECRET_VAR: "ENV_SECRET_XYZ" },
        })
      ).ok,
    ).toBe(true);
    // 编辑回填形态：只有 id + command + name（reveal 不给 env 值，upsert 不得因此
    // 丢掉原有 env/args）。
    const renamed = await admin.upsert({ id: "echo", command: process.execPath, name: "Echo2" });
    expect(renamed).toMatchObject({ ok: true });
    const revealed = await admin.reveal("echo");
    expect(revealed).toMatchObject({
      id: "echo",
      name: "Echo2",
      args: [echoAgentPath],
      envKeys: ["SECRET_VAR"],
    });
    // env 值仍在配置里（0600 文件本身保留值；接口视图脱敏）。
    expect(await readFile(configPath!, "utf8")).toContain("ENV_SECRET_XYZ");
    // 只改名字：不必重填 command（界面只传改动字段），其余全部保留。
    const nameOnly = await admin.upsert({ id: "echo", name: "Echo3" });
    expect(nameOnly).toMatchObject({ ok: true });
    expect(await admin.reveal("echo")).toMatchObject({
      name: "Echo3",
      command: process.execPath,
      args: [echoAgentPath],
      envKeys: ["SECRET_VAR"],
    });
    // name 显式传空串 = 清除展示名（编辑表单里把名称清空；回退显示 id），其余字段照旧保留。
    const nameCleared = await admin.upsert({ id: "echo", name: "" });
    expect(nameCleared).toMatchObject({ ok: true, harness: { name: "echo" } });
    expect(await admin.reveal("echo")).toMatchObject({
      name: "echo",
      command: process.execPath,
      args: [echoAgentPath],
      envKeys: ["SECRET_VAR"],
    });
    // 文件里的条目没有 name 属性（清除 = 不写 name；区别于「设成 id」的 name: "echo"）。
    const rawAfterClear = JSON.parse(await readFile(configPath!, "utf8")) as {
      harnesses: Array<{ id: string; name?: string }>;
    };
    expect(rawAfterClear.harnesses.find((entry) => entry.id === "echo")).not.toHaveProperty("name");
    // 恢复名称供后续断言。
    await admin.upsert({ id: "echo", name: "Echo3" });
    // 新建条目缺 command：被拒（合并后 command 为空，过不了配置校验），不写占位值。
    const missingCommand = await admin.upsert({ id: "no-command", name: "x" });
    expect(missingCommand.ok).toBe(false);
    expect(await admin.reveal("no-command")).toBeNull();
  });

  it("复审 S8：args: [] / env: {} 显式清空；enabled 缺省保留、显式布尔才改变", async () => {
    const { admin } = adminOf();
    expect(
      (
        await admin.upsert({
          id: "echo",
          command: process.execPath,
          args: [echoAgentPath],
          env: { SECRET_VAR: "ENV_SECRET_XYZ" },
        })
      ).ok,
    ).toBe(true);
    // enabled 缺省保留 true；args/env 显式清空。
    expect(
      (await admin.upsert({ id: "echo", command: process.execPath, args: [], env: {} })).ok,
    ).toBe(true);
    expect(await admin.reveal("echo")).toMatchObject({ args: [], envKeys: [], enabled: true });
    // enabled: false 显式禁用；再次缺省 upsert 保留 false。
    expect((await admin.upsert({ id: "echo", command: process.execPath, enabled: false })).ok).toBe(
      true,
    );
    expect(await admin.reveal("echo")).toMatchObject({ enabled: false });
    expect((await admin.upsert({ id: "echo", command: process.execPath })).ok).toBe(true);
    expect(await admin.reveal("echo")).toMatchObject({ enabled: false });
    expect((await admin.upsert({ id: "echo", command: process.execPath, enabled: true })).ok).toBe(
      true,
    );
    expect(await admin.reveal("echo")).toMatchObject({ enabled: true });
  });

  it("复审 S8：新建时缺省字段取空值", async () => {
    const { admin } = adminOf();
    const result = await admin.upsert({ id: "bare", command: "/bin/echo" });
    expect(result).toMatchObject({
      ok: true,
      harness: { id: "bare", name: "bare", argCount: 0, enabled: true, envKeys: [] },
    });
  });

  it("env 增量语义：envAdd 新增/覆盖、envRemoveKeys 删除，其余值保留；与 env 互斥", async () => {
    const { admin } = adminOf();
    expect((await admin.upsert({ ...ECHO_ENTRY, env: { A: "VALUE_A", B: "VALUE_B" } })).ok).toBe(
      true,
    );
    const savedEnv = async () =>
      (JSON.parse(await readFile(configPath!, "utf8")).harnesses as Array<{ env?: unknown }>)[0]
        .env;
    // 只新增一个键：原有两个键的值不动（界面读不到 env 值，整条替换会把它们清空）。
    const added = await admin.upsert({ id: "echo", envAdd: { C: "VALUE_C" } });
    expect(added).toMatchObject({ ok: true, harness: { envKeys: ["A", "B", "C"] } });
    expect(await savedEnv()).toEqual({ A: "VALUE_A", B: "VALUE_B", C: "VALUE_C" });
    // 覆盖已有键与删除键可同时出现；删除不存在的键忽略。
    expect(
      (
        await admin.upsert({
          id: "echo",
          envAdd: { B: "VALUE_B2" },
          envRemoveKeys: ["A", "MISSING"],
        })
      ).ok,
    ).toBe(true);
    expect(await savedEnv()).toEqual({ B: "VALUE_B2", C: "VALUE_C" });
    // 与整体替换互斥：拒绝，文件不变。
    const before = await readFile(configPath!, "utf8");
    expect((await admin.upsert({ id: "echo", env: {}, envAdd: { D: "x" } })).ok).toBe(false);
    expect((await admin.upsert({ id: "echo", env: {}, envRemoveKeys: ["B"] })).ok).toBe(false);
    expect(await readFile(configPath!, "utf8")).toBe(before);
    // 形状校验：envAdd 的值必须是字符串；envRemoveKeys 必须是字符串数组。
    expect((await admin.upsert({ id: "echo", envAdd: { D: 1 } })).ok).toBe(false);
    expect((await admin.upsert({ id: "echo", envRemoveKeys: "B" })).ok).toBe(false);
    expect(await readFile(configPath!, "utf8")).toBe(before);
    // 删光之后 env 字段省略（与从未设置同形）。
    expect((await admin.upsert({ id: "echo", envRemoveKeys: ["B", "C"] })).ok).toBe(true);
    expect(await savedEnv()).toBeUndefined();
    // 新建条目：envAdd 直接成为 env。
    const fresh = await admin.upsert({ id: "fresh", command: "/bin/echo", envAdd: { K: "V" } });
    expect(fresh).toMatchObject({ ok: true, harness: { envKeys: ["K"] } });
  });

  it("复审 S2：两个并发 upsert（不同 id）互不覆盖，配置里两条都在", async () => {
    const { admin } = adminOf();
    const results = await Promise.all([
      admin.upsert({ id: "first", command: "/bin/echo" }),
      admin.upsert({ id: "second", command: "/bin/echo" }),
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    const ids = (JSON.parse(await readFile(configPath!, "utf8")).harnesses as Array<{ id: string }>)
      .map((entry) => entry.id)
      .sort();
    expect(ids).toEqual(["first", "second"]);
  });
});

describe("test 连接探测（不读不写配置）", () => {
  it("test { id }：用已保存的配置（含 env 值）测已保存的 harness；未知 id 是 ok:false 的测试结果", async () => {
    const { admin, registry } = adminOf();
    expect(
      // ECHO_AUTH=1 让回声 agent 在 initialize 返回一个认证方式：用它证明保存的 env 被带上。
      (await admin.upsert({ ...ECHO_ENTRY, env: { ECHO_AUTH: "1" } })).ok,
    ).toBe(true);
    const before = await readFile(configPath!, "utf8");
    expect(await admin.test({ id: "nope" })).toMatchObject({
      ok: false,
      durationMs: 0,
      error: "harness not found: nope",
    });
    expect(await admin.test({ id: "" })).toMatchObject({ ok: false, durationMs: 0 });
    const byId = await admin.test({ id: "echo" });
    expect(byId).toMatchObject({
      ok: true,
      authMethodCount: 1,
      agentInfo: { name: "echo-agent", version: "test" },
    });
    if (!byId.ok) return;
    // 归一化后的登录方式全量（id/name 净化截断）。
    expect(byId.authMethods).toEqual([{ id: "echo-login", name: "Echo login", type: "terminal" }]);
    // 成功后写握手登记处（command 形态没有 id 不写——下一用例的对照证明）。
    expect(registry.get("echo")).toEqual({
      authMethods: [{ id: "echo-login", name: "Echo login", type: "terminal" }],
      agentInfo: { name: "echo-agent", version: "test" },
    });
    // 安全：运行时握手（onHandshake）可能带来带 env/args/_meta 标记值的 authMethods
    // ——登记处只保留展示字段，list 的整个返回值不含标记值（与「整个返回值不泄漏
    // env 值」的既有断言同款）。
    registry.record("echo", {
      authMethods: [
        {
          id: "echo-login",
          name: "Echo login",
          env: { SECRET_VAR: "ENV_SECRET_XYZ" },
          args: ["STDERR_TOKEN_12345"],
          _meta: { apiKey: "META_SECRET_XYZ" },
        },
      ],
      agentInfo: { name: "echo-agent", version: "test" },
    });
    const serializedList = JSON.stringify(await admin.list());
    expect(serializedList).not.toContain("ENV_SECRET_XYZ");
    expect(serializedList).not.toContain("STDERR_TOKEN_12345");
    expect(serializedList).not.toContain("META_SECRET_XYZ");
    // 对照：同一命令不带 env 时没有认证方式。
    expect(await admin.test({ command: ECHO_ENTRY.command, args: ECHO_ENTRY.args })).toMatchObject({
      ok: true,
      authMethodCount: 0,
    });
    // 两种形态都不写配置。
    expect(await readFile(configPath!, "utf8")).toBe(before);
  });

  it("成功（回声 agent）：ok:true + agentInfo + capabilities", async () => {
    const { admin } = adminOf();
    const result = await admin.test({
      command: process.execPath,
      args: [echoAgentPath],
      env: { SECRET_VAR: "ENV_SECRET_XYZ" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.agentInfo).toEqual({ name: "echo-agent", version: "test" });
    expect(result.protocolVersion).toBe(1);
    expect(result.authMethodCount).toBe(0);
    expect(result.capabilities.loadSession).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    // 测试连接不写配置文件。
    await expect(readFile(configPath!, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("失败（立刻退出）：ok:false，error 含退出码与脱敏 stderr、不含 args/env 值", async () => {
    const { admin } = adminOf();
    const result = await admin.test({
      command: process.execPath,
      // args 里放 distinctive 标记（node 把 -e 之后的非选项参数当 argv，不进脚本、
      // 不被输出）：error 必须不含 args 文本。
      args: [
        "-e",
        "console.error('token=STDERR_TOKEN_12345'); process.exit(2);",
        "ARGS_MARKER_XYZ",
      ],
      env: { SECRET_VAR: "ENV_SECRET_XYZ" },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("code=2");
    // stderr 尾部经 redactSecrets：赋值形态的凭据被打码；args 标记与 env 值绝不出现。
    expect(result.error).not.toContain("STDERR_TOKEN_12345");
    expect(result.error).toContain("token=***");
    expect(result.error).not.toContain("ARGS_MARKER_XYZ");
    expect(result.error).not.toContain("ENV_SECRET_XYZ");
    // 日志口径一致：只含 basename（admin.test 的 log 在这里经 stderr 不可见，靠
    // 断言 error 形状锁定；log 的脱敏由实现共享同一组装路径保证）。
    expect(result.error).toContain(process.execPath.split("/").pop()!);
  });

  it("超时（1 秒注入）：ok:false 含 timed out；sleep 型进程被 close 兜底回收", async () => {
    const { admin } = adminOf({ testTimeoutMs: 1_000 });
    const result = await admin.test({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 10_000);", "ARGS_MARKER_TIMEOUT"],
      env: { SECRET_VAR: "ENV_SECRET_XYZ" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("timed out after 1000ms");
      expect(result.error).not.toContain("ARGS_MARKER_TIMEOUT");
      expect(result.error).not.toContain("ENV_SECRET_XYZ");
    }
  });

  it("形状校验失败：ok:false + durationMs 0（未发起连接）", async () => {
    const { admin } = adminOf();
    const result = await admin.test({ command: "relative/path", id: "ignored" });
    expect(result).toMatchObject({ ok: false, durationMs: 0 });
  });

  it("复审 S1：并发上限 2——3 个并发测试连接至少 1 个立即被拒（不占进程）", async () => {
    const { admin } = adminOf({ testTimeoutMs: 1_000 });
    // sleep 型进程：initialize 不响应 → 前 2 个占满名额挂到超时，第 3 个立即被拒。
    const spec = {
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 10_000);"],
    };
    const results = await Promise.all([admin.test(spec), admin.test(spec), admin.test(spec)]);
    const rejected = results.filter(
      (result) => !result.ok && result.error === "too many concurrent tests",
    );
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    // 被拒的那个没有发起连接（durationMs 0）。
    for (const result of rejected) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.durationMs).toBe(0);
    }
    // 名额随连接结束释放：全部结束后再测一次正常通过（回声 agent）。
    const after = await admin.test({ command: process.execPath, args: [echoAgentPath] });
    expect(after.ok).toBe(true);
  });
});

/** 最小 base（harness 命令不触达 base）：热生效与握手接线端到端用例共用。 */
function minimalBaseService(): IZCodeAgentService {
  const emitter = new Emitter<unknown>();
  const base = new Proxy(
    {
      onDynamicConversationFrame: () => emitter.event,
      disposeAll: () => {},
    } as Record<string, unknown>,
    {
      get(target, property) {
        if (typeof property !== "string") return Reflect.get(target, property, target);
        if (!(property in target)) {
          target[property] = () => Promise.resolve({ sentinel: property });
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as () => unknown).bind(target) : value;
      },
    },
  ) as unknown as IZCodeAgentService;
  return base;
}

function envelopeOfAdmin(type: string, payload: unknown, counter: { value: number }) {
  return {
    commandId: `cmd_${(counter.value += 1)}`,
    clientId: "admin_test",
    sessionId: null,
    type,
    payload,
    issuedAt: Date.now(),
  };
}

describe("握手登记处（list 读取 / remove / upsert 清除）", () => {
  it("test { id } 成功登记后，list 每项带 authMethods 与 agentInfo；未登记条目双 null", async () => {
    const { admin, registry } = adminOf();
    // ECHO_AUTH=1：echo-agent 握手列出一条认证方式（登记处有内容可读）。
    expect((await admin.upsert({ ...ECHO_ENTRY, env: { ECHO_AUTH: "1" } })).ok).toBe(true);
    // 登记前：双 null。
    expect((await admin.list()).harnesses).toEqual([
      expect.objectContaining({ id: "echo", authMethods: null, agentInfo: null }),
    ]);
    expect((await admin.test({ id: "echo" })).ok).toBe(true);
    // 用 id 找 echo（harnesses[0] 可能是占位条目；占位无握手登记、双 null）。
    const entry = (await admin.list()).harnesses.find((item) => item.id === "echo")!;
    expect(entry.authMethods).toEqual([{ id: "echo-login", name: "Echo login", type: "terminal" }]);
    expect(entry.agentInfo).toEqual({ name: "echo-agent", version: "test" });
    // 伪造的其它 harness 无登记：list 上也是双 null。
    expect(await registry.get("ghost")).toBeNull();
  });

  it("remove 清除该 id 的握手登记；upsert 只在 command/args/env 变化时清除（只改名不清）", async () => {
    const { admin, registry } = adminOf();
    expect((await admin.upsert({ ...ECHO_ENTRY })).ok).toBe(true);
    expect((await admin.test({ id: "echo" })).ok).toBe(true);
    expect(registry.get("echo")).not.toBeNull();
    expect((await admin.remove({ id: "echo" })).ok).toBe(true);
    expect(registry.get("echo")).toBeNull();

    // upsert 改 command（会关连接）→ 清旧登记。
    expect((await admin.upsert({ ...ECHO_ENTRY })).ok).toBe(true);
    expect((await admin.test({ id: "echo" })).ok).toBe(true);
    expect(registry.get("echo")).not.toBeNull();
    expect(
      (await admin.upsert({ ...ECHO_ENTRY, command: process.execPath, args: ["-e", "1"] })).ok,
    ).toBe(true);
    expect(registry.get("echo")).toBeNull();

    // 只改展示名（恢复原命令）：第一批定死「不关进程」→ 登记保留。
    expect((await admin.upsert({ ...ECHO_ENTRY })).ok).toBe(true);
    expect((await admin.test({ id: "echo" })).ok).toBe(true);
    expect(registry.get("echo")).not.toBeNull();
    expect((await admin.upsert({ ...ECHO_ENTRY, name: "Echo 改名" })).ok).toBe(true);
    expect(registry.get("echo")).not.toBeNull();
  });

  it("upsert 只改 env（envAdd / envRemoveKeys）也清除登记", async () => {
    const { admin, registry } = adminOf();
    expect((await admin.upsert({ ...ECHO_ENTRY })).ok).toBe(true);
    expect((await admin.test({ id: "echo" })).ok).toBe(true);
    expect(registry.get("echo")).not.toBeNull();
    // envAdd 新增变量（会关连接）→ 清旧登记。
    expect(
      (
        await admin.upsert({
          id: "echo",
          command: ECHO_ENTRY.command,
          args: ECHO_ENTRY.args,
          envAdd: { ECHO_AUTH: "2" },
        })
      ).ok,
    ).toBe(true);
    expect(registry.get("echo")).toBeNull();
    // 重新登记后用 envRemoveKeys 删除 → 再次清除。
    expect((await admin.test({ id: "echo" })).ok).toBe(true);
    expect(registry.get("echo")).not.toBeNull();
    expect(
      (
        await admin.upsert({
          id: "echo",
          command: ECHO_ENTRY.command,
          args: ECHO_ENTRY.args,
          envRemoveKeys: ["ECHO_AUTH"],
        })
      ).ok,
    ).toBe(true);
    expect(registry.get("echo")).toBeNull();
  });

  it("端到端：运行时握手经 assembly 的 onHandshake 写登记，admin（同一注入实例）的 list 可见", async () => {
    // 启动时文件存在（占位 disabled）→ 路由层装配；upsert 热生效后经 facade 创建
    // 真实 echo-agent 会话，握手触发 runtime 的 onHandshake → assembly 接线 → 登记。
    await writeFile(
      configPath!,
      JSON.stringify({
        version: 1,
        harnesses: [{ id: "placeholder", command: "/bin/echo", enabled: false }],
      }),
      "utf8",
    );
    const registry = createHarnessHandshakeRegistry();
    const assembly = createHarnessHostAssembly({
      configFilePath: configPath!,
      storeDir: storeDir!,
      log: () => {},
      // assembly（onHandshake 写入）与 admin（list 读取）共用同一注入实例。
      handshakeRegistry: registry,
    });
    disposals.push(() => assembly.dispose());
    const loaded = await assembly.load();
    const facade = loaded.wrapAgentService!(minimalBaseService());
    const admin = createHarnessAdmin({
      assembly,
      configStore: createHarnessConfigStore({ filePath: configPath!, log: () => {} }),
      // admin 与 assembly（onHandshake 接线）共用同一注入实例：证明端到端可见。
      handshakeRegistry: registry,
      log: () => {},
      hasAuthToken: false,
      allowLan: false,
    });
    // ECHO_AUTH=2：握手列出一条认证方式且 session/new 正常（1 是未登录形态，建会话会被拒）。
    expect((await admin.upsert({ ...ECHO_ENTRY, env: { ECHO_AUTH: "2" } })).ok).toBe(true);
    const counter = { value: 0 };
    const ack = await facade.sendConversationCommandV4({
      workspacePath: workspace!,
      envelope: envelopeOfAdmin(
        "createSession",
        { workspaceId: "ws", config: { harness: { id: "echo" } } },
        counter,
      ),
    });
    expect(ack.status).toBe("accepted");
    // 运行时握手（真实 echo-agent，ECHO_AUTH=2）→ onHandshake → 登记（归一化后）。
    expect(registry.get("echo")).toEqual({
      authMethods: [{ id: "echo-login", name: "Echo login", type: "terminal" }],
      agentInfo: { name: "echo-agent", version: "test" },
    });
    // admin 注入同一实例：list 读到握手信息（端到端可见；harnesses 里占位条目无登记）。
    const entry = (await admin.list()).harnesses.find((item) => item.id === "echo")!;
    expect(entry.authMethods).toEqual([{ id: "echo-login", name: "Echo login", type: "terminal" }]);
    expect(entry.agentInfo).toEqual({ name: "echo-agent", version: "test" });
  });
});

describe("热生效（upsert → reload → 新 harness 可路由）", () => {
  it("路由层已装配时 upsert 后直接创建新 harness 会话（requiresRestart:false）", async () => {
    // 启动时文件存在（占位 disabled）：激活判据「文件存在」→ 路由层装配。
    await writeFile(
      configPath!,
      JSON.stringify({
        version: 1,
        harnesses: [{ id: "placeholder", command: "/bin/echo", enabled: false }],
      }),
      "utf8",
    );
    const assembly = createHarnessHostAssembly({
      configFilePath: configPath!,
      storeDir: storeDir!,
      log: () => {},
    });
    disposals.push(() => assembly.dispose());
    const loaded = await assembly.load();
    expect(loaded.active).toBe(true);
    expect(loaded.harnessCount).toBe(0);

    // 最小 base（harness 命令不触达 base）。
    const emitter = new Emitter<unknown>();
    const base = new Proxy(
      {
        onDynamicConversationFrame: () => emitter.event,
        disposeAll: () => {},
      } as Record<string, unknown>,
      {
        get(target, property) {
          if (typeof property !== "string") return Reflect.get(target, property, target);
          if (!(property in target)) {
            target[property] = () => Promise.resolve({ sentinel: property });
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? (value as () => unknown).bind(target) : value;
        },
      },
    ) as unknown as IZCodeAgentService;
    const facade = loaded.wrapAgentService!(base);

    const admin = createHarnessAdmin({
      assembly,
      configStore: createHarnessConfigStore({ filePath: configPath!, log: () => {} }),
      log: () => {},
      hasAuthToken: false,
      allowLan: false,
    });
    const upserted = await admin.upsert(ECHO_ENTRY);
    expect(upserted).toMatchObject({ ok: true, requiresRestart: false });

    // 热生效：reload 换了池的 resolveHarness，占位 id 失败 ACK、echo 成功建会话。
    let counter = 0;
    const envelopeOf = (type: string, payload: unknown) => ({
      commandId: `cmd_${(counter += 1)}`,
      clientId: "admin_test",
      sessionId: null,
      type,
      payload,
      issuedAt: Date.now(),
    });
    const workspaceRef = { workspacePath: workspace! };
    const unknownAck = await facade.sendConversationCommandV4({
      ...workspaceRef,
      envelope: envelopeOf("createSession", {
        workspaceId: "ws",
        config: { harness: { id: "placeholder" } },
      }),
    });
    expect(unknownAck.status).toBe("failed");
    expect(unknownAck.reasonCode).toBe("fault.command.harnessNotFound");
    const ack = await facade.sendConversationCommandV4({
      ...workspaceRef,
      envelope: envelopeOf("createSession", {
        workspaceId: "ws",
        config: { harness: { id: "echo" } },
      }),
    });
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    expect(assembly.workspaceInstanceCount()).toBe(1);
    // remove 后：既有会话的读路径照常（快照仍在内存、不依赖 resolveHarness——
    // 刚创建的会话 window 可能为空，断言读调用成功且形状合法），新建同 id 会话回
    // harnessNotFound。
    const removed = await admin.remove({ id: "echo" });
    expect(removed).toMatchObject({ ok: true, requiresRestart: false });
    const rowsResult = await facade.conversationRowsRangeV4({
      ...workspaceRef,
      sessionId,
      beforeRowId: undefined,
      limit: 10,
    });
    expect(Array.isArray(rowsResult.rows)).toBe(true);
    expect(typeof rowsResult.atSeq).toBe("number");
    const recreated = await facade.sendConversationCommandV4({
      ...workspaceRef,
      envelope: envelopeOf("createSession", {
        workspaceId: "ws",
        config: { harness: { id: "echo" } },
      }),
    });
    expect(recreated.status).toBe("failed");
    expect(recreated.reasonCode).toBe("fault.command.harnessNotFound");
  });
});
