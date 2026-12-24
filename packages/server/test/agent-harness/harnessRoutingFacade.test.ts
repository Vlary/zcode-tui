// harnessRoutingFacade 单测：方法分类穷举（独立来源：接口源码）、透传语义、createSession
// 路由、订阅帧流（多订阅丢 delta / 超限帧计量与分片）、对账拦截、commands/query 顺序、
// 打开会话链路（旧协议快照映射）与帧自检（真实 echo-agent runtime + 记录调用的假 base）。
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CommandEnvelope,
  ConversationDelta,
  ConversationSnapshot,
  ConversationTopicFrame,
  ConversationTopicWireCandidate,
  ConversationTopicWireFrame,
} from "@zcode/shared/zcode-protocol-v4";
import {
  applyConversationDelta,
  backgroundBashOutputResultSchema,
  commandsQueryResultSchema,
  measureTopicNotificationEnvelopeBytes,
  PROTOCOL_V4_LIMITS,
  v4ConversationAttachmentReadResultSchema,
  v4ConversationAttachmentStatResultSchema,
  v4ConversationFileChangesResultSchema,
  v4ConversationFileRewindPreviewResultSchema,
  v4ConversationInputPredictionResultSchema,
  v4ConversationPlansResultSchema,
  v4ConversationRowsRangeResultSchema,
  v4ConversationWorkflowRunArtifactDataResultSchema,
  v4ConversationWorkflowRunArtifactReadResultSchema,
  v4ConversationWorkflowRunArtifactsResultSchema,
  v4ConversationWorkflowRunEventsResultSchema,
  v4ConversationWorkflowRunNodeResultResultSchema,
  v4ConversationWorkflowRunWorkspaceResultSchema,
  v4ConversationWorkflowRunsResultSchema,
  V4_WIRE_PROTOCOL_VERSION,
} from "@zcode/shared/zcode-protocol-v4";
import {
  sessionDebugSnapshotSchema,
  zcodeSessionStateSnapshotSchema,
  zcodeSessionSubagentsResultSchema,
  zcodeTaskTokenUsageResultSchema,
} from "@zcode/shared";
import { Emitter } from "@zcode/rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHarnessFrameEmitter,
  publishValidatedHarnessFrame,
} from "../../src/agent-harness/harnessFrameEmitter.js";
import { buildFactorySnapshot } from "../../src/agent-harness/snapshotFactory.js";
import {
  AGENT_SERVICE_METHOD_ROUTING,
  ROUTED_METHODS,
} from "../../src/agent-harness/harnessRoutingMethods.js";
import {
  createHarnessRoutingFacade,
  LOAD_FAILED_PREFIX,
  UNSUPPORTED_PREFIX,
} from "../../src/agent-harness/harnessRoutingFacade.js";
import type { IZCodeAgentService } from "@zcode/services";
import {
  createHarnessRuntime,
  type HarnessRuntime,
} from "../../src/agent-harness/harnessRuntime.js";
import { createHarnessSessionStore } from "../../src/agent-harness/sessionStore.js";

vi.setConfig({ testTimeout: 30_000 });

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));
const WORKSPACE = { workspacePath: "/ws", workspaceIdentity: "ident" };

let runtime: HarnessRuntime | undefined;
let storeDir: string | undefined;
let commandCounter = 0;

beforeEach(async () => {
  commandCounter = 0;
  storeDir = await mkdtemp(path.join(tmpdir(), "harness-route-test-"));
  runtime = createHarnessRuntime({
    resolveHarness: (_id) => ({
      id: "echo",
      name: "Echo",
      command: process.execPath,
      args: [echoAgentPath],
    }),
    defaultCwd: process.cwd(),
    store: createHarnessSessionStore({ dir: storeDir, log: () => {} }),
    log: () => {},
  });
});

afterEach(async () => {
  await runtime?.closeAll();
  runtime = undefined;
  storeDir = undefined;
});

function envelopeOf(args: {
  type: CommandEnvelope["type"];
  payload: unknown;
  sessionId?: string | null;
}): CommandEnvelope {
  commandCounter += 1;
  return {
    commandId: `cmd_${commandCounter}`,
    clientId: "client_test",
    sessionId: args.sessionId ?? null,
    type: args.type,
    payload: args.payload,
    issuedAt: Date.now(),
  };
}

interface SpyCall {
  method: string;
  args: unknown[];
  thisArg: unknown;
  result: unknown;
}

/** 记录调用的假 base：每个被路由层触达的方法都是 vi.fn。 */
function createSpyBase(methods: readonly string[]): {
  base: IZCodeAgentService;
  calls: SpyCall[];
  sentinel: unique symbol;
} {
  const calls: SpyCall[] = [];
  const sentinel = Symbol("passthrough-result");
  const target: Record<string, unknown> = {};
  for (const method of methods) {
    target[method] = (...args: unknown[]) => {
      calls.push({ method, args, thisArg: target, result: sentinel });
      return sentinel;
    };
  }
  return { base: target as unknown as IZCodeAgentService, calls, sentinel };
}

/** 订阅帧流测试的最小 base：事件通道 + 可 dispose（facade.dispose 会调它）。 */
function createEventOnlyBase(): IZCodeAgentService {
  const emitter = new Emitter<ConversationTopicWireCandidate>();
  return {
    onDynamicConversationFrame: () => emitter.event,
    disposeAll: () => {},
  } as unknown as IZCodeAgentService;
}

async function createHarnessSession(text?: string): Promise<string> {
  const ack = await runtime!.handleCommand(
    envelopeOf({
      type: "createSession",
      payload: {
        workspaceId: "ws_test",
        config: { harness: { id: "echo" } },
        ...(text !== undefined ? { firstInput: { text } } : {}),
      },
    }),
  );
  expect(ack.status).toBe("accepted");
  expect(ack.result?.type).toBe("createSession");
  return (ack.result as { sessionId: string }).sessionId;
}

describe("方法分类穷举（独立来源：接口源码）", () => {
  // 独立真相源：直接读 IZCodeAgentService 的接口源码，用正则提取方法名（两种形态：
  // `  name(...)` 方法签名与 `  name:` 事件属性）。此前用「分类表过滤自身」做穷举是
  // 同义反复——接口新增方法而分类表漏登记时测试照样绿。
  const serviceSourcePath = fileURLToPath(
    new URL("../../../services/src/zcode-agent/zcodeAgent.ts", import.meta.url),
  );
  const interfaceBody = (() => {
    const source = readFileSync(serviceSourcePath, "utf8");
    const start = source.indexOf("export interface IZCodeAgentService");
    const bodyStart = source.indexOf("{", start);
    let depth = 0;
    for (let index = bodyStart; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1;
      else if (source[index] === "}") {
        depth -= 1;
        if (depth === 0) return source.slice(bodyStart + 1, index);
      }
    }
    throw new Error("IZCodeAgentService interface body not found");
  })();
  const interfaceMethodNames = (): Set<string> => {
    const names = new Set<string>();
    // 方法签名形态：`  name(...)` 与可选的 `  name?: (`（接口实测两种都有；`?` 与
    // `(` 间是可选标记加空白）。
    for (const match of interfaceBody.matchAll(
      /^  (?:readonly )?([A-Za-z0-9_]+)(?:\?)?:?[ \t]*\(/gmu,
    )) {
      names.add(match[1]!);
    }
    // 事件属性形态：`  name:` 直接跟类型（本接口当前无此形态，保底防未来新增）。
    for (const match of interfaceBody.matchAll(/^  ([A-Za-z0-9_]+)\??:(?!.*\()/gmu)) {
      names.add(match[1]!);
    }
    return names;
  };

  it("接口源码方法名集合与分类表键集合互相完全相等（双向差集为空）", () => {
    const names = interfaceMethodNames();
    const tableKeys = new Set(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
    const missingInTable = [...names].filter((name) => !tableKeys.has(name));
    const extraInTable = [...tableKeys].filter((name) => !names.has(name));
    expect(missingInTable).toEqual([]);
    expect(extraInTable).toEqual([]);
  });

  it("route 集合守恒（resumeSession 归 route 后 46 个）且与分类表 route 项一致", () => {
    const routed = Object.entries(AGENT_SERVICE_METHOD_ROUTING).filter(
      ([, routing]) => routing === "route",
    );
    expect(routed.length).toBe(46);
    expect(ROUTED_METHODS.size).toBe(46);
    expect(routed.map(([method]) => method).sort()).toEqual([...ROUTED_METHODS].sort());
  });
});

describe("非 harness 会话透传", () => {
  it("route 类方法在非 harness 会话上以相同参数透传 base，this 为 base", async () => {
    // 对账入口在冷会话预热落定前会先等预热（返回 Promise）；本用例断言的是稳态下的
    // 同步透传语义，先等预热落定。预热窗口内的行为见「预热窗口与停机路径」。
    await runtime!.warmup();
    const methods = Object.keys(AGENT_SERVICE_METHOD_ROUTING);
    const spy = createSpyBase(methods);
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: () => false,
      log: () => {},
    });
    const unknownId = "sess_unknown_foreign";
    const sample: Array<[string, unknown[]]> = [
      [
        "sendConversationCommandV4",
        [
          {
            workspacePath: "/ws",
            envelope: envelopeOf({
              type: "sendText",
              payload: { text: "hi" },
              sessionId: unknownId,
            }),
          },
        ],
      ],
      ["subscribeConversationV4", [{ ...WORKSPACE, sessionId: unknownId }]],
      ["conversationRowsRangeV4", [{ ...WORKSPACE, sessionId: unknownId, limit: 10 }]],
      ["reconcileSessionsIndexV4", [{ ...WORKSPACE, sessionIds: [unknownId] }]],
      ["readSession", [{ ...WORKSPACE, sessionId: unknownId }]],
      ["closeSession", [{ ...WORKSPACE, sessionId: unknownId }]],
      ["getSessionLifecycle", [{ ...WORKSPACE, sessionId: unknownId }]],
    ];
    for (const [method, args] of sample) {
      const returned = (facade as unknown as Record<string, (...a: unknown[]) => unknown>)[method](
        ...args,
      );
      expect(returned).toBe(spy.sentinel);
    }
    expect(spy.calls.map((call) => call.method)).toEqual(sample.map(([method]) => method));
    for (let index = 0; index < sample.length; index += 1) {
      expect(spy.calls[index].args).toEqual(sample[index][1]);
      expect(spy.calls[index].thisArg).toBe(spy.base);
    }
  });

  it("pass 方法无条件透传（即使会话是 harness）", () => {
    const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: (id) => id === "sess_harness_marked",
      log: () => {},
    });
    (facade as unknown as Record<string, (...a: unknown[]) => unknown>).listSessions({
      ...WORKSPACE,
    });
    (facade as unknown as Record<string, (...a: unknown[]) => unknown>).helloConversationV4();
    expect(spy.calls.map((call) => call.method)).toEqual(["listSessions", "helloConversationV4"]);
  });

  it("解包：ZCODE_AGENT_SERVICE_UNWRAP 返回 base；它只是 trap 行为，不成为自有 symbol 属性", async () => {
    // 以对象身份为键的登记表（空闲回收器、连接路由清理器）登记的是 base；入口拿到的却是
    // 包装层——不解包就查不到。@zcode/services 的 import 须在数据目录 env 设置之后。
    const { ZCODE_AGENT_SERVICE_UNWRAP } = await import("@zcode/services");
    const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: () => false,
      log: () => {},
    });
    const keyed = new WeakMap<object, string>([[spy.base, "base-entry"]]);
    expect(keyed.get(facade as object)).toBeUndefined();
    const unwrap = (service: object): object =>
      (service as Record<symbol, object | undefined>)[ZCODE_AGENT_SERVICE_UNWRAP] ?? service;
    expect(unwrap(facade)).toBe(spy.base);
    expect(keyed.get(unwrap(facade))).toBe("base-entry");
    // 解包是 get trap 的行为，不是自有属性：Proxy 不因此多出任何 symbol 自有键
    // （ProxyChannel.fromService 按字符串名取方法，客户端一侧读到的是 undefined）。
    expect(Object.getOwnPropertySymbols(facade)).toHaveLength(0);
    expect(Object.prototype.hasOwnProperty.call(facade, ZCODE_AGENT_SERVICE_UNWRAP)).toBe(false);
  });
});

describe("createSession 路由", () => {
  it("带 config.harness → runtime 处理，ACK 形状逐字段", async () => {
    const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const envelope = envelopeOf({
      type: "createSession",
      payload: { workspaceId: "ws_test", config: { harness: { id: "echo" } } },
    });
    const ack = await facade.sendConversationCommandV4({
      ...WORKSPACE,
      envelope,
    });
    expect(spy.calls).toHaveLength(0);
    expect(ack.status).toBe("accepted");
    expect(ack.commandId).toBe(envelope.commandId);
    expect(ack.result).toEqual({ type: "createSession", sessionId: expect.any(String) });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    expect(sessionId).toMatch(/^sess_[0-9a-f-]{10,}$/u);
    expect(runtime!.isHarnessSession(sessionId)).toBe(true);
    // 快照 config.harness 已写入（D）；provider 保持占位，model 是 harness 的当前模型
    //（echo 的 configOptions 里 category=model 的当前值）。
    const snapshot = runtime!.getSnapshot(sessionId)!;
    expect(snapshot.config.harness).toMatchObject({ id: "echo", name: "Echo" });
    expect(snapshot.config.provider).toBe("harness");
    expect(snapshot.config.model).toBe("echo-default");
  });

  it("不带 config.harness → 透传 base", async () => {
    const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const envelope = envelopeOf({
      type: "createSession",
      payload: { workspaceId: "ws_test" },
    });
    const returned = await facade.sendConversationCommandV4({ ...WORKSPACE, envelope });
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0].method).toBe("sendConversationCommandV4");
    expect(spy.calls[0].args[0]).toMatchObject({ envelope });
    expect(returned).toBe(spy.sentinel);
  });

  it("信封不合法（CAS 命令缺 baseRevision）→ 抛 ZodError", async () => {
    const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: () => true,
      log: () => {},
    });
    const sessionId = await createHarnessSession("预热");
    const envelope = envelopeOf({ type: "retryTurn", payload: {}, sessionId });
    await expect(facade.sendConversationCommandV4({ ...WORKSPACE, envelope })).rejects.toThrow();
    expect(spy.calls).toHaveLength(0);
  });
});

describe("订阅帧流", () => {
  it("首帧 snapshot 在 ACK 之后；帧过 wire schema；deltas 归约与 runtime 快照一致且 seq 无洞", async () => {
    const sessionId = await createHarnessSession("预热");
    const facade = createHarnessRoutingFacade({
      base: createEventOnlyBase(),
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const frames: ConversationTopicWireFrame[] = [];
    facade.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    const subscribeAck = await facade.subscribeConversationV4({ ...WORKSPACE, sessionId });
    expect(subscribeAck.ack.mode).toBe("snapshot");
    // ACK resolve 时刻首帧未到（宏任务时序纪律）。
    expect(frames).toHaveLength(0);
    await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1));
    const first = frames[0]!;
    expect(first.kind).toBe("complete");
    expect(first.frame.payload.kind).toBe("snapshot");
    const snapshotFrame = first.frame;
    expect(snapshotFrame.topic).toBe(`conversation/${sessionId}`);
    expect(snapshotFrame.fromSeq).toBe(0);
    expect(snapshotFrame.toSeq).toBe(
      (snapshotFrame.payload as { snapshot: ConversationSnapshot }).snapshot.seq,
    );
    // 发送文本后等 turn 完全收尾（phase 稳定，帧序列不再增长）。
    await runtime!.handleCommand(
      envelopeOf({ type: "sendText", payload: { text: "第二条消息" }, sessionId }),
    );
    await vi.waitFor(() => {
      const phase = runtime!.getSnapshot(sessionId)?.control.phase;
      if (phase !== "completedSuccess") throw new Error(`phase is ${String(phase)}`);
    });
    // 帧链连续无洞：每帧 fromSeq == 上一帧 toSeq；deltas 帧非空、区间递增。
    for (let index = 1; index < frames.length; index += 1) {
      const previous = frames[index - 1]!;
      const currentFrame = frames[index]!;
      expect(currentFrame.frame.fromSeq).toBe(previous.frame.toSeq);
      expect(currentFrame.frame.toSeq).toBeGreaterThan(currentFrame.frame.fromSeq);
      if (currentFrame.frame.payload.kind === "deltas") {
        expect(currentFrame.frame.payload.deltas.length).toBeGreaterThan(0);
      }
    }
    const current = runtime!.getSnapshot(sessionId)!;
    expect(frames.at(-1)!.frame.toSeq).toBe(current.seq);
    // 归约首帧 + 全部 deltas 帧后与 runtime 权威快照 toEqual。
    // seq 不在 delta 里（applyConversationDelta 不触碰），由帧水位（toSeq）权威决定。
    let reduced: ConversationSnapshot = (
      snapshotFrame.payload as { snapshot: ConversationSnapshot }
    ).snapshot;
    for (const frame of frames.slice(1)) {
      if (frame.frame.payload.kind !== "deltas") continue;
      reduced = frame.frame.payload.deltas.reduce(applyConversationDelta, reduced);
    }
    reduced = { ...reduced, seq: frames.at(-1)!.frame.toSeq };
    expect(reduced).toEqual(current);
    await runtime!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
  }, 40_000);

  it("resync → 新 snapshot 帧；unsubscribe 后不再收帧", async () => {
    const sessionId = await createHarnessSession("预热");
    const facade = createHarnessRoutingFacade({
      base: createEventOnlyBase(),
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const frames: ConversationTopicWireFrame[] = [];
    facade.onDynamicConversationFrame(WORKSPACE)((frame) => {
      frames.push(frame as ConversationTopicWireFrame);
    });
    const { ack } = await facade.subscribeConversationV4({ ...WORKSPACE, sessionId });
    await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1));
    const resync = await facade.resyncConversationV4({
      ...WORKSPACE,
      subscriptionId: ack.subscriptionId,
      base: null,
    });
    expect(resync.ack.subscriptionId).toBe(ack.subscriptionId);
    expect(resync.ack.mode).toBe("snapshot");
    await vi.waitFor(
      () => expect(frames.filter((f) => f.frame.payload.kind === "snapshot")).length >= 2,
    );
    const before = frames.length;
    await facade.unsubscribeConversationV4({ ...WORKSPACE, subscriptionId: ack.subscriptionId });
    await runtime!.handleCommand(
      envelopeOf({ type: "sendText", payload: { text: "退订后发送" }, sessionId }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames.length).toBe(before);
    await runtime!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
  }, 40_000);

  it("帧自检：seq 倒退 / 空增量的非法帧被丢弃且不抛", () => {
    const logLines: string[] = [];
    const received: ConversationTopicWireFrame[] = [];
    const fire = (wire: ConversationTopicWireCandidate) =>
      received.push(wire as ConversationTopicWireFrame);
    const log = (message: string) => logLines.push(message);
    const frameOf = (payload: unknown): ConversationTopicWireCandidate => ({
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      kind: "complete",
      deliveryKind: "online",
      logicalFrameId: "lf_selfcheck",
      logicalFrameOrdinal: 1,
      topic: "conversation/sess_selfcheck",
      subscriptionId: "sub_selfcheck",
      frame: payload as ConversationTopicFrame,
    });
    // seq 倒退的 deltas：fromSeq > toSeq → 丢弃。
    const backwards = frameOf({
      topic: "conversation/sess_selfcheck",
      subscriptionId: "sub_selfcheck",
      fromSeq: 9,
      toSeq: 4,
      sentAt: Date.now(),
      payload: { kind: "deltas", deltas: [{ op: "state.updated", patch: { revision: 1 } }] },
    });
    expect(publishValidatedHarnessFrame(backwards, fire, log)).toBe(false);
    // 空 deltas → 丢弃。
    const emptyDeltas = frameOf({
      topic: "conversation/sess_selfcheck",
      subscriptionId: "sub_selfcheck",
      fromSeq: 0,
      toSeq: 1,
      sentAt: Date.now(),
      payload: { kind: "deltas", deltas: [] },
    });
    expect(publishValidatedHarnessFrame(emptyDeltas, fire, log)).toBe(false);
    // 合法 snapshot 帧照常投递。
    const snapshot = frameOf({
      topic: "conversation/sess_selfcheck",
      subscriptionId: "sub_selfcheck",
      fromSeq: 0,
      toSeq: 0,
      sentAt: Date.now(),
      payload: { kind: "snapshot", snapshot: buildFactorySnapshot("sess_selfcheck", "epoch") },
    });
    expect(publishValidatedHarnessFrame(snapshot, fire, log)).toBe(true);
    expect(received).toHaveLength(1);
    expect(logLines.join("\n")).toContain("drop stale harness deltas frame");
  });
});

describe("对账拦截", () => {
  it("sessionIds 含 harness 会话 ID 时剔除后再调 base", async () => {
    const methods = Object.keys(AGENT_SERVICE_METHOD_ROUTING);
    const spy = createSpyBase(methods);
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const harnessId = await createHarnessSession("预热");
    const foreignId = "sess_foreign";
    await facade.reconcileSessionsIndexV4({
      ...WORKSPACE,
      sessionIds: [harnessId, foreignId],
    });
    expect(spy.calls).toHaveLength(1);
    const forwarded = spy.calls[0].args[0] as { sessionIds: string[] };
    expect(forwarded.sessionIds).toEqual([foreignId]);
  });

  it("全是 harness ID → base 不被调用，返回空 sessions", async () => {
    const methods = Object.keys(AGENT_SERVICE_METHOD_ROUTING);
    const spy = createSpyBase(methods);
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const harnessId = await createHarnessSession("预热");
    const result = await facade.reconcileSessionsIndexV4({
      ...WORKSPACE,
      sessionIds: [harnessId],
    });
    expect(result).toEqual({ sessions: [] });
    expect(spy.calls).toHaveLength(0);
  });
});

describe("抛错与空值", () => {
  it("抛错类方法带固定前缀；错误信息不伪造数据", async () => {
    const sessionId = await createHarnessSession("预热");
    const facade = createHarnessRoutingFacade({
      base: createEventOnlyBase(),
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const record = facade as unknown as Record<string, (params: unknown) => Promise<unknown>>;
    const methods = [
      ["readSessionEvents", { ...WORKSPACE, sessionId }],
      [
        "attachmentBeginV4",
        {
          ...WORKSPACE,
          sessionId,
          uploadId: "u",
          fileName: "f",
          mime: "text/plain",
          totalBytes: 0,
          totalChunks: 0,
          checksum: "sha256:x",
        },
      ],
    ];
    for (const [method, params] of methods) {
      await expect(record[method](params)).rejects.toThrow(`${UNSUPPORTED_PREFIX} ${method}`);
    }
    await runtime!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
  });

  it("生命周期方法返回合法值；rowsRange 切片含区间语义", async () => {
    const sessionId = await createHarnessSession("预热");
    const facade = createHarnessRoutingFacade({
      base: createEventOnlyBase(),
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const record = facade as unknown as Record<string, (params: unknown) => Promise<unknown>>;
    await expect(record.getSessionLifecycle({ ...WORKSPACE, sessionId })).resolves.toBeNull();
    await expect(record.ensureSessionReady({ ...WORKSPACE, sessionId })).resolves.toBeUndefined();
    await expect(record.stopSessionRuntime({ ...WORKSPACE, sessionId })).resolves.toBeUndefined();
    await expect(
      record.restartSessionRuntime({ ...WORKSPACE, sessionId }),
    ).resolves.toBeUndefined();
    const range = (await record.conversationRowsRangeV4({
      ...WORKSPACE,
      sessionId,
      limit: 1,
    })) as { rows: unknown[]; hasMore: boolean; atLogEpoch: string };
    const snapshot = runtime!.getSnapshot(sessionId)!;
    expect(range.rows).toHaveLength(1);
    expect(range.hasMore).toBe(true);
    expect(range.atLogEpoch).toBe(snapshot.logEpoch);
    await runtime!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
  });
});

/* ── R1/R2 的帧封装层用例：假 runtime 精确控制快照与共享 delta 队列 ── */

interface EmitterFakeRuntime {
  runtime: HarnessRuntime;
  triggerDelta(): void;
  enqueueDeltas(deltas: ConversationDelta[]): void;
}

function createEmitterFakeRuntime(snapshot: ConversationSnapshot): EmitterFakeRuntime {
  const listeners = new Set<() => void>();
  let queue: ConversationDelta[] = [];
  // seq 水位随 delta 推进（与真实投影一致：每条 delta 一格 seq）；快照其余部分固定。
  let seq = snapshot.seq;
  return {
    runtime: {
      subscribe: (_sessionId, listener) => listeners.add(listener),
      unsubscribe: (_sessionId, listener) => listeners.delete(listener),
      takeDeltas: () => {
        const taken = queue;
        queue = [];
        return taken;
      },
      getSnapshot: () => ({ ...snapshot, seq }),
    } as unknown as HarnessRuntime,
    triggerDelta: () => {
      for (const listener of listeners) listener();
    },
    enqueueDeltas: (deltas) => {
      queue = [...queue, ...deltas];
      seq += deltas.length;
    },
  };
}

function rowOf(rowId: number, textBytes: number): ConversationSnapshot["rows"]["window"][number] {
  return {
    kind: "userInput",
    rowId,
    turnId: `t${rowId}`,
    createdAt: 1_700_000_000_000 + rowId,
    createdAtSeq: rowId,
    text: "x".repeat(textBytes),
    origin: "realUser",
  };
}

describe("多订阅增量（R1）", () => {
  it("A 已建立、B 首帧未发时来两条 delta：A 收到完整两条，B 补发快照，队列不被 fresh 路径清掉", async () => {
    const snapshot = buildFactorySnapshot("sess_r1", "epoch");
    const fake = createEmitterFakeRuntime({
      ...snapshot,
      seq: 5,
      rows: { window: [rowOf(1, 8), rowOf(2, 8)], totalCount: 2, firstRowId: 1 },
    });
    const received: ConversationTopicWireFrame[] = [];
    const frames = createHarnessFrameEmitter({
      runtime: fake.runtime,
      log: (message) => {
        throw new Error(`unexpected drop: ${message}`);
      },
    });
    const disposable = frames.event((wire) => received.push(wire as ConversationTopicWireFrame));
    try {
      // A：登记 + 首帧（established，lastToSeq=5）。
      frames.track({ subscriptionId: "sub_a", sessionId: "sess_r1", workspaceKey: "ws-a" });
      frames.scheduleInitialFrame("sub_a");
      await vi.waitFor(() =>
        expect(received.some((f) => f.frame.payload.kind === "snapshot")).toBe(true),
      );
      // B：登记但首帧宏任务未跑（fresh）。
      frames.track({ subscriptionId: "sub_b", sessionId: "sess_r1", workspaceKey: "ws-a" });
      // 两条 delta 到来（seq 6、7）。
      fake.enqueueDeltas([
        { op: "state.updated", patch: { revision: 1 } },
        { op: "state.updated", patch: { revision: 2 } },
      ]);
      fake.triggerDelta();
      // 断言 A 收到完整两条（修复前：B 的 fresh 路径清空共享队列，A 只能拿到空）。
      await vi.waitFor(() => {
        const deltasFrames = received.filter((f) => f.frame.payload.kind === "deltas");
        const total = deltasFrames.reduce(
          (sum, f) => sum + (f.frame.payload.kind === "deltas" ? f.frame.payload.deltas.length : 0),
          0,
        );
        expect(total).toBe(2);
      });
      const deltasFrame = received.find((f) => f.frame.payload.kind === "deltas")!;
      expect(deltasFrame.frame.fromSeq).toBe(5);
      expect(deltasFrame.frame.toSeq).toBe(7);
      expect(deltasFrame.frame.subscriptionId).toBe("sub_a");
      // B 的首帧快照照常发出（权威全量）。
      await vi.waitFor(() => {
        const bSnapshot = received.find(
          (f) => f.frame.subscriptionId === "sub_b" && f.frame.payload.kind === "snapshot",
        );
        if (bSnapshot === undefined) throw new Error("no snapshot for sub_b");
      });
      // 队列已被 established 分支取走；再触发一轮不会重复下发。
      fake.triggerDelta();
      expect(received.filter((f) => f.frame.payload.kind === "deltas")).toHaveLength(1);
    } finally {
      disposable.dispose();
      frames.dispose();
    }
  });

  it("resync 时同会话仍有 established 订阅：不清共享队列", async () => {
    const snapshot = buildFactorySnapshot("sess_r1b", "epoch");
    const fake = createEmitterFakeRuntime({ ...snapshot, seq: 3 });
    const frames = createHarnessFrameEmitter({ runtime: fake.runtime, log: () => {} });
    const received: ConversationTopicWireFrame[] = [];
    const disposable = frames.event((wire) => received.push(wire as ConversationTopicWireFrame));
    try {
      frames.track({ subscriptionId: "sub_keep", sessionId: "sess_r1b", workspaceKey: "k" });
      frames.scheduleInitialFrame("sub_keep");
      await vi.waitFor(() => expect(received.length).toBe(1)); // sub_keep established。
      frames.track({ subscriptionId: "sub_resync", sessionId: "sess_r1b", workspaceKey: "k" });
      frames.resync("sub_resync"); // recovery 快照同步发出。
      expect(
        received.find((f) => f.frame.subscriptionId === "sub_resync")?.frame.payload.kind,
      ).toBe("snapshot");
      // resync 之后 delta 到来：established 的 sub_keep 必须拿到（队列未被 resync 清掉）。
      fake.enqueueDeltas([{ op: "state.updated", patch: { revision: 10 } }]);
      fake.triggerDelta();
      await vi.waitFor(() => {
        const kept = received.find(
          (f) => f.frame.subscriptionId === "sub_keep" && f.frame.payload.kind === "deltas",
        );
        if (kept === undefined) throw new Error("sub_keep missed deltas after resync");
      });
    } finally {
      disposable.dispose();
      frames.dispose();
    }
  });

  it("S6: workspace B 的监听者收不到 workspace A 的 harness 帧（按登记 workspace 键过滤）", async () => {
    const fake = createEmitterFakeRuntime(buildFactorySnapshot("sess_s6", "epoch"));
    const facade = createHarnessRoutingFacade({
      base: createEventOnlyBase(),
      runtime: fake.runtime,
      isHarnessSession: () => true,
      log: () => {},
    });
    const framesB: ConversationTopicWireFrame[] = [];
    const disposableB = facade.onDynamicConversationFrame({ workspacePath: "/ws-b" })((wire) =>
      framesB.push(wire as ConversationTopicWireFrame),
    );
    try {
      // 订阅登记在 workspace A；B 侧监听者的合并事件按 workspace 键过滤。
      await facade.subscribeConversationV4({ workspacePath: "/ws-a", sessionId: "sess_s6" });
      await new Promise((resolve) => setTimeout(resolve, 20)); // 等首帧宏任务
      expect(framesB).toHaveLength(0);
    } finally {
      disposableB.dispose();
      facade.dispose();
    }
  });
});

describe("超限帧（R2）", () => {
  const ROWS = 150;
  const ROW_BYTES = 10_000; // 全量 ~1.5MB > 1MiB；60 行尾窗 ~0.6MB 达标。

  function bigSnapshot(sessionId: string): ConversationSnapshot {
    const window = Array.from({ length: ROWS }, (_, index) => rowOf(index + 1, ROW_BYTES));
    return {
      ...buildFactorySnapshot(sessionId, "epoch"),
      seq: 1,
      rows: { window, totalCount: ROWS, firstRowId: 1 },
    };
  }

  it("全量快照超 1MiB：snapshot 帧只带尾窗且 ≤ 上限，totalCount/firstRowId 保留全序，rows/range 能取回更早的行", async () => {
    const fake = createEmitterFakeRuntime(bigSnapshot("sess_r2"));
    const facade = createHarnessRoutingFacade({
      base: createEventOnlyBase(),
      runtime: fake.runtime,
      isHarnessSession: () => true,
      log: () => {},
    });
    const received: ConversationTopicWireFrame[] = [];
    const disposable = facade.onDynamicConversationFrame(WORKSPACE)((wire) =>
      received.push(wire as ConversationTopicWireFrame),
    );
    try {
      const { ack } = await facade.subscribeConversationV4({ ...WORKSPACE, sessionId: "sess_r2" });
      expect(ack.mode).toBe("snapshot");
      await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(1));
      const snapshotFrame = received[0]!;
      // 物理帧不超 UI 组装器的拒收阈值。
      expect(measureTopicNotificationEnvelopeBytes(snapshotFrame).maxBytes).toBeLessThanOrEqual(
        PROTOCOL_V4_LIMITS.maxFrameBytes,
      );
      expect(snapshotFrame.kind).toBe("complete");
      const wireSnapshot = (
        snapshotFrame.frame.payload as { kind: "snapshot"; snapshot: ConversationSnapshot }
      ).snapshot;
      expect(wireSnapshot.rows.window.length).toBe(
        Math.min(PROTOCOL_V4_LIMITS.snapshotTailWindowRows, ROWS),
      );
      expect(wireSnapshot.rows.totalCount).toBe(ROWS);
      expect(wireSnapshot.rows.firstRowId).toBe(1);
      expect(wireSnapshot.rows.window[0]!.rowId).toBe(
        ROWS - PROTOCOL_V4_LIMITS.snapshotTailWindowRows + 1,
      );
      // 更早历史经 rows/range 游标取回。
      const range = (await facade.conversationRowsRangeV4({
        ...WORKSPACE,
        sessionId: "sess_r2",
        beforeRowId: wireSnapshot.rows.window[0]!.rowId,
        limit: 200,
      })) as { rows: Array<{ rowId: number }>; hasMore: boolean };
      expect(range.rows).toHaveLength(ROWS - PROTOCOL_V4_LIMITS.snapshotTailWindowRows);
      expect(range.rows[0]!.rowId).toBe(1);
      expect(v4ConversationRowsRangeResultSchema.safeParse(range).success).toBe(true);
    } finally {
      disposable.dispose();
      facade.dispose();
    }
  });

  it("单行极大（尾窗减到 1 行仍超限）：snapshot 帧分片且每片 ≤ 上限，assembler 可复原", async () => {
    const window = [rowOf(1, 1_200_000)];
    const snapshot = {
      ...buildFactorySnapshot("sess_r2b", "epoch"),
      seq: 1,
      rows: { window, totalCount: 1, firstRowId: 1 },
    };
    const fake = createEmitterFakeRuntime(snapshot);
    const received: ConversationTopicWireCandidate[] = [];
    const frames = createHarnessFrameEmitter({ runtime: fake.runtime, log: () => {} });
    const disposable = frames.event((wire) => received.push(wire));
    try {
      frames.track({ subscriptionId: "sub_big", sessionId: "sess_r2b", workspaceKey: "k" });
      frames.scheduleInitialFrame("sub_big");
      await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2));
      expect(received.every((w) => w.kind === "fragment")).toBe(true);
      for (const wire of received) {
        expect(measureTopicNotificationEnvelopeBytes(wire).maxBytes).toBeLessThanOrEqual(
          PROTOCOL_V4_LIMITS.maxFrameBytes,
        );
      }
    } finally {
      disposable.dispose();
      frames.dispose();
    }
  });

  it("deltas 批量超限：拆成多片按序发出，每片 ≤ 上限", async () => {
    const fake = createEmitterFakeRuntime(buildFactorySnapshot("sess_r2c", "epoch"));
    const frames = createHarnessFrameEmitter({ runtime: fake.runtime, log: () => {} });
    const received: ConversationTopicWireCandidate[] = [];
    const disposable = frames.event((wire) => received.push(wire));
    try {
      frames.track({ subscriptionId: "sub_d", sessionId: "sess_r2c", workspaceKey: "k" });
      frames.scheduleInitialFrame("sub_d");
      await vi.waitFor(() => expect(received.length).toBe(1));
      // ~1.2MB 的 delta 批量（established 订阅）。
      fake.enqueueDeltas(
        Array.from({ length: 2000 }, (_, index) => ({
          op: "row.appended" as const,
          row: rowOf(index + 1, 600),
        })),
      );
      fake.triggerDelta();
      await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(3));
      const fragments = received.slice(1);
      expect(fragments.every((w) => w.kind === "fragment")).toBe(true);
      const logicalIds = new Set(fragments.map((w) => w.logicalFrameId));
      expect(logicalIds.size).toBe(1);
      for (const wire of fragments) {
        expect(measureTopicNotificationEnvelopeBytes(wire).maxBytes).toBeLessThanOrEqual(
          PROTOCOL_V4_LIMITS.maxFrameBytes,
        );
      }
      const counts = new Set(fragments.map((w) => (w.kind === "fragment" ? w.fragmentCount : 0)));
      expect(counts.size).toBe(1);
    } finally {
      disposable.dispose();
      frames.dispose();
    }
  });
});

describe("冷会话识别（R3）", () => {
  it("同一数据目录先后两个 runtime：第二个实例对冷会话 isHarnessSession === true 且对账剔除", async () => {
    const first = runtime!;
    const sessionId = await createHarnessSession("预热");
    await first.closeAll();
    const second = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
      }),
      defaultCwd: process.cwd(),
      store: createHarnessSessionStore({ dir: storeDir!, log: () => {} }),
      log: () => {},
    });
    try {
      await second.warmup();
      expect(second.isHarnessSession(sessionId)).toBe(true);
      expect(second.listSessionIds()).toContain(sessionId);
      // 未加载进内存（getSnapshot undefined）也参与识别与对账剔除。
      expect(second.getSnapshot(sessionId)).toBeUndefined();
      const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
      const facade = createHarnessRoutingFacade({
        base: spy.base,
        runtime: second,
        isHarnessSession: (id) => second.isHarnessSession(id),
        log: () => {},
      });
      await facade.reconcileSessionsIndexV4({
        ...WORKSPACE,
        sessionIds: [sessionId, "sess_foreign"],
      });
      expect(spy.calls).toHaveLength(1);
      expect((spy.calls[0]!.args[0] as { sessionIds: string[] }).sessionIds).toEqual([
        "sess_foreign",
      ]);
    } finally {
      await second.closeAll();
    }
  });
});

describe("订阅加载失败（R4）", () => {
  it("loadPersisted 失败 → reject（固定前缀 + sessionId）、不发 ACK；成功路径 ack.logEpoch 来自快照", async () => {
    const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: () => true,
      log: () => {},
    });
    await expect(
      facade.subscribeConversationV4({ ...WORKSPACE, sessionId: "sess_missing" }),
    ).rejects.toThrow(`${LOAD_FAILED_PREFIX}: sess_missing`);
    expect(spy.calls).toHaveLength(0); // 不回退 base，也不伪造成功。
    // 成功路径：logEpoch 来自快照且非空（UI resync 参数 schema 要求 min(1)）。
    const sessionId = await createHarnessSession("预热");
    expect(runtime!.getSnapshot(sessionId)!.logEpoch).not.toBe("");
    const { ack } = await facade.subscribeConversationV4({ ...WORKSPACE, sessionId });
    expect(ack.logEpoch).toBe(runtime!.getSnapshot(sessionId)!.logEpoch);
    await runtime!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
  });
});

describe("commands/query（R5）", () => {
  it("null 键先查 runtime 全局桶（createSession ACK 可查），混合键结果严格按请求序", async () => {
    const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
    // 定制 base 的 query：记录调用并按收到的键逐个回 unknown（可观测 base 实际查了哪些键）。
    (spy.base as unknown as Record<string, unknown>).queryConversationCommandsV4 = (params: {
      commands: Array<{ sessionId: string | null; commandId: string }>;
    }) => {
      spy.calls.push({
        method: "queryConversationCommandsV4",
        args: [params],
        thisArg: spy.base,
        result: null,
      });
      return Promise.resolve({
        results: params.commands.map((key) => ({ key, result: "unknown" as const })),
      });
    };
    const facade = createHarnessRoutingFacade({
      base: spy.base,
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const createEnvelope = envelopeOf({
      type: "createSession",
      payload: { workspaceId: "ws_test", config: { harness: { id: "echo" } } },
    });
    const createAck = await facade.sendConversationCommandV4({
      ...WORKSPACE,
      envelope: createEnvelope,
    });
    expect(createAck.status).toBe("accepted");
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    const commands = [
      { sessionId: null, commandId: createEnvelope.commandId }, // runtime 全局桶命中
      { sessionId, commandId: "cmd_missing" }, // harness 键未命中 → unknown
      { sessionId: "sess_base_side", commandId: "c1" }, // base 键
      { sessionId: null, commandId: createEnvelope.commandId }, // 再次命中
    ];
    const result = await facade.queryConversationCommandsV4({ commands });
    // 修复前：null 键一律透传 base 且结果按「base 在前」拼接，顺序错位、create ACK 查不到。
    expect(result.results.map((item) => item.key)).toEqual(commands);
    expect(result.results[0]!.result).toMatchObject({ status: "accepted" });
    expect(result.results[1]!.result).toBe("unknown");
    expect(result.results[2]!.result).toBe("unknown");
    expect(result.results[3]!.result).toMatchObject({ status: "accepted" });
    // base 只被查了真正与 runtime 无关的那一个键。
    const baseQueryCall = spy.calls.find((call) => call.method === "queryConversationCommandsV4");
    expect(baseQueryCall).toBeDefined();
    expect(
      (baseQueryCall!.args[0] as { commands: Array<{ sessionId: string | null }> }).commands,
    ).toEqual([{ sessionId: "sess_base_side", commandId: "c1" }]);
    await runtime!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
  });
});

describe("协议空值组与打开会话链路（R6/R7）", () => {
  it("14 个空值组方法与 commands/query 在 harness 会话上的返回值过对应 result schema", async () => {
    const sessionId = await createHarnessSession("预热");
    const facade = createHarnessRoutingFacade({
      base: createEventOnlyBase(),
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const record = facade as unknown as Record<string, (params: unknown) => Promise<unknown>>;
    const cases: Array<[string, unknown, { safeParse(value: unknown): { success: boolean } }]> = [
      ["conversationPlansV4", { ...WORKSPACE, sessionId }, v4ConversationPlansResultSchema],
      [
        "conversationInputPredictionV4",
        { ...WORKSPACE, sessionId, requestId: "r1", revision: 0 },
        v4ConversationInputPredictionResultSchema,
      ],
      [
        "conversationFileChangesV4",
        { ...WORKSPACE, sessionId },
        v4ConversationFileChangesResultSchema,
      ],
      [
        "conversationFileRewindPreviewV4",
        { ...WORKSPACE, sessionId },
        v4ConversationFileRewindPreviewResultSchema,
      ],
      [
        "conversationWorkflowRunEventsV4",
        { ...WORKSPACE, sessionId, runId: "run1" },
        v4ConversationWorkflowRunEventsResultSchema,
      ],
      [
        "conversationWorkflowRunsV4",
        { ...WORKSPACE, sessionId },
        v4ConversationWorkflowRunsResultSchema,
      ],
      [
        "conversationWorkflowRunArtifactsV4",
        { ...WORKSPACE, sessionId, runId: "run1" },
        v4ConversationWorkflowRunArtifactsResultSchema,
      ],
      [
        "conversationWorkflowRunArtifactDataV4",
        { ...WORKSPACE, sessionId, runId: "run1", artifactId: "a1" },
        v4ConversationWorkflowRunArtifactDataResultSchema,
      ],
      [
        "conversationWorkflowRunArtifactReadV4",
        { ...WORKSPACE, sessionId, runId: "run1", artifactId: "a1" },
        v4ConversationWorkflowRunArtifactReadResultSchema,
      ],
      [
        "conversationWorkflowRunWorkspaceV4",
        { ...WORKSPACE, sessionId, runId: "run1" },
        v4ConversationWorkflowRunWorkspaceResultSchema,
      ],
      [
        "conversationWorkflowRunNodeResultV4",
        { ...WORKSPACE, sessionId, runId: "run1", nodeId: "n1" },
        v4ConversationWorkflowRunNodeResultResultSchema,
      ],
      [
        "backgroundBashOutputV4",
        { ...WORKSPACE, sessionId, workId: "w1" },
        backgroundBashOutputResultSchema,
      ],
      [
        "conversationAttachmentReadV4",
        { ...WORKSPACE, sessionId, attachmentId: "att1" },
        v4ConversationAttachmentReadResultSchema,
      ],
      [
        "conversationAttachmentStatV4",
        { ...WORKSPACE, sessionId, attachmentId: "att1" },
        v4ConversationAttachmentStatResultSchema,
      ],
    ];
    for (const [method, params, schema] of cases) {
      const result = await record[method](params);
      const parsed = schema.safeParse(result);
      expect(parsed.success, `${method} result schema`).toBe(true);
    }
    const query = await facade.queryConversationCommandsV4({
      commands: [{ sessionId, commandId: "cmd_x" }],
    });
    expect(commandsQueryResultSchema.safeParse(query).success).toBe(true);
    await runtime!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
  });

  it("打开会话链路：readSession/resumeSession 过旧协议快照 schema，其余返回合法空值", async () => {
    const sessionId = await createHarnessSession("预热");
    const facade = createHarnessRoutingFacade({
      base: createEventOnlyBase(),
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    const record = facade as unknown as Record<string, (params: unknown) => Promise<unknown>>;
    const read = (await record.readSession({ ...WORKSPACE, sessionId })) as unknown;
    expect(zcodeSessionStateSnapshotSchema.safeParse(read).success).toBe(true);
    const resumed = (await record.resumeSession({ ...WORKSPACE, sessionId })) as unknown;
    expect(zcodeSessionStateSnapshotSchema.safeParse(resumed).success).toBe(true);
    // V4 → 旧协议映射的关键字段。
    const v4 = runtime!.getSnapshot(sessionId)!;
    const legacy = read as { session: { sessionId: string; title: string; status: string } };
    expect(legacy.session.sessionId).toBe(sessionId);
    expect(legacy.session.title).toBe(v4.meta.title);
    expect(await record.closeSession({ ...WORKSPACE, sessionId })).toBe(true);
    const subagents = await record.listSessionSubagents({
      ...WORKSPACE,
      sessionId,
      endedLimit: 10,
    });
    expect(subagents).toEqual({
      revision: 0,
      childSessionIds: [],
      running: [],
      ended: { total: 0, items: [] },
    });
    expect(zcodeSessionSubagentsResultSchema.safeParse(subagents).success).toBe(true);
    const usage = await record.getTaskTokenUsage({ ...WORKSPACE, sessionId });
    expect(zcodeTaskTokenUsageResultSchema.safeParse(usage).success).toBe(true);
    const debug = await record.readSessionDebug({ ...WORKSPACE, sessionId });
    expect(sessionDebugSnapshotSchema.safeParse(debug).success).toBe(true);
    expect(await record.readSessionMessages({ ...WORKSPACE, sessionId, limit: 10 })).toEqual([]);
    await runtime!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
  });

  it("阶段 1 旧格式文件（无 setHarness delta）加载后补写 config.harness 并落盘", async () => {
    const sessionId = "sess_legacy1";
    const meta = {
      type: "meta",
      sessionId,
      harnessId: "echo",
      harnessName: "Echo",
      cwd: process.cwd(),
      createdAt: 1,
      title: "旧会话",
      titleSource: "custom",
    };
    const legacyDelta = {
      type: "delta",
      delta: { op: "state.updated", patch: { meta: { title: "旧会话", titleSource: "custom" } } },
    };
    await writeFile(
      path.join(storeDir!, `${sessionId}.jsonl`),
      `${JSON.stringify(meta)}\n${JSON.stringify(legacyDelta)}\n`,
      "utf8",
    );
    const snapshot = await runtime!.loadPersisted(sessionId);
    expect(snapshot).toBeDefined();
    expect(snapshot!.config.harness).toMatchObject({ id: "echo", name: "Echo" });
    // 落盘：文件里出现了补写的 harness delta（写入是异步的，等待其完成）。
    await vi.waitFor(async () => {
      const raw = await readFile(path.join(storeDir!, `${sessionId}.jsonl`), "utf8");
      expect(raw).toContain('"harness"');
    });
    // 全新 runtime 实例从文件重放仍能得到 harness 字段。
    const second = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
      }),
      defaultCwd: process.cwd(),
      store: createHarnessSessionStore({ dir: storeDir!, log: () => {} }),
      log: () => {},
    });
    try {
      await second.warmup();
      const again = await second.loadPersisted(sessionId);
      expect(again!.config.harness).toMatchObject({ id: "echo", name: "Echo" });
    } finally {
      await second.closeAll();
    }
  });
});

describe("预热窗口与停机路径（增量复审）", () => {
  it("预热窗口内（store.list 尚未返回）的对账：先等预热落定再剔除，冷 harness ID 不被送往 base", async () => {
    const sessionId = await createHarnessSession("预热窗口");
    await runtime!.closeAll();
    // 让 store.list() 延迟 300ms，模拟「启动窗口内到达」的对账请求。
    const realStore = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    const delayedStore: ReturnType<typeof createHarnessSessionStore> = {
      ...realStore,
      list: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return realStore.list();
      },
    };
    const second = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
      }),
      defaultCwd: process.cwd(),
      store: delayedStore,
      log: () => {},
    });
    try {
      // 此刻预热尚未落定：冷会话还不在已知集合里。
      expect(second.isHarnessSession(sessionId)).toBe(false);
      const spy = createSpyBase(Object.keys(AGENT_SERVICE_METHOD_ROUTING));
      const facade = createHarnessRoutingFacade({
        base: spy.base,
        runtime: second,
        isHarnessSession: (id) => second.isHarnessSession(id),
        log: () => {},
      });
      // 不显式 await warmup：对账入口必须自己等待预热。
      await facade.reconcileSessionsIndexV4({
        ...WORKSPACE,
        sessionIds: [sessionId, "sess_foreign"],
      });
      expect(spy.calls).toHaveLength(1);
      expect((spy.calls[0]!.args[0] as { sessionIds: string[] }).sessionIds).toEqual([
        "sess_foreign",
      ]);
    } finally {
      await second.closeAll();
    }
  });

  it("真实停机路径 disposeAllAndWait：先摘 harness 订阅（计数归零）再调 base 的同名方法", async () => {
    const sessionId = await createHarnessSession("停机路径");
    let baseDisposeAllAndWait = 0;
    const base = {
      ...createEventOnlyBase(),
      disposeAllAndWait: async () => {
        baseDisposeAllAndWait += 1;
      },
    } as unknown as IZCodeAgentService;
    const facade = createHarnessRoutingFacade({
      base,
      runtime: runtime!,
      isHarnessSession: (id) => runtime!.isHarnessSession(id),
      log: () => {},
    });
    await facade.subscribeConversationV4({ ...WORKSPACE, sessionId });
    expect(facade.harnessSubscriptionCount(sessionId)).toBe(1);
    // disposeAllAndWait 不在 IZCodeAgentService 接口上（上游按结构化可选属性访问）。
    await (facade as unknown as { disposeAllAndWait: () => Promise<void> }).disposeAllAndWait();
    expect(facade.harnessSubscriptionCount(sessionId)).toBe(0);
    expect(baseDisposeAllAndWait).toBe(1);
  });
});
