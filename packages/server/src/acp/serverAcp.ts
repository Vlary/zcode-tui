import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { createAcpBridgeAgent, type AcpBridgeAgent, type AcpSpawnSpec } from "@zcode/adapters/acp";
import type { IZCodeAgentService } from "@zcode/services";
import {
  buildServerRemoteWorkspaceIdentity,
  formatLogPrefix,
  resolveZCodeRuntimeEnv,
  sanitizeZCodeRuntimeEnv,
  ZCODE_PROVIDER_CONFIG_NETWORK_ERROR,
  ZCODE_PROVIDER_PROJECT_TOKEN_NETWORK_ERROR,
  ZCODE_RUNTIME_ENV_KEY,
} from "@zcode/shared";

/**
 * SDK AcpServer.accept() 接受的 socket 形状（ws-utils 的 WebSocketLike；
 * experimental/server 只 re-export 类型声明，这里以结构类型表达，ws 包的
 * WebSocket 天然满足）。每帧一条 JSON-RPC 文本消息。
 */
export interface AcpWebSocketSocket {
  readyState?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on?(type: string, listener: (...args: unknown[]) => void): unknown;
  off?(type: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(type: string, listener: (...args: unknown[]) => void): unknown;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

/**
 * Web（standalone server）模式的 ACP（Agent Client Protocol）接入端点。
 *
 * 桥接核心在 @zcode/adapters/acp（与 `zcode acp` stdio 命令共用）；本模块在
 * server 进程内为每条 /ws/acp WebSocket 连接创建独立的桥实例（独立 AgentApp、
 * sessions map 与 `zcode app-server` 子进程）——连接间会话严格分域，断开即回收。
 *
 * WS 帧语义：SDK 的 AcpServer.prepareWebSocketUpgrade().accept()（内部
 * handleWebSocketConnection）按「每帧一条 JSON-RPC 消息」收发，与
 * ndJsonStream 的按行切分不同；评审确认不能把 stdio 的 NDJSON 流适配直接
 * 套在 WS 上（无换行 chunk 会滞留、整块出帧会让逐帧解析的客户端 parse error）。
 *
 * 开关语义（评审修订后）：
 * - 部署层 env `ZCODE_SERVER_ACP`（默认关闭）决定端点是否装配——与
 *   ZCODE_SERVER_BROWSER_CONTROL_COMMANDS 同为部署级显式 opt-in；不沿用
 *   「配置 auth token 即默认开启」，因为 ACP 是完整 agent 驱动能力面。
 * - 运行时启停仅改变本进程内状态（UI 开关 → POST /api/acp/enabled），不写
 *   任何持久化偏好；重启后以 env 为准（UI 设置页有说明文案）。
 */

/** ACP 端点部署级总开关 env（默认关闭；1/true/on/yes 显式开启）。 */
export const SERVER_ACP_ENV = "ZCODE_SERVER_ACP";
/** server 内 spawn app-server 所用 zcode.cjs 单文件 bundle 的绝对路径。 */
export const SERVER_ACP_CLI_BUNDLE_ENV = "ZCODE_CLI_BUNDLE";

/** GET /api/acp/info 的响应契约（Web 设置页按同一字段约定实现）。 */
export interface ServerAcpInfo {
  /** 本进程内端点是否接受连接（运行时开关状态；重启后回落 env 配置）。 */
  enabled: boolean;
  /** 部署 env 是否显式开启（UI 用它解释「重启后以 env 为准」）。 */
  configured: boolean;
  /** server 是否配置了 auth token（WS 连接需 ?token= 或 cookie）。 */
  authRequired: boolean;
  /** ACP WS 端点路径（相对路径；UI 用页面 origin 拼 ws 地址，兼容端口映射部署）。 */
  endpoint: string;
  /** zcode.cjs 是否已就位（env 指定或自动探测）。 */
  bundleConfigured: boolean;
  /** 当前活跃 ACP 连接数（每条连接一个 app-server 子进程）。 */
  activeConnections: number;
}

export function isServerAcpOptIn(env: Record<string, string | undefined>): boolean {
  const raw = env[SERVER_ACP_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export interface ResolveAcpCliBundleOptions {
  env?: Record<string, string | undefined>;
  /** 探测起点目录（默认取本模块产物位置；测试可注入临时目录）。 */
  fromDir?: string;
}

/**
 * 解析 server 内 spawn app-server 用的 zcode.cjs 路径：
 * 1) env ZCODE_CLI_BUNDLE 显式指定；
 * 2) 从起点目录逐级向上探测 apps/zcode-cli/packages/cli/dist/zcode.cjs
 *    （覆盖仓库布局与 web-deploy 镜像的 /workspace 只读挂载布局）。
 * 找不到不阻塞 server 启动：session/new 时报错并提示设置 env（spec 部署要求）。
 */
export function resolveAcpCliBundlePath(
  options: ResolveAcpCliBundleOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  const fromEnv = env[SERVER_ACP_CLI_BUNDLE_ENV]?.trim();
  if (fromEnv) return fromEnv;
  let dir = options.fromDir ?? dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 10; depth += 1) {
    const candidate = join(dir, "apps", "zcode-cli", "packages", "cli", "dist", "zcode.cjs");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export interface CreateServerAcpEndpointOptions {
  env?: Record<string, string | undefined>;
  /** initialize 回报的 agent 版本（server 构建的 ZCODE_VERSION）。 */
  agentVersion: string;
  /** server 是否配置了 auth token（下发给 UI 的连接说明用）。 */
  authRequired?: boolean;
  /**
   * 当前 server 稳定 id（2026-11-23 workspace 归属修复）：ACP 会话 cwd 派生
   * remote:server:<serverId>:<path> identity，与 Web/手机入口的 key 同构。
   */
  serverId?: string;
  /**
   * fork：注入 host 的 agent service 后，桥在 app-server 启动时同步账户模型配置、
   * 代答 interaction/requestProviderRuntimeHeaders，并按 host 托管进程的同一输入
   * 构造 app-server 的 spawn env（resolveAgentSpawnEnvForExternalClient；没有它
   * app-server 读不到 provider 配置文件路径，模型目录恒为空）。缺省不注入：桥行为
   * 与 stdio 宿主一致（无配置同步、runtime headers 回 -32601、不注入 env）。
   */
  agentService?: Pick<
    IZCodeAgentService,
    | "syncAccountProviderConfigToExternalClient"
    | "resolveProviderRuntimeHeadersForExternalClient"
    | "resolveAgentSpawnEnvForExternalClient"
  >;
  log?: (message: string) => void;
}

export interface ServerAcpEndpoint {
  /** 部署 env 是否显式开启（决定 http.ts 是否装配 /ws/acp 与写端点）。 */
  readonly configured: boolean;
  /** 实时状态（每次请求重新构造，不做启动时快照）。 */
  info(): ServerAcpInfo;
  /** 运行时启停：关闭时断开全部连接并回收子进程；开启只放行后续新连接。 */
  setEnabled(next: boolean): Promise<void>;
  /** /ws/acp upgrade 回调：enabled=false 时不 accept（socket 直接关 1008）。 */
  handleWebSocket(socket: AcpWebSocketSocket): void;
  /** 进程退出/端点停用时回收全部连接与 app-server 子进程。 */
  close(): Promise<void>;
}

export function createServerAcpEndpoint(
  options: CreateServerAcpEndpointOptions,
): ServerAcpEndpoint {
  const env = options.env ?? process.env;
  const log =
    options.log ??
    ((message: string) => {
      console.warn(formatLogPrefix("zcode-server:acp", process.pid), message);
    });
  const configured = isServerAcpOptIn(env);
  const cliBundle = resolveAcpCliBundlePath({ env });
  /** 运行时开关：初始跟随 env；UI 写端点可翻转，重启回落 env（无持久化写入）。 */
  let enabled = configured;
  const activeBridges = new Set<AcpBridgeAgent>();
  let bundleMissingLogged = false;
  const agentService = options.agentService;

  /**
   * fork：spawnAppServer 改为异步（bridge-context.ts 的 AcpSpawnSpec | Promise）——
   * 注入 agentService 时并行解析 spawn env 并**在本侧组装完整 childEnv**（sanitize
   * 与 runtime-env 的 shared 依赖留在 acp-server：acp-bridge 模块清单 requires 为空）。
   * 组装次序与 host 进程管理器 spawn agent 的 childEnv 一致
   * （packages/services/src/zcode-agent/zcodeAgentProcessManager.ts:1264-1277）：
   * sanitizeZCodeRuntimeEnv(process.env) 基底 → ZCODE_RUNTIME_ENV 重推导注入 →
   * resolveSpawnEnv 结果覆盖（undefined 值键由 child_process.spawn 剔除=删除）。
   * host 的 childEnv 另有三层（effectiveCommand.env、GEN_UI_OUTPUT_ROOT_ENV、
   * workspaceIdentity/E2E 覆盖 env），不在 resolveSpawnEnv 结果里，桥的场景不适用。
   * env 只能来自 host 进程内调用的 resolveAgentSpawnEnvForExternalClient（含 CUA
   * broker 凭据、telemetry 用户标识等 host 内部值，已列 http.ts
   * HOST_ONLY_AGENT_SERVICE_METHODS 封堵面）。失败语义刻意区分：
   * - agentService 未注入（整体缺席）→ 返回不带 env 的结果（stdio 同语义）；
   * - agentService 在而 env 解析缺失/抛错 → 抛错让 session/new 明确失败，绝不静默
   *   退回无 env——否则回到「模型目录为空、Select a model before continuing」的
   *   隐性疾病。日志只记 error.message，env 键与值一律不落日志。
   */
  const spawnAppServer = async (cwd: string): Promise<AcpSpawnSpec> => {
    if (!cliBundle) {
      // 探测失败不阻塞 server 启动，但 session/new 必须给出可行动的错误。
      if (!bundleMissingLogged) {
        bundleMissingLogged = true;
        log(
          `zcode.cjs bundle not found; set ${SERVER_ACP_CLI_BUNDLE_ENV} to the zcode.cjs absolute path`,
        );
      }
      throw new Error(
        `zcode acp: zcode.cjs bundle not found; set ${SERVER_ACP_CLI_BUNDLE_ENV} or build apps/zcode-cli/packages/cli`,
      );
    }
    const [spawnSpec, spawnEnv] = await Promise.all([
      Promise.resolve({ command: process.execPath, args: [cliBundle, "app-server"] as const }),
      (async (): Promise<Record<string, string | undefined>> => {
        if (!agentService) return {};
        // 属性形式调用（this 绑定 service 对象），不把方法解构出来单独调。
        if (!agentService.resolveAgentSpawnEnvForExternalClient) {
          throw new Error(
            "resolveAgentSpawnEnvForExternalClient is unavailable on the injected agentService; refusing to spawn app-server without spawn env",
          );
        }
        try {
          return await agentService.resolveAgentSpawnEnvForExternalClient({ workspacePath: cwd });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`zcode acp: resolve agent spawn env failed: ${message}`);
          throw new Error(`zcode acp: resolve agent spawn env failed: ${message}`);
        }
      })(),
    ]);
    // 注入 agentService 即带完整 env（即使解析结果为空：基底仍经 sanitize 并注入
    // ZCODE_RUNTIME_ENV，与 host 托管进程同基线）；未注入才完全不带（stdio 同语义）。
    return agentService
      ? {
          ...spawnSpec,
          env: {
            ...sanitizeZCodeRuntimeEnv(process.env),
            [ZCODE_RUNTIME_ENV_KEY]: resolveZCodeRuntimeEnv(process.env),
            ...spawnEnv,
          },
        }
      : spawnSpec;
  };

  // 每条 WS 连接一个独立桥实例（独立 AgentApp/sessions/app-server 子进程）：
  // 连接间会话严格分域；断开时桥自身 dispose 子进程，这里同步维护计数。
  const serverId = options.serverId?.trim();
  // 接口上前两个方法都是可选的：只有都存在才注入，缺任何一个都退回不注入的 stdio 行为。
  // 调用以 agentService.method(...) 的属性形式进行（this 绑定 service 对象），不把
  // 方法从对象上解构出来单独调用——解构后 this 为 undefined。
  type AgentServiceBridgeMethods = Required<
    Pick<
      IZCodeAgentService,
      "syncAccountProviderConfigToExternalClient" | "resolveProviderRuntimeHeadersForExternalClient"
    >
  >;
  const bridgeAgentService =
    agentService?.syncAccountProviderConfigToExternalClient &&
    agentService?.resolveProviderRuntimeHeadersForExternalClient
      ? (agentService as AgentServiceBridgeMethods)
      : undefined;
  const acpServer = new AcpServer({
    createAgent: () => {
      const bridge = createAcpBridgeAgent({
        spawnAppServer,
        agentVersion: options.agentVersion,
        log,
        // ACP 会话与 Web/手机入口共用同一 serverId 派生 identity（归属修复）。
        ...(serverId
          ? {
              buildWorkspaceIdentity: (cwd: string) =>
                buildServerRemoteWorkspaceIdentity({ serverId, workspacePath: cwd }),
            }
          : {}),
        // fork：app-server 子进程本身就是天然的 per-connection 稳定对象，
        // 直接作为 agent service 侧串行化/revision 记账的 clientKey。
        ...(bridgeAgentService
          ? {
              prepareAppServer: (appServer: {
                request(method: string, params: unknown): Promise<unknown>;
              }) =>
                bridgeAgentService.syncAccountProviderConfigToExternalClient({
                  clientKey: appServer,
                  request: (method, params) => appServer.request(method, params),
                  reason: "acp_session_prepare",
                  refreshRegistry: true,
                }),
              // 桥调用时传入的是 app-server 反向请求的原始 params（本体，不是包裹）；
              // agent service 的方法要求 `{ request }`，形状约定只在这里对接。
              resolveProviderRuntimeHeaders: (params: unknown) =>
                bridgeAgentService
                  .resolveProviderRuntimeHeadersForExternalClient({ request: params })
                  .then((outcome) => {
                    switch (outcome.kind) {
                      case "applied":
                        return {
                          ok: true,
                          result: { headersApplied: true, requestAuth: outcome.requestAuth },
                        };
                      case "rejected":
                        return {
                          ok: false,
                          result: { headersApplied: false, errorMessage: outcome.errorMessage },
                        };
                      case "invalidParams":
                        return { ok: false, error: { code: -32602, message: outcome.message } };
                      case "configNetworkError":
                        // 配置读取的网络故障走 config 网络错误码（与 host 的
                        // routeProviderRuntimeHeadersRequest 相同码）。
                        return {
                          ok: false,
                          error: {
                            code: ZCODE_PROVIDER_CONFIG_NETWORK_ERROR,
                            message: outcome.message,
                          },
                        };
                      case "networkError":
                        // 换证传输故障走 Agent 的 network_error 重试预算（与 host 相同码）。
                        return {
                          ok: false,
                          error: {
                            code: ZCODE_PROVIDER_PROJECT_TOKEN_NETWORK_ERROR,
                            message: outcome.message,
                          },
                        };
                    }
                  }),
            }
          : {}),
      });
      activeBridges.add(bridge);
      return {
        connect: (stream: Parameters<AcpBridgeAgent["connect"]>[0]) => {
          const connection = bridge.connect(stream);
          void connection.closed.finally(() => {
            activeBridges.delete(bridge);
          });
          return connection;
        },
      };
    },
  });

  return {
    configured,
    info(): ServerAcpInfo {
      return {
        enabled,
        configured,
        authRequired: options.authRequired === true,
        endpoint: "/ws/acp",
        bundleConfigured: Boolean(cliBundle),
        activeConnections: activeBridges.size,
      };
    },
    async setEnabled(next: boolean): Promise<void> {
      if (enabled === next) return;
      enabled = next;
      if (!next) {
        // 关闭语义（验收「关闭开关后端点关闭且不残留连接」）：断开全部 ACP 连接，
        // AcpServer.close → 各连接 shutdown → 桥 dispose → kill app-server 子进程
        // 与 prompt 兜底 timer，不残留任何孤儿进程。
        await acpServer.close();
        log("ACP endpoint disabled at runtime; all connections closed");
      } else {
        log("ACP endpoint enabled at runtime");
      }
    },
    handleWebSocket(socket: AcpWebSocketSocket): void {
      if (!enabled) {
        try {
          socket.close(1008, "ACP endpoint is disabled");
        } catch {
          // socket 可能已断开。
        }
        return;
      }
      acpServer.prepareWebSocketUpgrade().accept(socket);
    },
    async close(): Promise<void> {
      enabled = false;
      await acpServer.close();
      for (const bridge of activeBridges) bridge.dispose();
      activeBridges.clear();
    },
  };
}
