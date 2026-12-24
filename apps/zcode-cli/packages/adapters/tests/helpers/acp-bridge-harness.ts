import {
  client,
  ndJsonStream,
  type ActiveSession,
  type StopReason,
  type Stream,
} from "@agentclientprotocol/sdk";
import { fileURLToPath } from "node:url";
import {
  createAcpBridgeAgent,
  type AcpBridgeAgent,
  type AcpSpawnSpec,
} from "../../src/acp/index.js";
import {
  createWireShapeRecorder,
  type WireShapeRecorder,
  type WireShapeStats,
} from "./acp-wire-shape-recorder.js";

// 桥端到端集成测试共用工装：进程内用 ndJsonStream + 两对 TransformStream 交叉
// 对接桥的 AgentApp 与 SDK 的 ClientApp（覆盖真实 NDJSON wire 层），app-server 用
// tests/fixtures/fake-app-server.mjs 按场景回放 zcode session/event。
// 注意：直接 import src（不是 @zcode/adapters/acp）——后者指向 dist 构建产物，
// 测试必须对当前源码生效。
//
// 每条连接同时挂一个出站形状录制器（acp-wire-shape-recorder.ts）：桥 → 客户端的
// 每一帧都过 SDK 自带 zod schema + 键集白名单，违例只收集不阻断（既有用例行为
// 不变）；新用例经 wireShape() 断言违例为空与覆盖矩阵。

export const fixturePath = fileURLToPath(
  new URL("../fixtures/fake-app-server.mjs", import.meta.url),
);

/** 客户端会话记录与可注入的反向请求应答。 */
export interface Harness {
  bridge: AcpBridgeAgent;
  /** spawnAppServer 的调用计数（并发去重 / spawn 失败重试断言用）。 */
  spawnCalls: { count: number };
  /** connectBridge 内部 initialize 的完整响应（声明矩阵断言用）。 */
  initializePromise: Promise<Record<string, unknown>>;
  /** connectBridge 内部 session/new 的完整响应（modes/configOptions 断言用）。 */
  newSessionPromise: Promise<Record<string, unknown>>;
  /** 默认会话的 sessionId（session/new 响应的 sessionId 字段）。 */
  sessionIdPromise: Promise<string>;
  updates: Array<Record<string, unknown>>;
  permissionRequests: Array<Record<string, unknown>>;
  elicitationRequests: Array<Record<string, unknown>>;
  setPermissionReply(reply: unknown): void;
  /** 权限应答延迟（毫秒）：模拟真人等待，覆盖 app-server 重宣告窗口。 */
  setPermissionReplyDelay(ms: number): void;
  setElicitationReply(reply: unknown): void;
  /** 直接向 agent 发任意请求（set_mode/set_config_option/session/load 等用）。 */
  request(method: string, params: unknown): Promise<unknown>;
  prompt(sessionId: string, text: string): Promise<{ stopReason: StopReason }>;
  /** session/prompt 携带自定义内容块（embedded resource / resource_link 等用）。 */
  promptBlocks(
    sessionId: string,
    blocks: Array<Record<string, unknown>>,
  ): Promise<{ stopReason: StopReason }>;
  cancel(sessionId: string): Promise<void>;
  promptUnknown(sessionId: string): Promise<{ stopReason: StopReason }>;
  /** 出站形状录制器的统计（违例 / 未校验 / 覆盖矩阵）。 */
  wireShape(): WireShapeStats;
  /** 录制器本体（断言覆盖键、直接喂帧自证用）。 */
  recorder: WireShapeRecorder;
}

export function sessionUpdateKinds(harness: Harness): string[] {
  return harness.updates.map((update) => {
    const inner = update.update as { sessionUpdate?: string } | undefined;
    return inner?.sessionUpdate ?? "";
  });
}

/**
 * 走 SDK 官方客户端路径（connectWith + buildSession().start()）的连接工装：session
 * 的 update 经 SessionUpdateRouter 按 sessionId 路由（先于响应到达的通知会被路由层
 * 静默丢弃），用于断言「通知与 session/new 响应的上线顺序」这类裸 onNotification
 * 观察不到的行为。连接保持打开直到 finish()。
 */
export interface ActiveSessionHarness {
  bridge: AcpBridgeAgent;
  spawnCalls: { count: number };
  session: ActiveSession;
  /** 向 agent 发任意请求（session/load、session/resume 等连接级请求用）。 */
  request(method: string, params: unknown): Promise<unknown>;
  /** 结束 connectWith 的 op（连接关闭 → 桥自动 dispose）。 */
  finish(): void;
  /** 出站形状录制器的统计（违例 / 未校验 / 覆盖矩阵）。 */
  wireShape(): WireShapeStats;
}

export async function connectActiveSession(options: {
  scenario: string;
  clientCapabilities?: Record<string, unknown>;
  /** 开启 fixture 的请求记录 echo（经 text_delta 回传 { tag: "requests" }）。 */
  echo?: boolean;
}): Promise<ActiveSessionHarness> {
  const spawnCalls = { count: 0 };
  const spawnAppServer = (): AcpSpawnSpec => ({
    command: process.execPath,
    args: [fixturePath, "--scenario", options.scenario, ...(options.echo ? ["--echo", "1"] : [])],
  });
  const bridge = createAcpBridgeAgent({
    spawnAppServer,
    agentVersion: "test",
    log: () => {},
  });
  const clientApp = client();
  clientApp.onRequest(
    "session/request_permission",
    () =>
      ({
        outcome: { outcome: "selected", optionId: "allow_once" },
      }) as never,
  );
  clientApp.onRequest(
    "elicitation/create",
    () =>
      ({
        action: "accept",
        content: { q0: "Blue" },
      }) as never,
  );

  // 两对交叉的 NDJSON 流（与 connectBridge 同构）；录制器旁路在桥出站侧（客户端读
  // 之前）与客户端出站侧（建 id → method 表）。
  const recorder = createWireShapeRecorder();
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  // 桥写 toAgent.writable → 出站录制 → 客户端从 toAgent.readable 读。
  // 客户端写 toClient.writable → 入站录制 → 桥从 toClient.readable 读。
  const agentStream: Stream = ndJsonStream(
    toAgent.writable,
    toClient.readable.pipeThrough(recorder.inboundTap()),
  );
  const clientStream: Stream = ndJsonStream(
    toClient.writable,
    toAgent.readable.pipeThrough(recorder.outboundTap()),
  );
  bridge.connect(agentStream);

  let sessionReady: (session: ActiveSession) => void = () => {};
  let finishOp: (() => void) | undefined;
  const sessionPromise = new Promise<ActiveSession>((resolve) => {
    sessionReady = resolve;
  });
  /** connectWith 回调的 client context：连接级请求（session/load 等）经它发出。 */
  let clientContext: { request(method: string, params: unknown): Promise<unknown> } | undefined;
  void clientApp
    .connectWith(clientStream, async (cx) => {
      clientContext = cx;
      await cx.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...options.clientCapabilities,
        },
      } as never);
      const session = await cx
        .buildSession({
          cwd: process.cwd(),
          mcpServers: [],
        })
        .start();
      sessionReady(session);
      // op 挂起保持连接：测试结束后 finish() 放行，连接关闭即桥 dispose。
      await new Promise<void>((resolve) => {
        finishOp = resolve;
      });
      return session;
    })
    .catch(() => {});
  const session = await sessionPromise;
  return {
    bridge,
    spawnCalls,
    session,
    request: (method, params) => {
      if (!clientContext) throw new Error("acp bridge harness: client context not connected");
      return clientContext.request(method, params) as Promise<unknown>;
    },
    finish: () => {
      finishOp?.();
      finishOp = undefined;
    },
    wireShape: () => recorder.stats(),
  };
}

/** 收集 agent_message_chunk 的文本。 */
export function chunkTexts(harness: Harness): string[] {
  return harness.updates
    .filter(
      (update) =>
        (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
    )
    .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "");
}

/** 读 permission/ask 场景里 fixture 带回应答的 text_delta（恰一条）。 */
export function answerFromChunks(harness: Harness): unknown {
  const texts = chunkTexts(harness);
  if (texts.length !== 1) {
    throw new Error(`expected exactly one agent_message_chunk, got ${texts.length}`);
  }
  return JSON.parse(texts[0]!);
}

/** echo 通道（fixture --echo）回传的一条请求记录（夹具记下的 id/method/params）。 */
export interface EchoedRequest {
  id?: unknown;
  method?: string;
  params?: unknown;
}

/**
 * fixture 经 text_delta 回传的全部请求记录（须 connectBridge({ echo: true })）。每次
 * echo 都是夹具 receivedRequests 的全量快照，同一请求会重复出现——只适合做存在性
 * 与形状断言（如「session/stop 带 id」），不要按条数断言。
 */
export function echoedRequests(harness: Pick<Harness, "updates">): EchoedRequest[] {
  const records: EchoedRequest[] = [];
  for (const update of harness.updates) {
    const kind = (update.update as { sessionUpdate?: string })?.sessionUpdate;
    if (kind !== "agent_message_chunk") continue;
    const text = (update.update as { content?: { text?: string } }).content?.text ?? "";
    let parsed: { tag?: string; requests?: EchoedRequest[] } | undefined;
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      continue;
    }
    if (parsed?.tag !== "requests") continue;
    records.push(...(parsed.requests ?? []));
  }
  return records;
}

export const ALL_SCENARIOS_CAPABILITIES = {
  // 桥要求 elicitation.form 声明才转发 interaction/requestUserInput。
  elicitation: { form: {} },
  // notice 需要 session.notices 能力（SDK Notice 文档要求；测试里显式声明）。
  // compaction_update 同为能力门禁更新（SDK CompactionUpdate 文档），一并声明。
  session: { notices: {}, compaction: {} },
};

export function connectBridge(options: {
  scenario: string;
  clientCapabilities?: Record<string, unknown>;
  /** 传给 session/new 的 mcpServers（缺省 []，保持 flow 用例行为）。 */
  mcpServers?: unknown[];
  /** fixture 的 --settings 参数：default | no-thought | none（缺省不传 = default）。 */
  settings?: string;
  /**
   * 开启 fixture 的请求记录 echo（经 text_delta 回传 { tag: "requests" }）。echo
   * 会混入 chunk 流，flow 场景的 chunk 断言不受污染，只有需要断言「app-server
   * 实际收到什么」的用例才开启。
   */
  echo?: boolean;
  /** Web server 宿主注入：app-server 启动后、首个会话请求前被 await。 */
  prepareAppServer?: (appServer: {
    request(method: string, params: unknown): Promise<unknown>;
  }) => Promise<void>;
  /** interaction/requestProviderRuntimeHeaders 的代答通道（缺省桥回 -32601）。 */
  resolveProviderRuntimeHeaders?: (
    params: unknown,
  ) => Promise<
    | { ok: true; result: { headersApplied: true; requestAuth: unknown } }
    | { ok: false; result: { headersApplied: false; errorMessage: string } }
    | { ok: false; error: { code: number; message: string } }
  >;
  /**
   * spawnAppServer 返回的 spawn env（Web server 宿主形态）。夹具经 --probe-env
   * 把该占位值回传（见 acp-bridge-spawn-env.test.ts）。
   */
  spawnEnv?: Record<string, string | undefined>;
  /** 夹具 --probe-env 的变量名：echo 时回传 process.env[该名]（仅此一个变量）。 */
  probeEnvName?: string;
  /** spawnAppServer 每次被调用时计数（并发去重断言用），返回值上可读。 */
  spawnCalls?: { count: number };
  /** 每次 spawnAppServer 前的延迟（毫秒）：让并发请求在启动窗口内重叠。 */
  spawnDelayMs?: number;
  /** 返回非 undefined 时 spawnAppServer 以该错误失败（reject/throw，可随时撤除重试）。 */
  spawnError?: () => Error | undefined;
  /**
   * 覆盖 spawnAppServer 的返回（完整替换 command/args）：用于模拟指向不存在可执行
   * 文件的 spawn spec（F8c 的 ENOENT 自愈用例），返回 undefined 时回落正常夹具。
   */
  spawnOverride?: () => { command: string; args: string[] } | undefined;
  /**
   * 每条 session/update 通知的观察口（updates 数组不记录与请求响应的相对顺序；
   * load 回放时序用例据此把通知与 RESPONSE 标记编进同一条时间线）。
   */
  onUpdate?: (update: Record<string, unknown>) => void;
  /** 透传给 fixture 的额外参数（--pending-turn / --slow-bind 等行为开关）。 */
  extraArgs?: string[];
  /** 桥的诊断日志观察口（缺省丢弃；ZCODE_ACP_USAGE_LOG 告警用例断言文案）。 */
  onLog?: (message: string) => void;
}): Harness {
  const spawnCalls = options.spawnCalls ?? { count: 0 };
  const spawnSpec = (): AcpSpawnSpec => ({
    command: process.execPath,
    args: [
      fixturePath,
      "--scenario",
      options.scenario,
      ...(options.settings ? ["--settings", options.settings] : []),
      ...(options.echo ? ["--echo", "1"] : []),
      // 回传指定 env 的当前值（测试自设的占位值；不传该参数夹具不回传任何 env）。
      ...(options.spawnEnv && options.probeEnvName ? ["--probe-env", options.probeEnvName] : []),
      ...(options.extraArgs ?? []),
    ],
    ...(options.spawnEnv ? { env: options.spawnEnv } : {}),
  });
  const spawnAppServer = (): AcpSpawnSpec | Promise<AcpSpawnSpec> => {
    spawnCalls.count += 1;
    const fail = options.spawnError?.();
    if (fail) throw fail;
    const override = options.spawnOverride?.();
    if (override) return override;
    if (options.spawnDelayMs) {
      return new Promise<AcpSpawnSpec>((resolve, reject) =>
        setTimeout(() => {
          const delayedFail = options.spawnError?.();
          if (delayedFail) reject(delayedFail);
          else resolve(spawnSpec());
        }, options.spawnDelayMs),
      );
    }
    return spawnSpec();
  };
  const bridge = createAcpBridgeAgent({
    spawnAppServer,
    agentVersion: "test",
    log: (message) => options.onLog?.(message),
    ...(options.prepareAppServer ? { prepareAppServer: options.prepareAppServer } : {}),
    ...(options.resolveProviderRuntimeHeaders
      ? { resolveProviderRuntimeHeaders: options.resolveProviderRuntimeHeaders }
      : {}),
  });

  let permissionReply: unknown = { outcome: { outcome: "selected", optionId: "allow_once" } };
  let elicitationReply: unknown = { action: "accept", content: { q0: "Blue" } };
  /** 权限应答的延迟（毫秒）：模拟真人等待，让 app-server 的重宣告落在等待期内。 */
  let permissionDelayMs = 0;

  const clientApp = client();
  const updates: Array<Record<string, unknown>> = [];
  const permissionRequests: Array<Record<string, unknown>> = [];
  const elicitationRequests: Array<Record<string, unknown>> = [];

  clientApp.onNotification("session/update", (context) => {
    const params = context.params as unknown as Record<string, unknown>;
    updates.push(params);
    options.onUpdate?.(params);
  });
  clientApp.onRequest("session/request_permission", (context) => {
    permissionRequests.push(context.params as unknown as Record<string, unknown>);
    return (async () => {
      if (permissionDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, permissionDelayMs));
      }
      return permissionReply;
    })() as never;
  });
  clientApp.onRequest("elicitation/create", (context) => {
    elicitationRequests.push(context.params as unknown as Record<string, unknown>);
    return elicitationReply as never;
  });

  // 两对交叉的 NDJSON 流：桥写 → 客户端读，客户端写 → 桥读。录制器旁路接在桥的
  // 出站侧（客户端读之前）与客户端的出站侧（建 id → method 表）；缺省开启，所有
  // 现有用例因此都走校验，但违例只是收集，不让用例失败。
  const recorder = createWireShapeRecorder();
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const agentStream: Stream = ndJsonStream(
    toAgent.writable,
    toClient.readable.pipeThrough(recorder.inboundTap()),
  );
  const clientStream: Stream = ndJsonStream(
    toClient.writable,
    toAgent.readable.pipeThrough(recorder.outboundTap()),
  );
  bridge.connect(agentStream);
  const clientConnection = clientApp.connect(clientStream);

  const initializePromise = (async () =>
    (await clientConnection.agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...options.clientCapabilities,
      },
    } as never)) as unknown as Record<string, unknown>)();

  const newSessionPromise = (async () => {
    await initializePromise;
    return (await clientConnection.agent.request("session/new", {
      cwd: process.cwd(),
      mcpServers: options.mcpServers ?? [],
    } as never)) as unknown as Record<string, unknown>;
  })();
  // 用例可能只 await sessionIdPromise / initializePromise；先挂一个分支避免另一条
  // promise 的 rejection 变成 unhandled rejection（await 原始 promise 的测试不受影响）。
  void initializePromise.catch(() => {});
  void newSessionPromise.catch(() => {});

  const sessionIdPromise = (async () => {
    const created = await newSessionPromise;
    return created.sessionId as string;
  })();
  // 三条 promise 互为派生，用例可能只 await 其中一条；各挂一个分支避免其余
  // rejection 变成 unhandled（await 原始 promise 的用例不受影响）。
  void sessionIdPromise.catch(() => {});

  return {
    bridge,
    /** spawnAppServer 的调用计数（并发去重 / 重试断言用）。 */
    spawnCalls,
    initializePromise,
    newSessionPromise,
    sessionIdPromise,
    updates,
    permissionRequests,
    elicitationRequests,
    setPermissionReply: (reply) => {
      permissionReply = reply;
    },
    setPermissionReplyDelay: (ms) => {
      permissionDelayMs = ms;
    },
    setElicitationReply: (reply) => {
      elicitationReply = reply;
    },
    request: (method, params) =>
      clientConnection.agent.request(method, params as never) as Promise<unknown>,
    prompt: (sessionId, text) =>
      clientConnection.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      } as never) as Promise<{ stopReason: StopReason }>,
    promptBlocks: (sessionId, blocks) =>
      clientConnection.agent.request("session/prompt", {
        sessionId,
        prompt: blocks,
      } as never) as Promise<{ stopReason: StopReason }>,
    cancel: async (sessionId) => {
      await clientConnection.agent.notify("session/cancel", { sessionId } as never);
    },
    promptUnknown: (sessionId) =>
      clientConnection.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "hi" }],
      } as never) as Promise<{ stopReason: StopReason }>,
    wireShape: () => recorder.stats(),
    recorder,
  };
}
