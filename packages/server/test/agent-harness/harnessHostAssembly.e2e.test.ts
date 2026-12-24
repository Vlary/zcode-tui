// harnessHostAssembly e2e：真实 createServerHostServices + assembly.wrapAgentService
// 钩子 + 进程内 socket 对 + ChannelClient，验证生产装配闭环——多工作区路由、重启后
// 冷会话识别/回看/对账不误标、未配置零介入、配置损坏启动失败、无残留子进程。
// 注意：触发 @zcode/services（paths.ts 缓存 env）的 import 必须在 ZCODE_DATA_BASE_DIR
// 设置之后（动态 import 保证顺序，同 harnessRoutingFacade.e2e.test.ts）。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  CommandAck,
  CommandEnvelope,
  ConversationTopicWireFrame,
  SessionsIndexReconcileResult,
} from "@zcode/shared/zcode-protocol-v4";
import { applyConversationDelta } from "@zcode/shared/zcode-protocol-v4";
import type { IZCodeAgentService } from "@zcode/services";

vi.setConfig({ testTimeout: 90_000 });
const execFileAsync = promisify(execFile);

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

const dataBaseDir = await mkdtemp(path.join(tmpdir(), "zcode-harness-host-e2e-"));
process.env.ZCODE_DATA_BASE_DIR = dataBaseDir;

const { SocketProtocol } = await import("@zcode/rpc");
const { ChannelClient, ProxyChannel } = await import("@zcode/rpc");
const { createInMemorySocketPair } =
  await import("../../src/web-remote/webRemoteControlRelaySocket.js");
const { setupChannelServerOverSocket } = await import("../../src/http.js");
const { createServerHostServices, disposeServiceResourcesAndWait } =
  await import("@zcode/services/node");
const { createHarnessHostAssembly } =
  await import("../../src/agent-harness/harnessHostAssembly.js");
type HarnessHostAssembly =
  import("../../src/agent-harness/harnessHostAssembly.js").HarnessHostAssembly;
// 以 service 对象身份为键的进程内登记表（生产入口的取用方式：服务标识在主入口，登记表在 node 入口）。
const { IZCodeAgentService: AgentServiceId, ZCODE_AGENT_SERVICE_UNWRAP } =
  await import("@zcode/services");
const {
  getInProcessZCodeAgentIdleRuntimeReclaimer,
  getInProcessZCodeAgentSubscriptionRouteJanitor,
} = await import("@zcode/services/node");

const SERVER_ID = "harness-host-e2e-server";
const CONFIG_PATH = path.join(dataBaseDir, "agent-harness.json");
const STORE_DIR = path.join(dataBaseDir, "agent-harness", "sessions");
const WORKSPACE_A = path.join(dataBaseDir, "workspace-a");
const WORKSPACE_B = path.join(dataBaseDir, "workspace-b");
const WORKSPACE = (dir: string) => ({ workspacePath: dir });
const STATE_FILE = path.join(dataBaseDir, "echo-state.txt");

const MARK_1 = `m1${Math.random().toString(36).slice(2, 8)}`;
const MARK_2 = `m2${Math.random().toString(36).slice(2, 8)}`;

/** pgrep -f 唯一标记的 echo-agent 进程数（exit code 1 = 无匹配 = 0）。 */
async function echoProcessCount(poolMark: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("pgrep", ["-f", `echo-agent\\.mjs --mark=${poolMark}`]);
    return stdout.split("\n").filter((line) => line.trim() !== "").length;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return 0;
    throw error;
  }
}

/** 写 harness 配置：echo agent，跨进程状态文件 + 进程标记（pgrep 计数用）。 */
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
  /** 测试 spy 观测面（钩子里捕获；未配置用例的透传与重启用例的对账观测）。 */
  spyCalls: { reconcile: string[]; commands: CommandEnvelope[] };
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
 * 起一套 services + 进程内 socket 对 + 客户端。wrapAgentService 的组装顺序照生产
 * 语义：facade（routeWrap）包在 spy 之外、spy 紧贴 base——spy 记录的是 facade 剔除
 * harness ID 之后真正落到 base 的调用：
 * - reconcile spy 记录 base 实际收到的 sessionIds（facade 剔除 harness ID 之后的
 *   remaining）；
 * - command spy 记录 base 实际收到的 createSession（未配置场景的透传观测）；
 *   interceptAll=true 时 createSession 不转发（回假 ACK，不拉 ZCode agent 子进程）。
 * 未配置场景不传 routeWrap（等价于生产不传 assembly 钩子：spy 直接作为最外层）。
 */
async function startHost(
  options: {
    interceptAll?: boolean;
    routeWrap?: (base: IZCodeAgentService) => IZCodeAgentService;
    /** 生产形态：不夹观测层，routeWrap 直接包 base（用于只盯「路由层自己声明解包」的用例）。 */
    noSpy?: boolean;
  } = {},
): Promise<HostContext> {
  const spyCalls = { reconcile: [], commands: [] } as HostContext["spyCalls"];
  const interceptAll = options.interceptAll === true;
  const { services } = await createServerHostServices({
    sourceServerId: SERVER_ID,
    zcodeBuiltinProviderConfigFilePath: path.join(dataBaseDir, "builtin-providers.json"),
    wrapAgentService: (base) => {
      if (options.noSpy) {
        return options.routeWrap !== undefined ? options.routeWrap(base) : base;
      }
      const spied = new Proxy(base, {
        get(target, property) {
          // 包装层约定：对解包 symbol 声明自己的内层，以对象身份为键的登记表才能透过本层查到 base。
          // 注意：这一行让默认夹具「路由层 → 观测层 → base」不能独立证明路由层自己声明了解包
          // （路由层不声明时读取会透传到本层）——那一环由 noSpy 的生产形态用例保护。
          if (property === ZCODE_AGENT_SERVICE_UNWRAP) return target;
          if (property === "reconcileSessionsIndexV4") {
            return async (params: {
              sessionIds: string[];
            }): Promise<SessionsIndexReconcileResult> => {
              spyCalls.reconcile.push(params.sessionIds.join(","));
              try {
                const result = await (
                  base as {
                    reconcileSessionsIndexV4?: (
                      p: typeof params,
                    ) => Promise<SessionsIndexReconcileResult>;
                  }
                ).reconcileSessionsIndexV4?.(params);
                return result ?? { sessions: [] };
              } catch {
                // 测试环境没有 ZCode agent runtime（provider 配置不可用/无 CLI）：
                // base 的对账结果不参与断言，回空表即可。
                return { sessions: [] };
              }
            };
          }
          if (property !== "sendConversationCommandV4") {
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? (value as () => unknown).bind(target) : value;
          }
          return (params: { envelope: CommandEnvelope }) => {
            const envelope = params.envelope;
            if (interceptAll && envelope.type === "createSession") {
              spyCalls.commands.push(envelope);
              const ack: CommandAck = {
                commandId: envelope.commandId,
                status: "accepted",
                revisionAtDecision: 0,
                result: { type: "createSession", sessionId: `sess_passthrough_${commandCounter}` },
              };
              return Promise.resolve(ack);
            }
            return (
              base as {
                sendConversationCommandV4(p: typeof params): Promise<CommandAck>;
              }
            ).sendConversationCommandV4(params);
          };
        },
      });
      const spyService = spied as IZCodeAgentService;
      // facade（assembly.wrapAgentService）包 spy 之外；未配置时不包（透传世界）。
      return options.routeWrap !== undefined ? options.routeWrap(spyService) : spyService;
    },
  });
  const { left, right } = createInMemorySocketPair();
  setupChannelServerOverSocket(left, services, "web-remote-replayable");
  const client = new ChannelClient(new SocketProtocol(right));
  const agentService = ProxyChannel.toService<IZCodeAgentService>(client.getChannel("zcode-agent"));
  return { services, client, agentService, spyCalls };
}

async function disposeHost(context: HostContext): Promise<void> {
  context.client.dispose();
  await disposeServiceResourcesAndWait(context.services);
}

/** UI 顺序初始化 + 帧收集器。 */
async function initializeClient(agentService: IZCodeAgentService): Promise<void> {
  await agentService.helloConversationV4();
  await agentService.initializeConversationV4({
    kind: "clientHello",
    protocolVersion: 3,
    clientId: "host_e2e",
    clientKind: "web",
    appVersion: "test",
  });
}

function frameCollector(
  agentService: IZCodeAgentService,
  workspace: { workspacePath: string },
): { frames: ConversationTopicWireFrame[]; dispose(): void } {
  const frames: ConversationTopicWireFrame[] = [];
  const disposable = agentService.onDynamicConversationFrame(workspace)((frame) => {
    frames.push(frame as ConversationTopicWireFrame);
  });
  return { frames, dispose: disposable.dispose };
}

async function waitForTextInFrames(
  frames: ConversationTopicWireFrame[],
  sessionId: string,
  needle: string,
): Promise<void> {
  await vi.waitFor(() => {
    const first = frames[0];
    if (first === undefined || first.frame.payload.kind !== "snapshot") {
      throw new Error("first frame is not a snapshot");
    }
    let reduced = first.frame.payload.snapshot;
    for (const frame of frames.slice(1)) {
      if (frame.frame.payload.kind !== "deltas") continue;
      reduced = frame.frame.payload.deltas.reduce(applyConversationDelta, reduced);
    }
    const text = reduced.rows.window
      .filter((row) => row.kind === "assistantText")
      .map((row) => (row as { text?: string }).text ?? "")
      .join("");
    if (!text.includes(needle)) throw new Error(`no "${needle}" in frames yet`);
  });
}

let assembly: HarnessHostAssembly | undefined;
let host: HostContext | undefined;
const sessionIds = { workspaceA: "", workspaceB: "" };

beforeAll(async () => {
  // v4.0.0 起需要托管凭据密钥（无头环境无 Secret Service），同 2a e2e 预置。
  await mkdir(path.join(dataBaseDir, ".zcode", "v2"), { recursive: true });
  await writeFile(path.join(dataBaseDir, ".zcode", "v2", "credential-secret"), "x".repeat(40), {
    mode: 0o600,
  });
  await mkdir(WORKSPACE_A, { recursive: true });
  await mkdir(WORKSPACE_B, { recursive: true });

  await writeHarnessConfig(MARK_1);
  assembly = createAssembly();
  const loaded = await assembly.load();
  expect(loaded.active).toBe(true);
  expect(loaded.harnessCount).toBe(1);
  expect(loaded.wrapAgentService).toBeTypeOf("function");
  host = await startHost({ routeWrap: loaded.wrapAgentService });
  await initializeClient(host.agentService);
});

afterAll(async () => {
  if (host !== undefined) await disposeHost(host);
  host = undefined;
  // 全部 echo-agent 子进程被回收（mark1/mark2 两个标记都清零）。
  await vi.waitFor(
    async () => {
      expect(await echoProcessCount(MARK_1)).toBe(0);
      expect(await echoProcessCount(MARK_2)).toBe(0);
    },
    { timeout: 20_000 },
  );
  await rm(dataBaseDir, { recursive: true, force: true });
});

describe("harness 生产装配闭环（assembly → services → V4 通道）", () => {
  it("包装后的 agent service 可解开：空闲回收器与连接路由清理器经包装层查得到 base 的登记项", () => {
    // 回归形态：配置了 harness 后入口拿到的是路由层包装，以对象身份为键的 WeakMap 查不到，
    // ZCode agent 的空闲回收与连接关闭后的路由清理静默失效（现网日志 no in-process reclaimer）。
    // 本夹具是「路由层 → 观测层 → base」，盯的是登记表查询侧的逐层解包；路由层自己那一环见下一条。
    const wrapped = host!.services.getOptional(AgentServiceId);
    expect(wrapped).toBeDefined();
    expect(getInProcessZCodeAgentIdleRuntimeReclaimer(wrapped!)).toBeDefined();
    expect(getInProcessZCodeAgentSubscriptionRouteJanitor(wrapped!)).toBeDefined();
    // 观测层夹在路由层与 base 之间、且对 symbol 声明了内层：单独取观测层也能查到，
    // 说明上面两条成立不依赖「路由层自己声明」——那一环由下一条用例保护。
    const observed = (wrapped as unknown as { [ZCODE_AGENT_SERVICE_UNWRAP]?: IZCodeAgentService })[
      ZCODE_AGENT_SERVICE_UNWRAP
    ];
    expect(observed).toBeDefined();
    expect(getInProcessZCodeAgentIdleRuntimeReclaimer(observed!)).toBeDefined();
  });

  it("生产形态（路由层直接包 base，中间没有别的层）：登记表靠路由层自己的解包声明才查得到", async () => {
    // 用独立的 assembly：wrapAgentService 是闭包，每次调用都会改写它内部记录的路由层与任务索引
    // 同步器——复用主 assembly 会让后面的重启/停机用例拿到被改写过的状态。
    const standalone = createAssembly();
    const standaloneLoaded = await standalone.load();
    const productionHost = await startHost({
      routeWrap: standaloneLoaded.wrapAgentService,
      noSpy: true,
    });
    try {
      const wrapped = productionHost.services.getOptional(AgentServiceId);
      expect(wrapped).toBeDefined();
      // 撤掉路由层 get trap 里对 ZCODE_AGENT_SERVICE_UNWRAP 的分支，下面两条立即失败：
      // 路由层对 symbol 走 Reflect.get 落到 base 上的 undefined，解包停在路由层。
      expect(getInProcessZCodeAgentIdleRuntimeReclaimer(wrapped!)).toBeDefined();
      expect(getInProcessZCodeAgentSubscriptionRouteJanitor(wrapped!)).toBeDefined();
    } finally {
      await disposeHost(productionHost);
      await standalone.dispose();
    }
  });

  it("工作区 A 与 B 各建一个 harness 会话：各自订阅、发消息、收帧；两实例两子进程", async () => {
    const ctx = host!;
    for (const [workspaceDir, slot, text] of [
      [WORKSPACE_A, "workspaceA", "POOL-A 回显"],
      [WORKSPACE_B, "workspaceB", "POOL-B 回显"],
    ] as const) {
      const collector = frameCollector(ctx.agentService, WORKSPACE(workspaceDir));
      try {
        const createAck = await ctx.agentService.sendConversationCommandV4({
          ...WORKSPACE(workspaceDir),
          envelope: envelopeOf({
            type: "createSession",
            payload: { workspaceId: `ws_${slot}`, config: { harness: { id: "echo" } } },
          }),
        });
        expect(createAck.status).toBe("accepted");
        const sessionId = (createAck.result as { sessionId: string }).sessionId;
        sessionIds[slot] = sessionId;
        const { ack } = await ctx.agentService.subscribeConversationV4({
          ...WORKSPACE(workspaceDir),
          sessionId,
        });
        expect(ack.mode).toBe("snapshot");
        await vi.waitFor(() => expect(collector.frames.length).toBeGreaterThanOrEqual(1));
        const sendAck = await ctx.agentService.sendConversationCommandV4({
          ...WORKSPACE(workspaceDir),
          envelope: envelopeOf({ type: "sendText", payload: { text }, sessionId }),
        });
        expect(sendAck.status).toBe("accepted");
        await waitForTextInFrames(collector.frames, sessionId, text);
      } finally {
        collector.dispose();
      }
    }
    // 两个工作区两个实例、两个 harness 子进程（唯一标记精确计数）。
    expect(sessionIds.workspaceA).not.toBe(sessionIds.workspaceB);
    await vi.waitFor(async () => expect(await echoProcessCount(MARK_1)).toBe(2));
    // 删除工作区 A 的会话（重启后应彻底消失，B 保留可回看）。
    const deleteAck = await ctx.agentService.sendConversationCommandV4({
      ...WORKSPACE(WORKSPACE_A),
      envelope: envelopeOf({
        type: "deleteSession",
        payload: {},
        sessionId: sessionIds.workspaceA,
      }),
    });
    expect(deleteAck.status).toBe("accepted");
  });

  it("重启（同一数据目录）：冷会话可识别/订阅回看/对账不误标；子进程按需且只有一个", async () => {
    // 停机：services 收尾 + assembly.dispose（关掉全部 harness 子进程）。
    await disposeHost(host!);
    host = undefined;
    await assembly!.dispose();
    assembly = undefined;
    await vi.waitFor(async () => expect(await echoProcessCount(MARK_1)).toBe(0));

    // 重启：同一数据目录（配置重写为 mark2 以区分新旧子进程）。
    await writeHarnessConfig(MARK_2);
    assembly = createAssembly();
    const loaded = await assembly.load();
    expect(loaded.active).toBe(true);
    host = await startHost({ routeWrap: loaded.wrapAgentService });
    const ctx = host!;
    await initializeClient(ctx.agentService);

    // 对账：B（冷会话）被 facade 剔除不送 base；A（已删除）不存在了，被送 base
    // （spy 记录的正是 facade 剔除后的 remaining）。
    const reconcile = await ctx.agentService.reconcileSessionsIndexV4!({
      ...WORKSPACE(WORKSPACE_B),
      sessionIds: [sessionIds.workspaceB, sessionIds.workspaceA],
    });
    void reconcile;
    expect(ctx.spyCalls.reconcile).toEqual([sessionIds.workspaceA]);

    // 回看历史：订阅 B → 快照帧含重启前的回显文本；不拉任何子进程（冷读路径）。
    const collector = frameCollector(ctx.agentService, WORKSPACE(WORKSPACE_B));
    try {
      const { ack } = await ctx.agentService.subscribeConversationV4({
        ...WORKSPACE(WORKSPACE_B),
        sessionId: sessionIds.workspaceB,
      });
      expect(ack.mode).toBe("snapshot");
      await vi.waitFor(() => expect(collector.frames.length).toBeGreaterThanOrEqual(1));
      expect(await echoProcessCount(MARK_2)).toBe(0);

      // 按需恢复：sendText 经 session/load 重建连接——只有一个子进程被重新拉起。
      const sendAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE(WORKSPACE_B),
        envelope: envelopeOf({
          type: "sendText",
          payload: { text: "重启后的回显" },
          sessionId: sessionIds.workspaceB,
        }),
      });
      expect(sendAck.status).toBe("accepted");
      await vi.waitFor(async () => expect(await echoProcessCount(MARK_2)).toBe(1));
      await waitForTextInFrames(collector.frames, sessionIds.workspaceB, "重启后的回显");
    } finally {
      collector.dispose();
    }
    await disposeHost(ctx);
    host = undefined;
    await assembly!.dispose();
    assembly = undefined;
    await vi.waitFor(async () => expect(await echoProcessCount(MARK_2)).toBe(0));
  });

  it("未配置：load 返回 active:false + wrapAgentService undefined；带 harness 的 createSession 直达 base 层", async () => {
    // 数据目录无配置文件（删除激活用例写入的）。
    await unlink(CONFIG_PATH);
    const idleAssembly = createAssembly();
    const loaded = await idleAssembly.load();
    expect(loaded).toEqual({ active: false });
    expect(loaded.wrapAgentService).toBeUndefined();
    // 生产此时不会传 wrapAgentService；测试用 spy 钩子观测「没有 facade 时带
    // harness 的命令直达 base 层」（interceptAll 拦截，不拉 ZCode agent 子进程）。
    const unconfiguredHost = await startHost({ interceptAll: true });
    try {
      await initializeClient(unconfiguredHost.agentService);
      const ack = await unconfiguredHost.agentService.sendConversationCommandV4({
        ...WORKSPACE(WORKSPACE_A),
        envelope: envelopeOf({
          type: "createSession",
          payload: { workspaceId: "ws_x", config: { harness: { id: "echo" } } },
        }),
      });
      // ACK 来自 spy（拦截层）——证明命令穿过了整个装配链落到 base，而不是被
      // harness 运行时接住（后者会回 harness 命令层的 ACK 并拉起 echo 子进程）。
      expect(ack.status).toBe("accepted");
      expect(unconfiguredHost.spyCalls.commands).toHaveLength(1);
      expect(unconfiguredHost.spyCalls.commands[0]!.type).toBe("createSession");
      expect(await echoProcessCount(MARK_1)).toBe(0);
      expect(await echoProcessCount(MARK_2)).toBe(0);
    } finally {
      await disposeHost(unconfiguredHost);
    }
    await idleAssembly.dispose();
  });

  it("配置损坏：load reject，消息含路径与原因、不含文件内容", async () => {
    await writeFile(
      CONFIG_PATH,
      `{ "version": 1, "harnesses": [{ "id": "x", "command": "y", "env": { "T": "PLACEHOLDER-SECRET" } } }`,
      "utf8",
    );
    const error = await createAssembly()
      .load()
      .then(
        () => undefined,
        (e: unknown) => e as Error,
      );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain(CONFIG_PATH);
    expect(error!.message).toContain("invalid harness config JSON");
    expect(error!.message).not.toContain("PLACEHOLDER-SECRET");
  });
});
