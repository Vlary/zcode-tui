// harnessRoutingFacade e2e：真实 createServerHostServices + wrapAgentService 钩子 +
// setupChannelServerOverSocket（进程内 socket 对）+ ChannelClient，照 UI 顺序
// hello → initialize → subscribe → onDynamicConversationFrame 验证 harness 会话全链路。
// 注意：触发 @zcode/services（paths.ts 缓存 env）的 import 必须在 ZCODE_DATA_BASE_DIR
// 设置之后（动态 import 保证顺序，同 standaloneServerPrepareSession.test.ts）。
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  CommandAck,
  CommandEnvelope,
  ConversationSnapshot,
  ConversationTopicWireFrame,
} from "@zcode/shared/zcode-protocol-v4";
import { applyConversationDelta } from "@zcode/shared/zcode-protocol-v4";
import {
  sessionDebugSnapshotSchema,
  zcodeSessionStateSnapshotSchema,
  zcodeSessionSubagentsResultSchema,
  zcodeTaskTokenUsageResultSchema,
} from "@zcode/shared";
import type { IZCodeAgentService } from "@zcode/services";
import type { HarnessRoutingFacade } from "../../src/agent-harness/harnessRoutingFacade.js";

vi.setConfig({ testTimeout: 60_000 });

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

const dataBaseDir = await mkdtemp(path.join(tmpdir(), "zcode-harness-route-e2e-"));
process.env.ZCODE_DATA_BASE_DIR = dataBaseDir;

const { SocketProtocol } = await import("@zcode/rpc");
const { ChannelClient, ProxyChannel } = await import("@zcode/rpc");
const { createInMemorySocketPair } =
  await import("../../src/web-remote/webRemoteControlRelaySocket.js");
const { setupChannelServerOverSocket } = await import("../../src/http.js");
const { createServerHostServices, disposeServiceResourcesAndWait } =
  await import("@zcode/services/node");
const { createHarnessRuntime } = await import("../../src/agent-harness/harnessRuntime.js");
type HarnessRuntime = import("../../src/agent-harness/harnessRuntime.js").HarnessRuntime;
const { createHarnessSessionStore } = await import("../../src/agent-harness/sessionStore.js");
type HarnessSessionStore = import("../../src/agent-harness/sessionStore.js").HarnessSessionStore;
const { createHarnessRoutingFacade } =
  await import("../../src/agent-harness/harnessRoutingFacade.js");

const SERVER_ID = "harness-route-e2e-server";
const WORKSPACE_PATH = path.join(dataBaseDir, "workspace");
const WORKSPACE = { workspacePath: WORKSPACE_PATH };

interface HarnessE2EContext {
  services: Awaited<ReturnType<typeof createServerHostServices>>["services"];
  runtime: HarnessRuntime;
  client: ChannelClient;
  agentService: IZCodeAgentService;
  /** 非 harness createSession 的透传观测（拦在 base 外层，不真拉起 ZCode agent）。 */
  passthroughCommands: CommandEnvelope[];
}

let context: HarnessE2EContext | undefined;
let commandCounter = 0;
/** facade 直引用（wrapAgentService 回调里捕获）：订阅计数/dispose 是进程内观测面。 */
let facadeRef: HarnessRoutingFacade | undefined;
/** 测试客户端侧 socket（ChannelClient.dispose 不关 socket；断连用例直接 dispose 它）。 */
let clientSocket: { dispose(): void } | undefined;

function envelopeOf(args: {
  type: CommandEnvelope["type"];
  payload: unknown;
  sessionId?: string | null;
  baseRevision?: number;
}): CommandEnvelope {
  commandCounter += 1;
  return {
    commandId: `cmd_${commandCounter}`,
    clientId: "e2e_client",
    sessionId: args.sessionId ?? null,
    ...(args.baseRevision !== undefined ? { baseRevision: args.baseRevision } : {}),
    type: args.type,
    payload: args.payload,
    issuedAt: Date.now(),
  };
}

beforeAll(async () => {
  // v4.0.0 起需要托管凭据密钥（无头环境无 Secret Service），同 standalone 测试预置。
  await mkdir(path.join(dataBaseDir, ".zcode", "v2"), { recursive: true });
  await writeFile(path.join(dataBaseDir, ".zcode", "v2", "credential-secret"), "x".repeat(40), {
    mode: 0o600,
  });
  await mkdir(WORKSPACE_PATH, { recursive: true });

  const storeDir = path.join(dataBaseDir, "harness-store");
  const baseStore = createHarnessSessionStore({ dir: storeDir, log: () => {} });
  // create 延迟 50ms：echo-agent 的命令目录通知（session/new 后 0ms）落在落盘窗口内，
  // ECHO_COMMANDS 用例才真正走 runtime 的 ready 排队回放路径（快 store 下通知晚于落盘，
  // 排队分支覆盖不到，禁用排队也测不出来）。
  const slowCreateStore = {
    ...baseStore,
    create: async (meta: Parameters<HarnessSessionStore["create"]>[0]) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return baseStore.create(meta);
    },
  };
  const runtime = createHarnessRuntime({
    resolveHarness: (_id) => ({
      id: "echo",
      name: "Echo",
      command: process.execPath,
      args: [echoAgentPath],
      // ECHO_COMMANDS=1：echo-agent 在 session/new 后推命令目录、prompt 前重发（投影去重）。
      // ECHO_OPTIONS=1：session/new 返回双选项目录（model + mode），供选项切换用例。
      // ECHO_PLAN=1：每次 prompt 开始后推计划五阶段（plan_update×4 + plan_removed）。
      // 其余 harness 测试文件不设这些 env，echo-agent 不推送，既有用例不受影响。
      env: { ECHO_COMMANDS: "1", ECHO_OPTIONS: "1", ECHO_PLAN: "1" },
    }),
    defaultCwd: WORKSPACE_PATH,
    store: slowCreateStore,
    log: () => {},
  });

  const services = (
    await createServerHostServices({
      sourceServerId: SERVER_ID,
      zcodeBuiltinProviderConfigFilePath: path.join(dataBaseDir, "builtin-providers.json"),
      wrapAgentService: (base) => {
        // spy 包在 base 外层：非 harness 的 V4 createSession 只记录不转发（真实 base 会
        // 拉起 ZCode agent 子进程）；其余方法原样转发。
        const passthroughCommands: CommandEnvelope[] = [];
        const spied = new Proxy(base, {
          get(target, property) {
            if (property !== "sendConversationCommandV4") {
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            }
            return (params: { envelope: CommandEnvelope }) => {
              const envelope = params.envelope;
              if (
                envelope.type === "createSession" &&
                !(envelope.payload as { config?: { harness?: unknown } } | null)?.config?.harness
              ) {
                passthroughCommands.push(envelope);
                const ack: CommandAck = {
                  commandId: envelope.commandId,
                  status: "accepted",
                  revisionAtDecision: 0,
                  result: { type: "createSession", sessionId: `sess_passthrough_${randomUUID()}` },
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
        contextPassthrough = passthroughCommands;
        facadeRef = createHarnessRoutingFacade({
          base: spied as IZCodeAgentService,
          runtime,
          isHarnessSession: (sessionId) =>
            typeof sessionId === "string" && runtime.isHarnessSession(sessionId),
          log: () => {},
        });
        return facadeRef;
      },
    })
  ).services;

  // 进程内 socket 对：left 走与 /ws 相同的 ChannelServer 装配链，right 是测试客户端。
  const { left, right } = createInMemorySocketPair();
  clientSocket = right;
  setupChannelServerOverSocket(left, services, "web-remote-replayable");
  const protocol = new SocketProtocol(right);
  const client = new ChannelClient(protocol);
  const channel = client.getChannel("zcode-agent");
  const agentService = ProxyChannel.toService<IZCodeAgentService>(channel);

  context = { services, runtime, client, agentService, passthroughCommands: [] };
});

// wrapAgentService 回调在 createServerHostServices 内执行，晚于 beforeAll 的 let 初始化；
// 用模块级变量承接 spy 观测数组。
let contextPassthrough: CommandEnvelope[] = [];

afterAll(async () => {
  await context?.runtime.closeAll();
  context?.client.dispose();
  if (context) await disposeServiceResourcesAndWait(context.services);
  context = undefined;
});

/** 归约某个订阅会话收到的全部帧，返回最终快照（等 phase 进入期望集合）。 */
async function waitForReducedPhase(
  frames: ConversationTopicWireFrame[],
  sessionId: string,
  phases: string[],
): Promise<ConversationSnapshot> {
  return vi.waitFor(() => {
    const snapshot = context!.runtime.getSnapshot(sessionId);
    if (snapshot === undefined) throw new Error(`no snapshot for ${sessionId}`);
    if (!phases.includes(snapshot.control.phase)) {
      throw new Error(`phase is ${snapshot.control.phase}, want ${phases.join("/")}`);
    }
    // 帧归约（帧水位权威 seq）：与 runtime 快照逐字段比对。
    const first = frames[0];
    if (first === undefined || first.frame.payload.kind !== "snapshot") {
      throw new Error("first frame is not a snapshot");
    }
    let reduced: ConversationSnapshot = first.frame.payload.snapshot;
    for (const frame of frames.slice(1)) {
      if (frame.frame.payload.kind !== "deltas") continue;
      reduced = frame.frame.payload.deltas.reduce(applyConversationDelta, reduced);
    }
    reduced = { ...reduced, seq: frames.at(-1)!.frame.toSeq };
    expect(reduced).toEqual(snapshot);
    return reduced;
  });
}

describe("harness 会话全链路（进程内 Channel + 真实 runtime）", () => {
  it("ECHO:TOOL：createSession → sendText → toolCall 行 completedSuccess", async () => {
    const ctx = context!;
    const frames: ConversationTopicWireFrame[] = [];
    const framesDisposable = ctx.agentService.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    try {
      // UI 顺序：hello → initialize → subscribe。
      await ctx.agentService.helloConversationV4();
      await ctx.agentService.initializeConversationV4({
        kind: "clientHello",
        protocolVersion: 3,
        clientId: "e2e_client",
        clientKind: "web",
        appVersion: "test",
      });
      const createAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "createSession",
          payload: { workspaceId: "ws_e2e", config: { harness: { id: "echo" } } },
        }),
      });
      expect(createAck.status).toBe("accepted");
      const sessionId = (createAck.result as { sessionId: string }).sessionId;
      expect(ctx.runtime.isHarnessSession(sessionId)).toBe(true);

      const { ack } = await ctx.agentService.subscribeConversationV4({ ...WORKSPACE, sessionId });
      expect(ack.mode).toBe("snapshot");
      await vi.waitFor(() => {
        const first = frames[0];
        if (first === undefined || first.frame.payload.kind !== "snapshot") {
          throw new Error("first snapshot frame not received");
        }
      });
      // 「请用 Bash…」场景由 ECHO:TOOL 标记驱动。
      const sendAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "sendText",
          payload: { text: "请用 Bash 列出文件 ECHO:TOOL" },
          sessionId,
        }),
      });
      expect(sendAck.status).toBe("accepted");
      const finished = await waitForReducedPhase(frames, sessionId, ["completedSuccess"]);
      const toolRow = finished.rows.window.find(
        (row) => row.kind === "toolCall" && row.toolCallId === "tc_echo",
      );
      expect(toolRow).toMatchObject({ status: "success" });
      await ctx.runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
    } finally {
      framesDisposable.dispose();
    }
  });

  it("ECHO:PERMISSION：交互出现 → resolveInteraction(allow_once) → turn 完成", async () => {
    const ctx = context!;
    const frames: ConversationTopicWireFrame[] = [];
    const framesDisposable = ctx.agentService.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    try {
      const createAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "createSession",
          payload: { workspaceId: "ws_e2e", config: { harness: { id: "echo" } } },
        }),
      });
      const sessionId = (createAck.result as { sessionId: string }).sessionId;
      await ctx.agentService.subscribeConversationV4({ ...WORKSPACE, sessionId });
      await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1));
      await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "sendText",
          payload: { text: "ECHO:PERMISSION" },
          sessionId,
        }),
      });
      const interaction = await vi.waitFor(() => {
        const snapshot = ctx.runtime.getSnapshot(sessionId)!;
        if (snapshot.pendingInteractions.length === 0) throw new Error("no pending interaction");
        return snapshot.pendingInteractions[0]!;
      });
      expect(interaction.kind).toBe("permission");
      const resolveAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "resolveInteraction",
          payload: { interactionId: interaction.interactionId, answer: { optionId: "allow_once" } },
          sessionId,
        }),
      });
      expect(resolveAck.status).toBe("accepted");
      const finished = await waitForReducedPhase(frames, sessionId, ["completedSuccess"]);
      expect(finished.pendingInteractions).toHaveLength(0);
      await ctx.runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
    } finally {
      framesDisposable.dispose();
    }
  });

  it("ECHO:SLOW：stop → completedInterrupted", async () => {
    const ctx = context!;
    const frames: ConversationTopicWireFrame[] = [];
    const framesDisposable = ctx.agentService.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    try {
      const createAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "createSession",
          payload: { workspaceId: "ws_e2e", config: { harness: { id: "echo" } } },
        }),
      });
      const sessionId = (createAck.result as { sessionId: string }).sessionId;
      await ctx.agentService.subscribeConversationV4({ ...WORKSPACE, sessionId });
      await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1));
      await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({ type: "sendText", payload: { text: "ECHO:SLOW" }, sessionId }),
      });
      await vi.waitFor(() => {
        const state = ctx.runtime.getSnapshot(sessionId)?.control.stopState;
        if (state !== "stoppable") throw new Error(`stopState is ${String(state)}`);
      });
      const stopAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({ type: "stop", payload: {}, sessionId }),
      });
      expect(stopAck.status).toBe("accepted");
      await waitForReducedPhase(frames, sessionId, ["completedInterrupted"]);
      await ctx.runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
    } finally {
      framesDisposable.dispose();
    }
  });

  it("不带 harness 的 createSession 走到 base（spy 拦截观测，不拉子进程）", async () => {
    const ctx = context!;
    const before = contextPassthrough.length;
    const ack = await ctx.agentService.sendConversationCommandV4({
      ...WORKSPACE,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_e2e" },
      }),
    });
    expect(ack.status).toBe("accepted");
    expect(contextPassthrough.length).toBe(before + 1);
    expect(contextPassthrough.at(-1)!.type).toBe("createSession");
    // runtime 不知情：该会话不在 harness 表里。
    expect(ctx.runtime.listSessions().length).toBe(0);
  });

  it("打开会话链路：getSessionLifecycle → readSession → listSessionSubagents → subscribe → readSessionMessages → getTaskTokenUsage 全部 resolve 且过各自 schema", async () => {
    const ctx = context!;
    const createAck = await ctx.agentService.sendConversationCommandV4({
      ...WORKSPACE,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_e2e", config: { harness: { id: "echo" } } },
      }),
    });
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    try {
      // R7：真实 UI 打开会话的调用序列（task adapter 链路）。
      const lifecycle = await ctx.agentService.getSessionLifecycle({ ...WORKSPACE, sessionId });
      expect(lifecycle).toBeNull();
      const snapshot = await ctx.agentService.readSession({ ...WORKSPACE, sessionId });
      expect(zcodeSessionStateSnapshotSchema.safeParse(snapshot).success).toBe(true);
      const subagents = await ctx.agentService.listSessionSubagents({
        ...WORKSPACE,
        sessionId,
        endedLimit: 10,
      });
      expect(zcodeSessionSubagentsResultSchema.safeParse(subagents).success).toBe(true);
      expect(subagents).toEqual({
        revision: 0,
        childSessionIds: [],
        running: [],
        ended: { total: 0, items: [] },
      });
      const { ack } = await ctx.agentService.subscribeConversationV4({ ...WORKSPACE, sessionId });
      expect(ack.mode).toBe("snapshot");
      const messages = await ctx.agentService.readSessionMessages({
        ...WORKSPACE,
        sessionId,
        limit: 10,
      });
      expect(messages).toEqual([]);
      const debug = await ctx.agentService.readSessionDebug({ ...WORKSPACE, sessionId });
      expect(sessionDebugSnapshotSchema.safeParse(debug).success).toBe(true);
      const usage = await ctx.agentService.getTaskTokenUsage({ ...WORKSPACE, sessionId });
      expect(zcodeTaskTokenUsageResultSchema.safeParse(usage).success).toBe(true);
    } finally {
      await ctx.runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
    }
  });

  it("ECHO_COMMANDS：createSession 后不发 prompt，快照与订阅帧里已有三条归一化命令", async () => {
    const ctx = context!;
    const createAck = await ctx.agentService.sendConversationCommandV4({
      ...WORKSPACE,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_e2e", config: { harness: { id: "echo" } } },
      }),
    });
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    const frames: ConversationTopicWireFrame[] = [];
    const framesDisposable = ctx.agentService.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    try {
      const { ack } = await ctx.agentService.subscribeConversationV4({ ...WORKSPACE, sessionId });
      expect(ack.mode).toBe("snapshot");
      // echo-agent 在 session/new 响应后 0ms（ECHO_COMMANDS_DELAY_MS 缺省，真实
      // harness 6–11ms 的形态）推目录：runtime 落盘期间入队、落盘后回放——不发
      // prompt 命令目录就该同时在 runtime 快照与下行订阅帧里。
      await vi.waitFor(() => {
        const current = ctx.runtime.getSnapshot(sessionId);
        if ((current?.config.harness?.commands?.length ?? 0) === 0) {
          throw new Error("harness commands not projected into runtime snapshot yet");
        }
        const first = frames[0];
        if (first === undefined || first.frame.payload.kind !== "snapshot") {
          throw new Error("first snapshot frame not received yet");
        }
        let reduced: ConversationSnapshot = first.frame.payload.snapshot;
        for (const frame of frames.slice(1)) {
          if (frame.frame.payload.kind !== "deltas") continue;
          reduced = frame.frame.payload.deltas.reduce(applyConversationDelta, reduced);
        }
        if ((reduced.config.harness?.commands?.length ?? 0) === 0) {
          throw new Error("harness commands not present in reduced frames yet");
        }
      });
      const snapshot = ctx.runtime.getSnapshot(sessionId)!;
      expect(snapshot.config.harness).toMatchObject({ id: "echo", name: "Echo" });
      expect(snapshot.config.harness?.commands).toEqual([
        { name: "init", description: "初始化项目", inputHint: "<模板>" },
        { name: "plan", description: "计划模式" },
        { name: "review", description: "" },
      ]);
      // 下行帧归约（wire schema 校验链 parse 后 applyConversationDelta）里 commands
      // 逐字段保留（不被帧校验剥离）。
      const first = frames[0]!;
      let reduced: ConversationSnapshot = (
        first.frame.payload as { kind: "snapshot"; snapshot: ConversationSnapshot }
      ).snapshot;
      for (const frame of frames.slice(1)) {
        if (frame.frame.payload.kind !== "deltas") continue;
        reduced = frame.frame.payload.deltas.reduce(applyConversationDelta, reduced);
      }
      expect(reduced.config.harness?.commands).toEqual(snapshot.config.harness?.commands);
    } finally {
      framesDisposable.dispose();
      await ctx.runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
    }
  });

  it("ECHO_OPTIONS：setHarnessConfigOption 后订阅帧归约的 currentValue 与 config.model 变化", async () => {
    const ctx = context!;
    const createAck = await ctx.agentService.sendConversationCommandV4({
      ...WORKSPACE,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_e2e", config: { harness: { id: "echo" } } },
      }),
    });
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    const frames: ConversationTopicWireFrame[] = [];
    const framesDisposable = ctx.agentService.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    try {
      await ctx.agentService.subscribeConversationV4({ ...WORKSPACE, sessionId });
      // 初值：echo-agent ECHO_OPTIONS 目录（model + mode + verbose）经 runtime 进快照。
      await vi.waitFor(() => {
        const current = ctx.runtime.getSnapshot(sessionId);
        if ((current?.config.harness?.options?.length ?? 0) !== 3) {
          throw new Error("harness options not projected yet");
        }
      });
      const revision = ctx.runtime.getSnapshot(sessionId)!.revision;
      const ack = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "setHarnessConfigOption",
          payload: { configId: "model", value: "alt" },
          sessionId,
          baseRevision: revision,
        }),
      });
      expect(ack.status).toBe("accepted");
      // 设置响应带全量目录：快照 options[0].currentValue 与 config.model 同步变化。
      await vi.waitFor(() => {
        const current = ctx.runtime.getSnapshot(sessionId);
        const model = current?.config.harness?.options?.find((entry) => entry.id === "model");
        if (model?.currentValue !== "alt" || current?.config.model !== "alt") {
          throw new Error("option value not applied yet");
        }
      });
      // 下行帧归约（wire schema parse 后 applyConversationDelta）里同步保留。
      const first = frames[0];
      expect(first !== undefined && first.frame.payload.kind === "snapshot").toBe(true);
      let reduced: ConversationSnapshot = (
        first!.frame.payload as { kind: "snapshot"; snapshot: ConversationSnapshot }
      ).snapshot;
      for (const frame of frames.slice(1)) {
        if (frame.frame.payload.kind !== "deltas") continue;
        reduced = frame.frame.payload.deltas.reduce(applyConversationDelta, reduced);
      }
      const reducedModel = reduced.config.harness?.options?.find((entry) => entry.id === "model");
      expect(reducedModel?.currentValue).toBe("alt");
      expect(reduced.config.model).toBe("alt");
      // 建议F：布尔选项切换（连接层按协议对 boolean 值带 type:"boolean"）。
      const revisionNow = ctx.runtime.getSnapshot(sessionId)!.revision;
      const boolAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "setHarnessConfigOption",
          payload: { configId: "verbose", value: true },
          sessionId,
          baseRevision: revisionNow,
        }),
      });
      expect(boolAck.status).toBe("accepted");
      await vi.waitFor(() => {
        const current = ctx.runtime.getSnapshot(sessionId);
        const verbose = current?.config.harness?.options?.find((entry) => entry.id === "verbose");
        if (verbose?.currentValue !== true) {
          throw new Error("boolean option not applied yet");
        }
      });
    } finally {
      framesDisposable.dispose();
      await ctx.runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
    }
  });

  it("ECHO_PLAN：回合结束后订阅帧归约的 plan.items 恰为 main 组三条（无 notes 组）", async () => {
    const ctx = context!;
    const createAck = await ctx.agentService.sendConversationCommandV4({
      ...WORKSPACE,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_e2e", config: { harness: { id: "echo" } } },
      }),
    });
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    const frames: ConversationTopicWireFrame[] = [];
    const framesDisposable = ctx.agentService.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    try {
      await ctx.agentService.subscribeConversationV4({ ...WORKSPACE, sessionId });
      // ECHO_PLAN 在 prompt 开始后推五个阶段（main×4 + notes×1，最后移除 notes）：
      // 回合结束后快照 plan.items 应恰为 main 组的三条（completed / inProgress / pending）。
      const sendAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({ type: "sendText", payload: { text: "带计划的一轮" }, sessionId }),
      });
      expect(sendAck.status).toBe("accepted");
      const finished = await waitForReducedPhase(frames, sessionId, ["completedSuccess"]);
      const items = finished.plan?.items ?? [];
      expect(items).toEqual([
        { id: "main#0", content: "步骤一", status: "completed" },
        { id: "main#1", content: "步骤二", status: "inProgress" },
        { id: "main#2", content: "步骤三", status: "pending" },
      ]);
      expect(items.some((item) => item.id.startsWith("notes#"))).toBe(false);
    } finally {
      framesDisposable.dispose();
      await ctx.runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
    }
  });

  it("客户端 socket 关闭后：facade 侧订阅计数归零（断连 → unsubscribe 清理链）", async () => {
    const ctx = context!;
    const frames: ConversationTopicWireFrame[] = [];
    const framesDisposable = ctx.agentService.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    try {
      const createAck = await ctx.agentService.sendConversationCommandV4({
        ...WORKSPACE,
        envelope: envelopeOf({
          type: "createSession",
          payload: { workspaceId: "ws_e2e", config: { harness: { id: "echo" } } },
        }),
      });
      const sessionId = (createAck.result as { sessionId: string }).sessionId;
      await ctx.agentService.subscribeConversationV4({ ...WORKSPACE, sessionId });
      await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1));
      // 订阅已建立：facade 侧可观测计数 ≥ 1。
      expect(facadeRef!.harnessSubscriptionCount(sessionId)).toBeGreaterThanOrEqual(1);
      // 关闭客户端 socket（不是显式 unsubscribe；ChannelClient.dispose 只拆协议监听、
      // 不关底层 socket）：close 传播到 server 端 → socket.onClose → connection scope
      // 清理 → facade.unsubscribeConversationV4 → 订阅归零。
      clientSocket!.dispose();
      await vi.waitFor(() => expect(facadeRef!.harnessSubscriptionCount(sessionId)).toBe(0), {
        timeout: 15_000,
      });
      // 会话本身仍可读（close 只影响连接，不影响持久化会话）。
      expect(ctx.runtime.listSessionIds()).toContain(sessionId);
      await ctx.runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
    } finally {
      framesDisposable.dispose();
    }
  });
});
