// harness 任务索引打通 e2e：真实 createServerHostServices + assembly.wrapAgentService
// 钩子（ctx 携带 taskIndexRepo/syncer 延迟解引用）+ 真实 task adapter + 真实
// TaskIndexRepo + 回声 agent，验证任务行的全生命周期：创建（harness 身份落行）→
// turn 运行/终态（状态与 updatedAt、状态广播、手机端 ready 事件）→ 重命名 → 同
// workspace 的非 harness 任务走 base → 删除（行 tombstone + 持久化文件删除）→
// 重启后行仍在、冷会话可订阅、对账不把 harness ID 送 base。
// 注意：触发 @zcode/services（paths.ts 缓存 env）的 import 必须在 ZCODE_DATA_BASE_DIR
// 设置之后（动态 import 保证顺序，同 harnessHostAssembly.e2e.test.ts）。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CommandAck, CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import type { IZCodeAgentService, IZCodeTaskService, TaskIndexRepo } from "@zcode/services";
import type { ZCodeWorkspaceEvent } from "@zcode/shared";

vi.setConfig({ testTimeout: 120_000 });
const execFileAsync = promisify(execFile);

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

const dataBaseDir = await mkdtemp(path.join(tmpdir(), "zcode-harness-task-index-e2e-"));
process.env.ZCODE_DATA_BASE_DIR = dataBaseDir;

const { SocketProtocol } = await import("@zcode/rpc");
const { ChannelClient, ProxyChannel } = await import("@zcode/rpc");
const { createInMemorySocketPair } =
  await import("../../src/web-remote/webRemoteControlRelaySocket.js");
const { setupChannelServerOverSocket } = await import("../../src/http.js");
const {
  createServerHostServices,
  disposeServiceResourcesAndWait,
  TaskIndexRepo: Repo,
} = await import("@zcode/services/node");
const { IZCodeTaskService } = await import("@zcode/services");
const { createHarnessHostAssembly } =
  await import("../../src/agent-harness/harnessHostAssembly.js");
type HarnessHostAssembly =
  import("../../src/agent-harness/harnessHostAssembly.js").HarnessHostAssembly;

const SERVER_ID = "harness-task-index-e2e";
const CONFIG_PATH = path.join(dataBaseDir, "agent-harness.json");
const STORE_DIR = path.join(dataBaseDir, "agent-harness", "sessions");
const WORKSPACE = path.join(dataBaseDir, "workspace");
const STATE_FILE = path.join(dataBaseDir, "echo-state.txt");
const MARK_1 = `m1${Math.random().toString(36).slice(2, 8)}`;
const MARK_2 = `m2${Math.random().toString(36).slice(2, 8)}`;

async function echoProcessCount(poolMark: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("pgrep", ["-f", `echo-agent\\.mjs --mark=${poolMark}`]);
    return stdout.split("\n").filter((line) => line.trim() !== "").length;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return 0;
    throw error;
  }
}

async function writeHarnessConfig(poolMark: string): Promise<void> {
  await writeFile(
    CONFIG_PATH,
    `${JSON.stringify(
      {
        version: 1,
        harnesses: [
          {
            id: "echo",
            name: "Echo",
            command: process.execPath,
            args: [echoAgentPath, `--mark=${poolMark}`],
            env: { ECHO_STATE_FILE: STATE_FILE },
          },
        ],
      },
      null,
      2,
    )}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

function createAssembly(): HarnessHostAssembly {
  return createHarnessHostAssembly({
    configFilePath: CONFIG_PATH,
    storeDir: STORE_DIR,
    log: () => {},
  });
}

interface HostContext {
  services: Awaited<ReturnType<typeof createServerHostServices>>["services"];
  client: ChannelClient;
  agentService: IZCodeAgentService;
  taskService: IZCodeTaskService;
  spyCalls: { reconcile: string[]; baseCreateSessions: CommandEnvelope[] };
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
    clientId: "host_e2e",
    sessionId: args.sessionId ?? null,
    type: args.type,
    payload: args.payload,
    issuedAt: Date.now(),
  };
}

/**
 * 起一套真实 services + 进程内 socket 对 + 客户端。包装次序照生产语义：任务索引
 * 同步器（assembly.wrapAgentService 的返回值）在外、spy 紧贴 base——spy 记录的是
 * 穿过整条链真正落到 base 的调用；非 harness 路径的 createSession/readSession 由
 * spy 拦截（不拉 ZCode agent 子进程）。
 */
type AssemblyWrapAgentService = NonNullable<
  Awaited<ReturnType<HarnessHostAssembly["load"]>>["wrapAgentService"]
>;

async function startHost(routeWrap: AssemblyWrapAgentService): Promise<HostContext> {
  const spyCalls = { reconcile: [], baseCreateSessions: [] } as HostContext["spyCalls"];
  const { services } = await createServerHostServices({
    sourceServerId: SERVER_ID,
    zcodeBuiltinProviderConfigFilePath: path.join(dataBaseDir, "builtin-providers.json"),
    wrapAgentService: (base, ctx) => {
      const spied = new Proxy(base, {
        get(target, property) {
          if (property === "reconcileSessionsIndexV4") {
            // 不吞错（H2 观测面）：像真实 base 一样在无 ZCode runtime 时 reject——
            // 此前的 catch 会掩盖「已删 harness ID 透传 base」这条缺陷路径。
            return async (params: { sessionIds: string[] }) => {
              spyCalls.reconcile.push(params.sessionIds.join(","));
              return await (
                base as {
                  reconcileSessionsIndexV4: (p: typeof params) => Promise<{
                    sessions: unknown[];
                  }>;
                }
              ).reconcileSessionsIndexV4(params);
            };
          }
          if (property !== "sendConversationCommandV4" && property !== "readSession") {
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? (value as () => unknown).bind(target) : value;
          }
          if (property === "readSession") {
            return async (params: { sessionId: string }) => {
              if (params.sessionId.startsWith("sess_base_")) {
                // 非 harness 基线任务：回最小合法旧协议快照（session 无 harness）。
                // title 留空——与真实新建 CLI 会话一致（hasUserVisibleContent 为
                // false，upstream 不会为空白会话触发 sessions-index 对账）；测试环境
                // 没有 ZCode runtime，spy 现已不吞错，任何透传 base 的对账都会 reject。
                return {
                  protocol: { name: "zcode", version: 4 },
                  session: {
                    sessionId: params.sessionId,
                    workspace: {
                      workspacePath: WORKSPACE,
                      workspaceKey: WORKSPACE,
                    },
                    sessionKind: "interactive",
                    title: "",
                    mode: "build",
                    status: "idle",
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                  },
                  settings: {
                    model: { available: [] },
                    thoughtLevel: { enabled: false, available: [] },
                    mode: { current: "build" },
                  },
                  projection: {
                    sessionId: params.sessionId,
                    status: "idle",
                    mode: "build",
                    turnCount: 0,
                    totalTokenCount: 0,
                    contextUsed: 0,
                    contextWindow: 0,
                    pendingPermissions: [],
                    activeToolCalls: [],
                    backgroundJobs: [],
                  },
                  runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] },
                  messages: [],
                };
              }
              return (base as { readSession(p: typeof params): Promise<unknown> }).readSession(
                params,
              );
            };
          }
          return (params: { envelope: CommandEnvelope }) => {
            const envelope = params.envelope;
            if (envelope.type === "createSession") {
              const config = (
                envelope.payload as { config?: { harness?: { id?: string } } | undefined }
              ).config;
              if (config?.harness === undefined) {
                // 非 harness 基线任务：假 ACK，不拉 ZCode agent 子进程。
                spyCalls.baseCreateSessions.push(envelope);
                const ack: CommandAck = {
                  commandId: envelope.commandId,
                  status: "accepted",
                  revisionAtDecision: 0,
                  result: { type: "createSession", sessionId: `sess_base_${commandCounter}` },
                };
                return Promise.resolve(ack);
              }
            }
            return (
              base as {
                sendConversationCommandV4(p: typeof params): Promise<CommandAck>;
              }
            ).sendConversationCommandV4(params);
          };
        },
      });
      // 任务索引同步器（assembly）包 spy 之外；ctx 由 createLocalServices 传入。
      return routeWrap(spied as IZCodeAgentService, ctx);
    },
  });
  const { left, right } = createInMemorySocketPair();
  setupChannelServerOverSocket(left, services, "web-remote-replayable");
  const client = new ChannelClient(new SocketProtocol(right));
  const agentService = ProxyChannel.toService<IZCodeAgentService>(client.getChannel("zcode-agent"));
  // UI 顺序初始化（V4 握手）：host 侧 base 的 connection scope 需要它才放行命令。
  await agentService.helloConversationV4();
  await agentService.initializeConversationV4({
    kind: "clientHello",
    protocolVersion: 3,
    clientId: "host_e2e",
    clientKind: "web",
    appVersion: "test",
  });
  const taskService = services.get(IZCodeTaskService);
  return { services, client, agentService, taskService, spyCalls };
}

async function disposeHost(context: HostContext): Promise<void> {
  context.client.dispose();
  await disposeServiceResourcesAndWait(context.services);
}

let assembly: HarnessHostAssembly | undefined;
let host: HostContext | undefined;
let repo: TaskIndexRepo;
const rowTarget = (taskId: string) => ({
  workspacePath: WORKSPACE,
  taskId,
});

beforeAll(async () => {
  await mkdir(path.join(dataBaseDir, ".zcode", "v2"), { recursive: true });
  await writeFile(path.join(dataBaseDir, ".zcode", "v2", "credential-secret"), "x".repeat(40), {
    mode: 0o600,
  });
  await mkdir(WORKSPACE, { recursive: true });
  await writeHarnessConfig(MARK_1);
  repo = new Repo();
});

afterAll(async () => {
  repo.close();
  if (host !== undefined) await disposeHost(host);
  host = undefined;
  // 用例中途失败时的兜底：assembly（持池与子进程）也必须收尾，否则 echo 进程泄漏。
  await assembly?.dispose();
  assembly = undefined;
  await vi.waitFor(
    async () => {
      expect(await echoProcessCount(MARK_1)).toBe(0);
      expect(await echoProcessCount(MARK_2)).toBe(0);
    },
    { timeout: 20_000 },
  );
  await rm(dataBaseDir, { recursive: true, force: true });
});

describe("harness 任务索引打通（生产装配 → 任务行全生命周期）", () => {
  let harnessTaskId = "";
  let survivingTaskId = "";
  let baseTaskId = "";

  it("createTask(harness) 落行并广播；turn 运行/终态更新状态与 updatedAt；rename 生效；非 harness 走 base", async () => {
    assembly = createAssembly();
    const loaded = await assembly.load();
    expect(loaded.active).toBe(true);
    host = await startHost(loaded.wrapAgentService!);
    const ctx = host;

    // 侧栏事件流（真 task service 的 workspace 事件）。
    const events: ZCodeWorkspaceEvent[] = [];
    const disposable = ctx.taskService.onDynamicWorkspaceEvent(WORKSPACE)((event) => {
      events.push(event);
    });
    try {
      // 1) 创建 harness 任务：行存在、身份落行。
      const created = await ctx.taskService.createTask({
        workspacePath: WORKSPACE,
        v4Create: true,
        harness: { id: "echo" },
      } as never);
      harnessTaskId = created.taskId;
      const meta = await repo.getTaskMeta(rowTarget(harnessTaskId));
      expect(meta).not.toBeNull();
      expect(meta!.harness).toEqual({ id: "echo", name: "Echo" });
      expect(created.harness).toEqual({ id: "echo", name: "Echo" });
      expect(events.some((event) => event.type === "workspace_task_list_changed")).toBe(true);
      // createTask 全链路恰好两次 task_created：adapter 广播一次；任务索引同步器的
      // createSession ACK 路径也广播（Web 界面草稿首发直发 createSession、不经过 adapter，
      // 新任务进侧栏全靠它）。UI 对重复创建事件幂等。
      const createdEvents = events.filter(
        (event) =>
          event.type === "workspace_task_list_changed" &&
          (event as { reason?: string }).reason === "task_created",
      );
      expect(createdEvents).toHaveLength(2);

      // 2) 经 V4 通道发一条 ECHO:TOOL：终态后行 status=completed、updatedAt 前进，
      //    期间广播过 task_status_changed。
      const updatedAtBefore = meta!.updatedAt;
      const sendAck = await ctx.agentService.sendConversationCommandV4({
        workspacePath: WORKSPACE,
        envelope: envelopeOf({
          type: "sendText",
          payload: { text: "ECHO:TOOL" },
          sessionId: harnessTaskId,
        }),
      });
      expect(sendAck.status).toBe("accepted");
      // spawn + session/new + prompt 收口需要数秒；终态写行由 listener 异步落库。
      await vi.waitFor(
        async () => {
          const after = await repo.getTaskMeta(rowTarget(harnessTaskId));
          expect(after).toMatchObject({ status: "completed" });
          expect(after!.updatedAt).toBeGreaterThan(updatedAtBefore);
        },
        { timeout: 30_000 },
      );
      const reasons = events
        .filter((event) => event.type === "workspace_task_list_changed")
        .map((event) => (event as { reason: string }).reason);
      expect(reasons).toContain("task_status_changed");

      // 3) 重命名：行标题更新。
      await ctx.taskService.renameTask({
        taskId: harnessTaskId,
        workspacePath: WORKSPACE,
        title: "手动改名",
      } as never);
      await vi.waitFor(
        async () => {
          expect(await repo.getTaskMeta(rowTarget(harnessTaskId))).toMatchObject({
            title: "手动改名",
          });
        },
        { timeout: 15_000 },
      );

      // 4) 同 workspace 再创建一个不带 harness 的任务：走 base（spy 假 ACK），
      //    任务索引同步器不拦它。
      const baseTask = await ctx.taskService.createTask({
        workspacePath: WORKSPACE,
        v4Create: true,
      } as never);
      baseTaskId = baseTask.taskId;
      expect(baseTaskId.startsWith("sess_base_")).toBe(true);
      expect(ctx.spyCalls.baseCreateSessions).toHaveLength(1);
      expect(
        (ctx.spyCalls.baseCreateSessions[0]!.payload as { config?: { harness?: unknown } }).config
          ?.harness,
      ).toBeUndefined();
      expect(await repo.getTaskMeta(rowTarget(baseTaskId))).toBeNull();

      // 5) 留一个 harness 任务给重启用例（不删除）。
      const surviving = await ctx.taskService.createTask({
        workspacePath: WORKSPACE,
        v4Create: true,
        harness: { id: "echo" },
      } as never);
      survivingTaskId = surviving.taskId;
      expect(await repo.getTaskMeta(rowTarget(survivingTaskId))).not.toBeNull();

      // 6) 删除 harness 任务：行 tombstone + 持久化文件删除。
      const storeFile = path.join(STORE_DIR, `${harnessTaskId}.jsonl`);
      await expect(stat(storeFile)).resolves.toBeTruthy();
      await ctx.taskService.deleteTask({
        taskId: harnessTaskId,
        workspacePath: WORKSPACE,
      } as never);
      await vi.waitFor(
        async () => {
          expect(await repo.getTaskMeta(rowTarget(harnessTaskId))).toBeNull();
          await expect(stat(storeFile)).rejects.toMatchObject({ code: "ENOENT" });
        },
        { timeout: 15_000 },
      );
    } finally {
      disposable.dispose();
    }
  });

  it("重启（同一数据目录）：任务行仍在、冷任务可改名/直发并收帧（M1）、对账不送 base", async () => {
    await disposeHost(host!);
    host = undefined;
    await assembly!.dispose();
    assembly = undefined;
    await vi.waitFor(async () => expect(await echoProcessCount(MARK_1)).toBe(0));

    await writeHarnessConfig(MARK_2);
    assembly = createAssembly();
    const loaded = await assembly.load();
    expect(loaded.active).toBe(true);
    host = await startHost(loaded.wrapAgentService!);
    const ctx = host;

    // 行仍在（sqlite 持久行跨重启）且身份保留。
    const meta = await repo.getTaskMeta(rowTarget(survivingTaskId));
    expect(meta).not.toBeNull();
    expect(meta!.harness).toEqual({ id: "echo", name: "Echo" });

    // M1：重启后对未打开过的冷任务 rename（此前回 fault.command.sessionNotFound）。
    // 命令链冷加载 → 投影 custom 标题 → 任务行标题更新。
    await ctx.taskService.renameTask({
      taskId: survivingTaskId,
      workspacePath: WORKSPACE,
      title: "冷改名",
    } as never);
    await vi.waitFor(
      async () => {
        expect(await repo.getTaskMeta(rowTarget(survivingTaskId))).toMatchObject({
          title: "冷改名",
        });
      },
      { timeout: 15_000 },
    );

    // M1：sendText 到未打开过的冷任务 → 连接重建（session/load）→ 收帧、turn 完成。
    const frames: Array<{ frame: { payload: { kind: string } } }> = [];
    const framesDisposable = ctx.agentService.onDynamicConversationFrame({
      workspacePath: WORKSPACE,
    })((frame) => {
      frames.push(frame as { frame: { payload: { kind: string } } });
    });
    try {
      const { ack } = await ctx.agentService.subscribeConversationV4({
        workspacePath: WORKSPACE,
        sessionId: survivingTaskId,
      });
      expect(ack.mode).toBe("snapshot");
      const updatedAtBefore = (await repo.getTaskMeta(rowTarget(survivingTaskId)))!.updatedAt;
      const sendAck = await ctx.agentService.sendConversationCommandV4({
        workspacePath: WORKSPACE,
        envelope: envelopeOf({
          type: "sendText",
          payload: { text: "ECHO:TOOL" },
          sessionId: survivingTaskId,
        }),
      });
      expect(sendAck.status).toBe("accepted");
      await vi.waitFor(
        async () => {
          const after = await repo.getTaskMeta(rowTarget(survivingTaskId));
          expect(after).toMatchObject({ status: "completed" });
          expect(after!.updatedAt).toBeGreaterThan(updatedAtBefore);
        },
        { timeout: 30_000 },
      );
      // 收帧：订阅快照帧 + turn 的增量帧都到达。
      await vi.waitFor(
        () => {
          const kinds = frames.map((frame) => frame.frame.payload.kind);
          if (!kinds.includes("snapshot")) throw new Error("no snapshot frame");
          if (!kinds.includes("deltas")) throw new Error("no deltas frame");
        },
        { timeout: 15_000 },
      );
    } finally {
      framesDisposable.dispose();
    }

    // 对账带 harness ID + 一个未知 CLI ID：spy 收到的只有未知 ID（facade 剔除
    // harness）；spy 不再吞错——测试环境无 ZCode runtime，透传 base 的对账 reject
    // （H2 修复要拦的正是这类透传）。
    await expect(
      ctx.agentService.reconcileSessionsIndexV4!({
        workspacePath: WORKSPACE,
        sessionIds: [survivingTaskId, "sess_unknown_cli"],
      }),
    ).rejects.toThrow(/runtime is not running/u);
    expect(ctx.spyCalls.reconcile).toEqual(["sess_unknown_cli"]);

    await disposeHost(ctx);
    host = undefined;
    await assembly!.dispose();
    assembly = undefined;
    await vi.waitFor(async () => expect(await echoProcessCount(MARK_2)).toBe(0));
  });

  it("纯 harness 工作区删除未打开过的冷任务不抛错：行与文件都消失（H1/H2）", async () => {
    // 全新 host（与生产一致：测试环境无 ZCode runtime = 纯 harness 工作区语义）。
    assembly = createAssembly();
    const loaded = await assembly.load();
    expect(loaded.active).toBe(true);
    host = await startHost(loaded.wrapAgentService!);
    const ctx = host;
    const created = await ctx.taskService.createTask({
      workspacePath: WORKSPACE,
      v4Create: true,
      harness: { id: "echo" },
    } as never);
    const coldTaskId = created.taskId;
    expect(await repo.getTaskMeta(rowTarget(coldTaskId))).not.toBeNull();
    const storeFile = path.join(STORE_DIR, `${coldTaskId}.jsonl`);
    await expect(stat(storeFile)).resolves.toBeTruthy();
    const reconcileBefore = ctx.spyCalls.reconcile.length;
    // 冷任务直接删除（不经订阅/打开）：不抛错。此前 refresh 的对账会把已删 ID
    // 透传 base（无 runtime 抛错），spy 的 catch 掩盖了这条路径（H2）。
    await expect(
      ctx.taskService.deleteTask({ taskId: coldTaskId, workspacePath: WORKSPACE } as never),
    ).resolves.toBeUndefined();
    await vi.waitFor(
      async () => {
        expect(await repo.getTaskMeta(rowTarget(coldTaskId))).toBeNull();
        await expect(stat(storeFile)).rejects.toMatchObject({ code: "ENOENT" });
      },
      { timeout: 15_000 },
    );
    // 已删 ID 未透传 base（同步器对账拦截）：spy 从未见过它。
    expect(
      ctx.spyCalls.reconcile.slice(reconcileBefore).some((entry) => entry.includes(coldTaskId)),
    ).toBe(false);
    await disposeHost(ctx);
    host = undefined;
    await assembly!.dispose();
    assembly = undefined;
  });

  it("复审 N1：创建任务但无界面订阅 → 满空闲后子进程退出；删除任务后空实例被回收", async () => {
    const { startHarnessIdleReclaimer } =
      await import("../../src/agent-harness/harnessIdleReclaimer.js");
    const logs: string[] = [];
    // 带 log 收集的装配（「registered」日志在 attachListener 之后发出，作为同步点）。
    assembly = createHarnessHostAssembly({
      configFilePath: CONFIG_PATH,
      storeDir: STORE_DIR,
      log: (message) => logs.push(message),
    });
    const loaded = await assembly.load();
    expect(loaded.active).toBe(true);
    host = await startHost(loaded.wrapAgentService!);
    const ctx = host;
    const pool = assembly.getPool()!;
    expect(pool).toBeDefined();
    // 创建任务（任务索引同步器登记、挂内部 listener），不开任何界面订阅。
    const created = await ctx.taskService.createTask({
      workspacePath: WORKSPACE,
      v4Create: true,
      harness: { id: "echo" },
    } as never);
    const taskId = created.taskId;
    await vi.waitFor(() => {
      if (!logs.some((entry) => entry.includes(`registered ${taskId}`))) {
        throw new Error("task index listener not attached yet");
      }
    });
    // 修复后的核心观测：内部 listener 不计入活动订阅（还原实验里这里是 1，
    // 实例永不空闲、子进程永不退出）。
    expect(pool.workspaceInstances()[0]!.runtime.activity().activeSubscriptions).toBe(0);
    const reclaim = startHarnessIdleReclaimer({
      pool,
      options: { idleMs: 300, intervalMs: 50 },
      log: (message) => logs.push(message),
    });
    try {
      // 满空闲窗口后：连接被关（echo 子进程退出），实例保留（会话表与持久化不动）。
      // pgrep 归零早于 closeAll 完全收尾打日志——日志与进程计数一起在 waitFor 里等。
      await vi.waitFor(
        async () => {
          expect(await echoProcessCount(MARK_2)).toBe(0);
          expect(logs.join("\n")).toContain("closed idle connections");
        },
        { timeout: 20_000 },
      );
      expect(pool.activeWorkspaceCount()).toBe(1);
      // 删除任务 → 该实例的会话计数归零（此前的任务索引 listener 也已随删除摘除）。
      // 注：本 e2e 的 storeDir 还有其它用例留下的冷会话（实例的预热集合非空），
      // 按「有冷会话的工作区实例保留」语义实例不会被 releaseIfEmpty——空实例回收
      // 语义由 harnessIdleReclaimer.test 的干净 storeDir 端到端用例锁定。
      await ctx.taskService.deleteTask({ taskId, workspacePath: WORKSPACE } as never);
      await vi.waitFor(
        () => {
          const activity = pool.workspaceInstances()[0]?.runtime.activity();
          expect(activity?.activeSessions).toBe(0);
          expect(activity?.activeSubscriptions).toBe(0);
        },
        { timeout: 20_000 },
      );
    } finally {
      reclaim.dispose();
    }
    await disposeHost(ctx);
    host = undefined;
    await assembly.dispose();
    assembly = undefined;
  });
});
