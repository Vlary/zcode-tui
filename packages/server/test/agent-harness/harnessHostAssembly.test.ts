// harnessHostAssembly 单测：load 未配置/激活/配置损坏抛错；路由层解析器（经池）
// 的 createSession 工作区路由、非 harness 工作区透传、冷会话订阅回看；未知
// harness id 的失败 ACK（message 指出未知 id）；reload 关闭配置变化/禁用/移除
// harness 的既有连接（复审 N4：换进程、harnessSessionGone、在途 turn error 收尾）。
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommandAck,
  CommandEnvelope,
  ConversationTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import { Emitter } from "@zcode/rpc";
import type { IZCodeAgentService } from "@zcode/services";
import { createHarnessConfigStore } from "../../src/agent-harness/harnessConfig.js";
import {
  createHarnessRoutingFacade,
  singleRuntimeResolver,
  type HarnessRoutingFacade,
  type HarnessRuntimeResolver,
} from "../../src/agent-harness/harnessRoutingFacade.js";
import { createHarnessRuntimePool } from "../../src/agent-harness/harnessRuntimePool.js";
import { createHarnessHostAssembly } from "../../src/agent-harness/harnessHostAssembly.js";
import type { HarnessRuntime } from "../../src/agent-harness/harnessRuntime.js";

vi.setConfig({ testTimeout: 30_000 });

const execFileAsync = promisify(execFile);
const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

let dataDir: string | undefined;
const openFacades: HarnessRoutingFacade[] = [];
const openPools: Array<{ closeAll(): Promise<void> }> = [];
/** 工作区 A/B（spawn 的 cwd 必须真实存在；identity 由 facade 侧帧过滤消费）。 */
let WORKSPACE_A: { workspacePath: string; workspaceIdentity: string };
let WORKSPACE_B: { workspacePath: string; workspaceIdentity: string };

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "harness-assembly-test-"));
  await mkdir(path.join(dataDir, "ws-a"), { recursive: true });
  await mkdir(path.join(dataDir, "ws-b"), { recursive: true });
  WORKSPACE_A = { workspacePath: path.join(dataDir, "ws-a"), workspaceIdentity: "ident-a" };
  WORKSPACE_B = { workspacePath: path.join(dataDir, "ws-b"), workspaceIdentity: "ident-b" };
});

afterEach(async () => {
  for (const facade of openFacades.splice(0)) facade.dispose();
  // facade.dispose 只摘订阅与 base.disposeAll；harness 子进程由池 closeAll 回收。
  for (const pool of openPools.splice(0)) await pool.closeAll();
  await rm(dataDir!, { recursive: true, force: true });
  dataDir = undefined;
});

const ECHO_CONFIG = {
  version: 1 as const,
  harnesses: [{ id: "echo", name: "Echo", command: process.execPath, args: [echoAgentPath] }],
};

function assemblyOf() {
  return createHarnessHostAssembly({
    configFilePath: path.join(dataDir!, "agent-harness.json"),
    storeDir: path.join(dataDir!, "agent-harness", "sessions"),
    log: () => {},
  });
}

/** 记录调用的假 base（facade 直调的观测面）；事件通道给最小实现。 */
function createSpyBase(): { base: IZCodeAgentService; calledMethods: string[] } {
  const calledMethods: string[] = [];
  const emitter = new Emitter<ConversationTopicWireCandidate>();
  const target: Record<string, unknown> = {
    onDynamicConversationFrame: () => emitter.event,
    disposeAll: () => {},
  };
  const base = new Proxy(target, {
    get(t, property) {
      if (typeof property !== "string") return Reflect.get(t, property, t);
      if (!(property in t)) {
        t[property] = (...args: unknown[]) => {
          calledMethods.push(property);
          return Promise.resolve({ sentinel: property, args });
        };
      }
      const value = Reflect.get(t, property, t);
      return typeof value === "function" ? (value as () => unknown).bind(t) : value;
    },
  });
  return { base: base as unknown as IZCodeAgentService, calledMethods };
}

let commandCounter = 0;
function envelopeOf(args: {
  type: CommandEnvelope["type"];
  payload: unknown;
  sessionId?: string | null;
}): CommandEnvelope {
  commandCounter += 1;
  return {
    commandId: `cmd_${commandCounter}`,
    clientId: "assembly_test",
    sessionId: args.sessionId ?? null,
    type: args.type,
    payload: args.payload,
    issuedAt: Date.now(),
  };
}

describe("harnessHostAssembly.load", () => {
  it("无配置文件 → active:false 且 wrapAgentService 为 undefined", async () => {
    const result = await assemblyOf().load();
    expect(result).toEqual({ active: false });
    expect(result.wrapAgentService).toBeUndefined();
    expect(result.harnessCount).toBeUndefined();
  });

  it("全部 enabled:false → 仍装配路由层（阶段 2b-3：文件存在即激活，接口写入可热生效）", async () => {
    const store = createHarnessConfigStore({ filePath: path.join(dataDir!, "agent-harness.json") });
    await store.write({
      version: 1,
      harnesses: [{ ...ECHO_CONFIG.harnesses[0]!, enabled: false }],
    });
    const result = await assemblyOf().load();
    expect(result.active).toBe(true);
    expect(result.harnessCount).toBe(0);
    expect(typeof result.wrapAgentService).toBe("function");
  });

  it("有启用的 harness → active + harnessCount + wrapAgentService", async () => {
    const store = createHarnessConfigStore({ filePath: path.join(dataDir!, "agent-harness.json") });
    await store.write(ECHO_CONFIG);
    const result = await assemblyOf().load();
    expect(result.active).toBe(true);
    expect(result.harnessCount).toBe(1);
    expect(typeof result.wrapAgentService).toBe("function");
  });

  it("配置损坏（结构非法）→ load reject，消息含路径与原因、不含 env 值", async () => {
    const configPath = path.join(dataDir!, "agent-harness.json");
    await writeFile(
      configPath,
      JSON.stringify({
        version: 9,
        harnesses: [{ id: "x", command: "y", env: { TOKEN: "PLACEHOLDER-SECRET" } }],
      }),
      "utf8",
    );
    const error = await assemblyOf()
      .load()
      .then(
        () => undefined,
        (e: unknown) => e as Error,
      );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain(configPath);
    expect(error!.message).toContain("version must be 1");
    expect(error!.message).not.toContain("PLACEHOLDER-SECRET");
  });
});

describe("路由层解析器（经池）", () => {
  it("createSession 按信封工作区路由：会话落在对应实例；未知 harness id 回失败 ACK 且 message 指出该 id", async () => {
    const spy = createSpyBase();
    const pool = createHarnessRuntimePool({
      resolveHarness: (id) =>
        id === "echo"
          ? { id: "echo", name: "Echo", command: process.execPath, args: [echoAgentPath] }
          : undefined,
      storeDir: path.join(dataDir!, "agent-harness", "sessions"),
      log: () => {},
    });
    openPools.push(pool);
    await pool.warmup();
    const facade = createHarnessRoutingFacade({ base: spy.base, resolver: pool, log: () => {} });
    openFacades.push(facade);
    // 工作区 A 创建 harness 会话（firstInput 触发一次完整 turn，稍后冷恢复用）。
    const ack = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack.status).toBe("accepted");
    expect(ack.result?.type).toBe("createSession");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    // 会话归属工作区 A 的实例（B 实例不可见该会话；池尚无 B 实例）。
    expect(pool.forWorkspace(WORKSPACE_A).isHarnessSession(sessionId)).toBe(true);
    expect(pool.forWorkspace(WORKSPACE_B).isHarnessSession(sessionId)).toBe(false);
    // harness 命令不触达 base（透传观测）。
    expect(spy.calledMethods).not.toContain("sendConversationCommandV4");
    // 未知 harness id：命令仍路由进 harness 运行时（带 harness 选择），运行时按
    // 未注册回失败 ACK——绝不能落到别的 harness，也不触达 base。
    const unknownAck = await facade.sendConversationCommandV4({
      ...WORKSPACE_B,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_b", config: { harness: { id: "unknown-harness-x" } } },
      }),
    });
    expect(unknownAck.status).toBe("failed");
    expect(unknownAck.reasonCode).toBe("fault.command.harnessNotFound");
    expect(unknownAck.message ?? "").toContain("unknown-harness-x");
    expect(spy.calledMethods).not.toContain("sendConversationCommandV4");
  });

  it("resolver.forWorkspace 返回 undefined（非 harness 工作区）→ 带 harness 的 createSession 也透传 base", async () => {
    const spy = createSpyBase();
    const sentinelAck: CommandAck = {
      commandId: "cmd_base",
      status: "accepted",
      revisionAtDecision: 0,
      result: { type: "createSession", sessionId: "sess_base" },
    };
    const base = {
      ...spy.base,
      sendConversationCommandV4: () => Promise.resolve(sentinelAck),
    } as unknown as IZCodeAgentService;
    const resolver: HarnessRuntimeResolver = {
      forWorkspace: () => undefined,
      forSession: () => undefined,
      isHarnessSession: () => false,
      queryAck: () => undefined,
      warmup: async () => undefined,
      hasWarmupSettled: () => true,
    };
    const facade = createHarnessRoutingFacade({ base, resolver, log: () => {} });
    openFacades.push(facade);
    const ack = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack).toBe(sentinelAck);
  });

  it("兼容形状（runtime + isHarnessSession）经 singleRuntimeResolver 照常工作", async () => {
    const stubRuntime: HarnessRuntime = {
      isHarnessSession: (sessionId) => sessionId === "sess_marked",
    } as never as HarnessRuntime;
    const resolver = singleRuntimeResolver(stubRuntime);
    expect(resolver.forWorkspace(WORKSPACE_A)).toBe(stubRuntime);
    expect(resolver.forSession("sess_anything")).toBe(stubRuntime);
    expect(resolver.isHarnessSession("sess_marked")).toBe(true);
    expect(resolver.isHarnessSession("sess_other")).toBe(false);
    expect(resolver.isHarnessSession(null)).toBe(false);
    // deps 兼容入口：runtime + isHarnessSession 不传 resolver 时同样包装。
    const spy = createSpyBase();
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: stubRuntime,
      isHarnessSession: (id) => id === "sess_marked",
      log: () => {},
    });
    openFacades.push(facade);
    const rowsAck = await facade.conversationRowsRangeV4({
      ...WORKSPACE_A,
      sessionId: "sess_other",
      beforeRowId: undefined,
      limit: 10,
    });
    // 非 harness 会话透传 base（spy 的 sentinel 返回值原样透出）。
    void rowsAck;
    expect(spy.calledMethods).toContain("conversationRowsRangeV4");
  });
});

describe("reload（阶段 2b-3 热生效）", () => {
  it("requiresRestart 两态：启动无文件 → reload 出现配置 → true；启动有文件 → false", async () => {
    // 启动时无文件：路由层未装配。
    const cold = assemblyOf();
    expect((await cold.load()).active).toBe(false);
    expect(cold.routeLayerInstalled()).toBe(false);
    expect(cold.getPool()).toBeUndefined();
    // 配置出现：reload 不建池（路由层不在，建了无路由方），requiresRestart 提示重启。
    const store = createHarnessConfigStore({ filePath: path.join(dataDir!, "agent-harness.json") });
    await store.write(ECHO_CONFIG);
    const coldReload = await cold.reload();
    expect(coldReload).toEqual({ active: false, requiresRestart: true });
    expect(cold.getPool()).toBeUndefined();
    await cold.dispose();

    // 启动时有文件：路由层装配，reload 热生效（requiresRestart:false）。
    const warm = assemblyOf();
    const warmLoaded = await warm.load();
    expect(warmLoaded.active).toBe(true);
    expect(warm.routeLayerInstalled()).toBe(true);
    expect(warm.getPool()).toBeDefined();
    await store.write({
      version: 1,
      harnesses: [...ECHO_CONFIG.harnesses, { id: "second", name: "Second", command: "/bin/echo" }],
    });
    const warmReload = await warm.reload();
    expect(warmReload.active).toBe(true);
    expect(warmReload.harnessCount).toBe(2);
    expect(warmReload.requiresRestart).toBe(false);
    // 配置删空：active 保持 true（路由层保留），没有任何 harness 可路由。
    await store.write({ version: 1, harnesses: [] });
    const emptyReload = await warm.reload();
    expect(emptyReload).toEqual({ active: true, harnessCount: 0, requiresRestart: false });
    // 文件删除：路由层仍保留（从有到无的语义）。
    await store.write(ECHO_CONFIG);
    await warm.reload();
    const { unlink } = await import("node:fs/promises");
    await unlink(path.join(dataDir!, "agent-harness.json"));
    const missingReload = await warm.reload();
    expect(missingReload).toEqual({ active: true, requiresRestart: false });
    await warm.dispose();
  });

  it("reload 换池的 resolveHarness：新配置可路由、被移除 id 回 harnessNotFound", async () => {
    const store = createHarnessConfigStore({ filePath: path.join(dataDir!, "agent-harness.json") });
    await store.write(ECHO_CONFIG);
    const assembly = assemblyOf();
    const loaded = await assembly.load();
    const spy = createSpyBase();
    const facade = loaded.wrapAgentService!(spy.base) as HarnessRoutingFacade;
    openFacades.push(facade);
    await store.write({
      version: 1,
      harnesses: [
        { id: "renamed", name: "Renamed", command: process.execPath, args: [echoAgentPath] },
      ],
    });
    const reloaded = await assembly.reload();
    expect(reloaded.requiresRestart).toBe(false);
    const workspaceRef = WORKSPACE_A;
    const oldAck = await facade.sendConversationCommandV4({
      ...workspaceRef,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(oldAck.status).toBe("failed");
    expect(oldAck.reasonCode).toBe("fault.command.harnessNotFound");
    const newAck = await facade.sendConversationCommandV4({
      ...workspaceRef,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "renamed" } } },
      }),
    });
    expect(newAck.status).toBe("accepted");
    // 子进程经 closeAll 回收（afterEach 的 openPools 只覆盖手工池；assembly.dispose
    // 覆盖 assembly 自己的池）。
    openPools.push(assembly.getPool()!);
  });
});

/**
 * 复审 N4：reload 对「配置变化 / 被禁用 / 被移除」的 harness 关闭各实例上的既有
 * 连接——旧参数进程不再为后续会话服务；被关连接上的在途 turn 以 error 收尾。
 * echo 子进程用唯一标记进 argv，pgrep -f 精确计数（不受并行测试干扰）。
 */
describe("reload 关闭受影响 harness 的连接（复审 N4）", () => {
  let markCounter = 0;
  let mark: string | undefined;

  beforeEach(() => {
    markCounter += 1;
    mark = `amark${markCounter}${Math.random().toString(36).slice(2, 8)}`;
  });

  async function echoProcessCount(poolMark: string): Promise<number> {
    return (await echoProcessPids(poolMark)).length;
  }

  /** pgrep 取该 mark 的进程 pid 列表（「连接没被重启」用 pid 集合对比判定）。 */
  async function echoProcessPids(poolMark: string): Promise<string[]> {
    try {
      // `$` 锚定行尾：mark 是本用例随机串，且 newMark 会换新随机串——无前缀包含。
      const { stdout } = await execFileAsync("pgrep", [
        "-f",
        `echo-agent\\.mjs --mark=${poolMark}$`,
      ]);
      return stdout.split("\n").filter((line) => line.trim() !== "");
    } catch (error) {
      if ((error as { code?: number }).code === 1) return [];
      throw error;
    }
  }

  function echoConfig(poolMark: string, extra: Record<string, unknown> = {}) {
    return {
      version: 1 as const,
      harnesses: [
        {
          id: "echo",
          name: "Echo",
          command: process.execPath,
          args: [echoAgentPath, `--mark=${poolMark}`],
          ...extra,
        },
      ],
    };
  }

  it("改 args 后 reload → 旧标记进程消失、新会话连新参数的进程", async () => {
    const configPath = path.join(dataDir!, "agent-harness.json");
    const store = createHarnessConfigStore({ filePath: configPath });
    await store.write(echoConfig(mark!));
    const assembly = assemblyOf();
    const loaded = await assembly.load();
    const facade = loaded.wrapAgentService!(createSpyBase().base) as HarnessRoutingFacade;
    openFacades.push(facade);
    openPools.push(assembly.getPool()!);
    const ack = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack.status).toBe("accepted");
    await vi.waitFor(async () => expect(await echoProcessCount(mark!)).toBe(1), {
      timeout: 20_000,
    });
    // upsert 修改 args 的等价形态：直接写新配置（--mark 换成独立新随机串）后 reload。
    const newMark = `n${Math.random().toString(36).slice(2, 10)}`;
    await store.write(echoConfig(newMark));
    await assembly.reload();
    // 旧参数的进程被关掉；新建会话连接的是新参数的进程。
    await vi.waitFor(async () => expect(await echoProcessCount(mark!)).toBe(0), {
      timeout: 20_000,
    });
    const ack2 = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack2.status).toBe("accepted");
    await vi.waitFor(async () => expect(await echoProcessCount(newMark)).toBe(1), {
      timeout: 20_000,
    });
    await vi.waitFor(async () => expect(await echoProcessCount(mark!)).toBe(0), {
      timeout: 20_000,
    });
  });

  it("只改 name（展示名）→ reload 不关闭连接：进程保留、既有会话照常可用", async () => {
    // name 是纯展示名，spawn 只用 command/args/env——改 name 不应该重启进程（会话创建后
    // 身份固定的既有约定不受 reload 影响）。
    const configPath = path.join(dataDir!, "agent-harness.json");
    const store = createHarnessConfigStore({ filePath: configPath });
    await store.write(echoConfig(mark!));
    const assembly = assemblyOf();
    const loaded = await assembly.load();
    const facade = loaded.wrapAgentService!(createSpyBase().base) as HarnessRoutingFacade;
    openFacades.push(facade);
    openPools.push(assembly.getPool()!);
    const ack = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack.status).toBe("accepted");
    await vi.waitFor(async () => expect(await echoProcessCount(mark!)).toBe(1), {
      timeout: 20_000,
    });
    // 只改 name（其余字段原样）→ reload。
    await store.write(echoConfig(mark!, { name: "Renamed-Echo" }));
    const reloaded = await assembly.reload();
    expect(reloaded.requiresRestart).toBe(false);
    // 进程没有被关闭（对比「改 args」用例里旧进程消失）：reload 前后是同一个 pid。
    // pid 对比（而非计数）才能区分「没关」与「关了立刻拉起新进程」。
    const pidsBefore = await echoProcessPids(mark!);
    expect(pidsBefore).toHaveLength(1);
    await vi.waitFor(async () => expect(await echoProcessPids(mark!)).toEqual(pidsBefore), {
      timeout: 20_000,
    });
    // 既有连接仍然可用：同 harness 再建会话照常 accepted。
    const ack2 = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack2.status).toBe("accepted");
    await vi.waitFor(async () => expect(await echoProcessPids(mark!)).toEqual(pidsBefore), {
      timeout: 20_000,
    });
  });

  it("禁用后既有会话 sendText 回 failed ACK（sessionRestoreFailed：harness 已删除，恢复不可重试）", async () => {
    const configPath = path.join(dataDir!, "agent-harness.json");
    const store = createHarnessConfigStore({ filePath: configPath });
    await store.write(echoConfig(mark!));
    const assembly = assemblyOf();
    const loaded = await assembly.load();
    const facade = loaded.wrapAgentService!(createSpyBase().base) as HarnessRoutingFacade;
    openFacades.push(facade);
    openPools.push(assembly.getPool()!);
    const ack = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    // 禁用 echo → reload 关连接。
    await store.write(echoConfig(mark!, { enabled: false }));
    await assembly.reload();
    await vi.waitFor(async () => expect(await echoProcessCount(mark!)).toBe(0), {
      timeout: 20_000,
    });
    // 既有会话再发消息：resolveHarness 已解析不到（禁用）→ failed ACK；「harness 已删除」
    // 归恢复失败类（提示新建任务，不误导成请重试）。
    const sendAck = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "sendText",
        payload: { text: "hello" },
        sessionId,
      }),
    });
    expect(sendAck.status).toBe("failed");
    expect(sendAck.reasonCode).toBe("fault.command.sessionRestoreFailed");
  });

  it("在途 turn 被关闭并以 error 收尾（与 harness 崩溃同路径）", async () => {
    const configPath = path.join(dataDir!, "agent-harness.json");
    const store = createHarnessConfigStore({ filePath: configPath });
    await store.write(echoConfig(mark!));
    const assembly = assemblyOf();
    const loaded = await assembly.load();
    const facade = loaded.wrapAgentService!(createSpyBase().base) as HarnessRoutingFacade;
    openFacades.push(facade);
    const pool = assembly.getPool()!;
    openPools.push(pool);
    const ack = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    // 快照从池实例的 runtime 读（facade 不暴露 getSnapshot；spy base 会兜底成假方法）。
    const snapshotOf = (): ReturnType<HarnessRuntime["getSnapshot"]> | undefined =>
      pool.workspaceInstances()[0]?.runtime.getSnapshot(sessionId);
    // 在途 turn：ECHO:SLOW 流式 ~10 秒，reload 在 turn 进行中关连接。
    const sendPromise = facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "sendText",
        payload: { text: "ECHO:SLOW" },
        sessionId,
      }),
    });
    await vi.waitFor(
      () => {
        const phase = snapshotOf()?.control.phase;
        if (phase !== "running" && phase !== "prewarming") throw new Error("turn not started");
      },
      { timeout: 20_000 },
    );
    const newMark = `n${Math.random().toString(36).slice(2, 10)}`;
    await store.write(echoConfig(newMark));
    await assembly.reload();
    // turn 以 error 收尾（与 harness 崩溃同路径）。lastError.code 是竞态：进程退出
    // 先 reject 在途 prompt（runPromptTurn 的既有 catch 路径 → promptFailed），晚于
    // onHarnessExit 时才是 exited——两者都是既有崩溃路径的合法收尾。
    await vi.waitFor(
      () => {
        const snapshot = snapshotOf();
        if (snapshot?.control.phase !== "error") throw new Error("turn not closed as error");
        const code = snapshot.control.lastError?.code ?? "";
        expect(["fault.harness.promptFailed", "fault.harness.exited"]).toContain(code);
      },
      { timeout: 20_000 },
    );
    // sendText 的 ACK 是立即的 inputAccepted（prompt 异步执行）；turn 失败由上面的
    // 快照断言（phase error）承载。
    const sendAck = await sendPromise;
    expect(sendAck.status).toBe("accepted");
    // 旧参数进程消失；新会话按新参数重建。
    await vi.waitFor(async () => expect(await echoProcessCount(mark!)).toBe(0), {
      timeout: 20_000,
    });
    const ack2 = await facade.sendConversationCommandV4({
      ...WORKSPACE_A,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_a", config: { harness: { id: "echo" } } },
      }),
    });
    expect(ack2.status).toBe("accepted");
    await vi.waitFor(async () => expect(await echoProcessCount(newMark)).toBe(1), {
      timeout: 20_000,
    });
  });
});

describe("停机清理只摘 harness 订阅", () => {
  it("assembly.dispose 不触发 base.disposeAll（信号处理路径原本不 dispose agent service）", async () => {
    await writeFile(path.join(dataDir!, "agent-harness.json"), JSON.stringify(ECHO_CONFIG));
    const assembly = assemblyOf();
    const loaded = await assembly.load();
    expect(loaded.active).toBe(true);
    let baseDisposeAll = 0;
    const spy = createSpyBase();
    const base = new Proxy(spy.base, {
      get(target, property) {
        if (property === "disposeAll") {
          return (): void => {
            baseDisposeAll += 1;
          };
        }
        return Reflect.get(target, property, target);
      },
    }) as unknown as IZCodeAgentService;
    const facade = loaded.wrapAgentService!(base) as HarnessRoutingFacade;
    openFacades.push(facade);
    await assembly.dispose();
    expect(baseDisposeAll).toBe(0);
  });
});
