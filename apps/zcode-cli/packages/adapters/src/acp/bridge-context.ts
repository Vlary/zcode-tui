import type { StopReason } from "@agentclientprotocol/sdk";
import {
  readContextWindowSizeEnv,
  ZCodeAppServerClient,
  type AcpClientLike,
  type ClientCapabilitiesWire,
} from "./app-server-client.js";
import type { BridgeSessionState } from "./session-events.js";

/** spawnAppServer 的返回：子进程命令与可选 spawn env（undefined 值键等同删除）。 */
export interface AcpSpawnSpec {
  command: string;
  args: readonly string[];
  /**
   * **完整 spawn env**：宿主（serverAcp.ts）按 host 进程管理器同款次序
   * （sanitizeZCodeRuntimeEnv(process.env) → ZCODE_RUNTIME_ENV → resolveSpawnEnv
   * 结果）组装好后传入，本桥原样交给 child_process.spawn；组装所需的 shared 依赖
   * 留在宿主侧（acp-bridge 模块清单 requires 为空）。undefined 值的键由 spawn 剔除。
   * 缺省 = 子进程继承宿主 process.env（stdio 宿主现状）。
   */
  env?: Record<string, string | undefined>;
}

/** 工厂注入项：app-server 子进程命令、版本与诊断日志由宿主形态决定。 */
export interface AcpBridgeAgentDeps {
  /**
   * 按 session/new 请求的工作目录解析 app-server 子进程命令；同步或异步皆可，
   * reject 时 session/new（load）以该错误失败。Web server 宿主借异步返回解析
   * spawn env（serverAcp.ts），stdio 宿主保持同步返回、不带 env。
   */
  spawnAppServer(cwd: string): AcpSpawnSpec | Promise<AcpSpawnSpec>;
  /** initialize 回报的 agent 版本（stdio 命令是 CLI 版本，server 端点是 server 版本）。 */
  readonly agentVersion: string;
  /** 诊断日志：stdio 命令写 stderr，server 端点写 server 日志。 */
  log(message: string): void;
  /**
   * 按会话 cwd 派生 remote workspace identity（2026-11-23 workspace 归属修复：
   * standalone server 注入 buildServerRemoteWorkspaceIdentity(serverId, cwd)，让
   * ACP 会话与 Web/手机入口落到同一 identity key，CLI 持久归属校验不再因 path key
   * 报 not owned）。stdio 宿主（本地编辑器）缺省不注入，保持 path 归属。
   */
  buildWorkspaceIdentity?(cwd: string): string | undefined;
  /**
   * 每次 session/new / session/load 放行会话请求前被 await（Web server 宿主在此同步
   * 账户模型配置；核心 revision 记账去重，未变更不重发）。app-server 刚 spawn 的
   * 首次调用即启动同步。抛错只记日志，不阻断。
   */
  prepareAppServer?(appServer: {
    request(method: string, params: unknown): Promise<unknown>;
  }): Promise<void>;
  /**
   * interaction/requestProviderRuntimeHeaders 的解析通道；缺省回 -32601（stdio 宿主
   * 现状）。宿主注入时结果原样映射为 RPC 应答：applied → result；rejected →
   * result.headersApplied:false；invalidParams → -32602；configNetworkError →
   * ZCODE_PROVIDER_CONFIG_NETWORK_ERROR（配置读取网络故障，与 host 相同码）；
   * networkError（换证传输故障）→ ZCODE_PROVIDER_PROJECT_TOKEN_NETWORK_ERROR。
   */
  resolveProviderRuntimeHeaders?(
    params: unknown,
  ): Promise<
    | { ok: true; result: { headersApplied: true; requestAuth: unknown } }
    | { ok: false; result: { headersApplied: false; errorMessage: string } }
    | { ok: false; error: { code: number; message: string } }
  >;
}

// ============================================================
// ACP 桥的共享可变状态收口（bridge context）
// ============================================================
// createAcpBridgeAgent 的会话表、当前 app-server/client 连接、prompt 兜底 timer
// 集合、反向请求去重表、disposed 标记等可变状态全部收口到本 context，按职责拆出
// 的模块（server-requests / session-settings / session-lifecycle）通过显式参数
// 引用同一个 context 实例；index.ts 负责 context 的创建、行为函数（hooks）的
// 注册与 AgentApp 组装。不做模块级可变全局——每个工厂实例一个 context，多连接
// 场景按连接分域的语义不变。

/**
 * index.ts 注册、子模块消费的行为钩子（晚绑定：创建 context 后由 index 填充，
 * 全部 hook 在任何 app.onRequest 触发前就绪）。
 */
export interface AcpBridgeContextHooks {
  /** 普通 Error 统一包 RequestError.internalError（SDK 序列化只留 "Internal error"）。 */
  wrapBridgeError(error: unknown, context: string): Error;
  /** turn 终态统一收尾（failed 以 RequestError reject，completed/cancelled resolve）。 */
  settleTurn(
    state: BridgeSessionState,
    outcome:
      | { kind: "completed"; stopReason?: StopReason }
      | { kind: "failed"; errorText?: string },
  ): void;
  /** 清掉一个会话上的所有兜底 timer（prompt 10min / cancel 10s）。 */
  clearSessionTimers(state: BridgeSessionState): void;
  /** app-server 退出：reject 全部在途 prompt、清 timer、清会话投影。 */
  handleAppServerExit(code: number | null): void;
  /** app-server 通知入口（state.updated / session/event）。 */
  forwardNotification(method: string, params: unknown): void;
  /** app-server 反向请求入口（权限 / 用户输入 / 运行时偏好）。 */
  handleServerRequest(method: string, id: number | string, params: unknown): void;
}

export interface AcpBridgeRuntimeContext {
  readonly deps: AcpBridgeAgentDeps;
  /** 会话投影表（sessionId → 桥侧状态），按工厂实例分域。 */
  readonly sessions: Map<string, BridgeSessionState>;
  /** prompt 兜底 timer 集合（断连/宿主退出时统一清理）。 */
  readonly promptTimeouts: Set<ReturnType<typeof setTimeout>>;
  /**
   * M1：已向客户端转发的反向请求（按业务 requestId 去重）。app-server 等待应答
   * 期间会重发同一业务请求（bootstrap server.ts:1188-1226，每次换新 JSON-RPC id、
   * 间隔 1s 起翻倍到 10s，params 不变）；同一 requestId 只向客户端转发一次、只
   * 应答首个协议 id（server.ts:1256-1270 应答首个 id 后经 cleanupClientRequest
   * 清掉全部 requestKeys，后续 id 的应答被忽略）。
   */
  readonly pendingServerRelays: Map<
    string,
    { serverId: number | string; timer: ReturnType<typeof setTimeout> }
  >;
  /** session/load / session/resume 并发去重：键为 `load:<id>` / `resume:<id>`。 */
  readonly loadInflight: Map<string, Promise<Record<string, unknown>>>;
  /**
   * session/load 回放窗口的实时事件缓冲（sessionId → 缓冲）：load 从发起
   * read/resume 起到回放发送完之间，该会话的实时 session/update 不直发、按序缓冲
   * （index.ts 的 emitSessionUpdate 判断），回放发送完（或 load 失败放行）后由
   * session-lifecycle flush——否则 await 期间到达的实时增量会排到历史之前，客户端
   * 的消息顺序错乱。会话维度分域，不影响其它会话。
   */
  readonly loadReplayBuffers: Map<string, Array<Record<string, unknown>>>;
  /** usage_update 的 size 兜底来源（ZCODE_ACP_CONTEXT_WINDOW_SIZE，创建时读一次）。 */
  readonly contextWindowSizeFromEnv: number | undefined;
  /** 当前 app-server 子进程连接（undefined = 未 spawn / 已退出 / 已回收）。 */
  server?: ZCodeAppServerClient;
  /** 当前 ACP 客户端连接（undefined = 连接未建立 / 已断开）。 */
  client?: AcpClientLike;
  /** initialize 的 clientCapabilities（宽松读取）。 */
  clientCapabilities?: ClientCapabilitiesWire;
  /** dispose 后不再接受新连接。 */
  disposed: boolean;
  readonly hooks: AcpBridgeContextHooks;
}

export function createBridgeRuntimeContext(deps: AcpBridgeAgentDeps): AcpBridgeRuntimeContext {
  const notInitialized = (name: string): never => {
    throw new Error(`bridge hook not initialized: ${name}`);
  };
  return {
    deps,
    sessions: new Map<string, BridgeSessionState>(),
    promptTimeouts: new Set<ReturnType<typeof setTimeout>>(),
    pendingServerRelays: new Map(),
    loadInflight: new Map<string, Promise<Record<string, unknown>>>(),
    loadReplayBuffers: new Map<string, Array<Record<string, unknown>>>(),
    contextWindowSizeFromEnv: readContextWindowSizeEnv(),
    disposed: false,
    hooks: {
      wrapBridgeError: () => notInitialized("wrapBridgeError"),
      settleTurn: () => notInitialized("settleTurn"),
      clearSessionTimers: () => notInitialized("clearSessionTimers"),
      handleAppServerExit: () => notInitialized("handleAppServerExit"),
      forwardNotification: () => notInitialized("forwardNotification"),
      handleServerRequest: () => notInitialized("handleServerRequest"),
    },
  };
}
