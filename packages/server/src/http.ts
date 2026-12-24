/* eslint-disable max-lines -- HTTP、WebSocket 与静态资源路由集中注册，保持同一鉴权顺序。 */
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { resolveServerOsUser } from "@zcode/shared/node";
import * as nodePath from "node:path";
import { basename, extname, resolve } from "node:path";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import type { WebSocket } from "ws";
import type { ServerBrowserControl } from "./browser-control/serverBrowserControl.js";
import type { ServerAcpEndpoint } from "./acp/serverAcp.js";
import type { WebRemoteControlRuntimeSwitch } from "./web-remote/webRemoteControlRuntimeSwitch.js";
import { registerHarnessAdminRoutes } from "./agent-harness/harnessAdminHttp.js";
import type { HarnessAdminApi } from "./agent-harness/harnessAdmin.js";
import {
  Emitter,
  VSBuffer,
  SocketProtocol,
  ChannelServer,
  ChannelClient,
  LoggingChannelServer,
  type ISocket,
} from "@zcode/rpc";
import type { TopicResourcePeers } from "@zcode/services/node";
import { TOPIC_RESOURCE_RELAY_CHANNEL } from "@zcode/shared";
import {
  ServiceCollection,
  IZCodeAgentService,
  createZCodeAgentConnectionScope,
  IBotsService,
  IProviderProvisioningTargetService,
  IClientConfigService,
} from "@zcode/services";
import {
  botProviders,
  browserCommandSchema,
  buildServerRemoteWorkspaceIdentity,
  formatLogPrefix,
  serverRemoteInfoOutputSchema,
  SERVER_REMOTE_PROTOCOL_VERSION,
  ZCODE_RPC_HOST_CAPABILITY_HEADER,
  ZCODE_COMPATIBILITY_MANIFEST,
  ZCODE_APP_VERSION_ENV,
  ZCODE_VERSION,
  type BotProvider,
  type ServerRemoteInfo,
  type ServerRemoteWorkspaceInfo,
  type ServerWebRemoteControlInfo,
} from "@zcode/shared";
import {
  getInProcessZCodeAgentSubscriptionRouteJanitor,
  SourceServerWorkspaceIdentityChannelServer,
  type SourceServerWorkspaceIdentityMapper,
} from "@zcode/services/node";
import { createHostCapabilityStore } from "./hostCapability.js";

function wrapWebSocket(ws: WebSocket): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();

  ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    onData.fire(VSBuffer.wrap(new Uint8Array(buf)));
  });
  ws.on("close", () => {
    onClose.fire();
    onEnd.fire();
  });
  ws.on("error", () => {
    onClose.fire();
    onEnd.fire();
  });

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (ws.readyState === ws.OPEN) {
        ws.send(buffer.buffer);
      }
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };
}

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("zcode-server:http", process.pid), ...args);

/**
 * fork：agent service 上只允许 Host 进程内调用的方法名（不允许暴露给任何 RPC 客户端）。
 * - `syncAccountProviderConfigToExternalClient`：把账户模型配置整包同步到一个外部
 *   app-server 连接，是 ACP 桥（serverAcp.ts）专用的装配能力；
 * - `resolveProviderRuntimeHeadersForExternalClient`：为外部 app-server 解析含明文
 *   凭据的 requestAuth；
 * - `resolveAgentSpawnEnvForExternalClient`：为外部 app-server 构造与 host 托管进程
 *   相同的 spawn env，结果含 CUA broker socket/authority、telemetry 端点与设备标识
 *   等 host 内部值，只允许交给 spawn 方，绝不进任何 RPC 客户端。
 * - `dispose` / `detachHarness`：Agent Harness 路由层（packages/server/src/
 *   agent-harness/harnessRoutingFacade.ts）挂在 Proxy 上的停机入口（前者还会调
 *   base.disposeAll）——只供 host 进程内的装配与收尾调用，RPC 客户端不得触发。
 * IZCodeAgentService 的对象经 ProxyChannel.fromService 暴露时没有方法白名单
 * （packages/services/src/collection.ts:45-55），Web/手机（terminal-client）与桌面
 * 中继（trusted-host-relay）都能调用它们并拿到凭据材料。账号鉴权必须由 Host 合成
 * （zcodeAgent.ts 对这几个方法的注释），因此在 fork 维护的装配层统一封堵：
 * 封堵点在 setupChannelServerOverSocket，覆盖 /ws、/ws/host 与手机远控进程内桥
 * （web-remote/index.ts）全部三条 RPC 入口。
 */
export const HOST_ONLY_AGENT_SERVICE_METHODS = [
  "syncAccountProviderConfigToExternalClient",
  "resolveProviderRuntimeHeadersForExternalClient",
  "resolveAgentSpawnEnvForExternalClient",
  "dispose",
  "detachHarness",
] as const;

/**
 * 把 agent service 连接作用域包一层 Proxy：host-only 方法（见
 * HOST_ONLY_AGENT_SERVICE_METHODS）替换为「调用即 reject」的拒绝桩；其余属性
 * 原样透传（Reflect.get，保持 getter/方法的原语义）。ProxyChannel.fromService 的
 * call 按 `handler[command]` 下标取方法（packages/rpc/src/proxy-channel.ts:85-96）、
 * for-in 只枚举事件名（:54-59），不定义 ownKeys/getOwnPropertyDescriptor trap，
 * Object.keys / in / 枚举行为与原对象完全一致。
 */
export function scopeAgentServiceForRpc<T extends object>(service: T): T {
  const hostOnlyMethods = new Set<string>(HOST_ONLY_AGENT_SERVICE_METHODS);
  return new Proxy(service, {
    get(target, property, receiver) {
      if (typeof property === "string" && hostOnlyMethods.has(property)) {
        return () =>
          Promise.reject(new Error(`${property} is host-only and not available over RPC`));
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

function setupChannelServer(
  ws: WebSocket,
  services: ServiceCollection,
  clientMode: "desktop-continuous" | "web-remote-replayable",
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper,
  resourcePeers?: TopicResourcePeers,
) {
  setupChannelServerOverSocket(
    wrapWebSocket(ws),
    services,
    clientMode,
    workspaceIdentityMapper,
    resourcePeers,
  );
}

/**
 * setupChannelServer 的 ISocket 版：Web 远程控制被控端的进程内桥
 * （web-remote/webRemoteControlChannelBridge.ts）不经真实 WS host，
 * 用 createInMemorySocketPair 的一端走与 /ws 完全相同的 ChannelServer 装配链。
 */
export function setupChannelServerOverSocket(
  socket: ISocket,
  services: ServiceCollection,
  clientMode: "desktop-continuous" | "web-remote-replayable",
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper,
  resourcePeers?: TopicResourcePeers,
) {
  const protocol = new SocketProtocol(socket);
  const rawServer = new ChannelServer(protocol, "server");
  // 用日志中间件包装，统一记录所有 RPC 调用
  const loggedServer = new LoggingChannelServer(rawServer, log);
  const server = workspaceIdentityMapper
    ? new SourceServerWorkspaceIdentityChannelServer(loggedServer, workspaceIdentityMapper)
    : loggedServer;
  const agentService = services.getOptional(IZCodeAgentService);
  const reverseClient =
    clientMode === "desktop-continuous" && resourcePeers ? new ChannelClient(protocol) : undefined;
  const peer = reverseClient
    ? resourcePeers?.attach(reverseClient.getChannel(TOPIC_RESOURCE_RELAY_CHANNEL))
    : undefined;
  const connectionId = `server-ws-${randomUUID()}`;
  const connectionScope = agentService
    ? createZCodeAgentConnectionScope(peer ? peer.wrapAgent(agentService) : agentService, {
        connectionId,
        clientMode,
        role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
      })
    : undefined;
  const overrides = new Map<string, unknown>();
  if (connectionScope) {
    // fork：host-only 方法（账户配置整包同步 / 凭据头解析）不暴露给 RPC 客户端，
    // 只有 Host 进程内调用方（ACP 桥装配、Host 合成鉴权）可以使用。
    overrides.set(IZCodeAgentService.channelName, scopeAgentServiceForRpc(connectionScope.service));
  }
  // Provisioning 携带跨 Environment 凭据，只允许 Desktop trusted host 使用；普通 Web
  // remote/replayable 客户端即使知道频道名，也不能获得 target 写入接口。
  if (
    clientMode !== "desktop-continuous" &&
    services.getOptional(IProviderProvisioningTargetService)
  ) {
    overrides.set(IProviderProvisioningTargetService.channelName, {
      apply: async () => {
        throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
      },
    });
  }
  services.exposeOnChannelServer(server, overrides);
  socket.onClose(() => {
    peer?.dispose();
    reverseClient?.dispose();
    rawServer.dispose();
    const scope = connectionScope;
    if (!scope) return;
    // 作用域清理对退订失败是吞错的：连接都没了，残余路由不会被任何路径重试，
    // 会被空闲回收误判为「有人在用」。这里兜底按连接清掉，并留一行诊断日志。
    const forgetStale = () => {
      const forgotten = agentService
        ? getInProcessZCodeAgentSubscriptionRouteJanitor(agentService)?.forgetConnectionRoutes(
            connectionId,
          )
        : undefined;
      if (forgotten && forgotten.conversation + forgotten.other > 0) {
        log(
          `forgot stale agent subscription routes on disconnect (conversation=${forgotten.conversation}, other=${forgotten.other})`,
        );
      }
    };
    void scope.dispose().then(forgetStale, forgetStale);
  });
}

export interface HttpServerOptions {
  topicResourcePeers?: TopicResourcePeers;
  serverId?: string;
  virtualProjects?: boolean;
  migrationFailedPathCount?: number;
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper;
  name?: string;
  host?: string;
  authRequired?: boolean;
  authToken?: string;
  spaFallback?: boolean;
  staticRoot?: string;
  workspaces?: ServerRemoteWorkspaceInfo[];
  /** Web 远程控制被控端（device relay）配置；随 /api/server-info 下发给手机页。 */
  webRemoteControl?: ServerWebRemoteControlInfo;
  /**
   * Web 远程控制配对状态的实时查询（GET /api/web-remote-control/pairing）。
   * 每次请求实时调用，不做启动时快照；未提供（env 未启用被控端）时路由固定回
   * { enabled: false, status: "off" }。由 entry-http 从 device relay handle 装配。
   */
  webRemoteControlPairing?: () => WebRemoteControlPairingInfo;
  /**
   * Web 远程控制被控端的运行时开关（POST /api/web-remote-control/enabled）。
   * 由 entry-http 在装配 device relay 时一并装配；未装配时路由回明确的
   * not-configured 语义而不是 404。开关语义见 webRemoteControlRuntimeSwitch.ts。
   */
  webRemoteControlRuntime?: WebRemoteControlRuntimeSwitch;
  /**
   * Web（standalone server）模式的浏览器控制面板数据面（GET /api/browser-control/*）。
   * 由 entry-http 从进程内 ManagedCdp 无头 Chromium 运行时装配；桌面模式或 env 关闭时
   * 不提供，路由回落为明确的 disabled 语义而不是 404。
   */
  browserControl?: ServerBrowserControl;
  /**
   * POST /api/browser-control/command（面板交互命令）的能力门禁：命令端点把面板从
   * 只读观察升级为操控 agent 浏览器，无 token 部署下默认关闭，仅在配置了 auth token
   * 或显式 ZCODE_SERVER_BROWSER_CONTROL_COMMANDS opt-in 时由 entry-http 置 true。
   */
  browserControlCommandsEnabled?: boolean;
  /**
   * Web（standalone server）模式的 ACP 接入端点（GET /api/acp/info、
   * POST /api/acp/enabled、WS /ws/acp）。由 entry-http 在 ZCODE_SERVER_ACP
   * 显式 opt-in 时装配；未装配时各路由回落明确的 disabled 语义而不是 404。
   * 运行时启停只改本进程状态，重启以 env 为准（UI 设置页有说明）。
   */
  acp?: ServerAcpEndpoint;
  /**
   * Agent Harness 管理接口（GET /api/agent-harness、POST /api/agent-harness/
   * {upsert,delete,test,reveal}）。由 entry-http 始终装配（未配置 harness 时管理
   * 接口也可用：查看/写入配置文件 + 提示重启）；测试可不注入——注意路由本身仍会
   * 注册（并非「不注入则接口不存在」）：GET 从 404 变成 200 { available: false }、
   * 写接口 404。写接口的访问判定（token / loopback + Host 白名单 / 显式 opt-in）
   * 在 agent-harness/harnessAdminHttp.ts，路由体只做转发。
   */
  agentHarnessAdmin?: HarnessAdminApi;
}

/** GET /api/web-remote-control/pairing 的响应契约（Web 前端按同一字段约定实现）。 */
export type WebRemoteControlPairingStatusKind = "off" | "waiting-terminal" | "paired" | "error";

export interface WebRemoteControlPairingInfo {
  /** 被控端是否已启用（env 开且 relay 已装配；auth 门禁下视为未启用）。 */
  enabled: boolean;
  status: WebRemoteControlPairingStatusKind;
  /** 配对二维码 URL；starting 阶段尚未生成时省略，前端以字段缺失渲染 loading。 */
  qrUrl?: string;
  deviceName?: string;
  relayWsUrl?: string;
  /** 被控端已装配、可在运行时开 / 关；env 未启用时缺省。 */
  canToggle?: boolean;
  /** 运行时开关位（仅 canToggle 时下发）：false 表示用户已在界面上关闭，被控端已停。 */
  runtimeEnabled?: boolean;
}

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/** serverId 的解析来源（防再发断言与启动日志用；见 resolveHttpServerIdWithSource）。 */
export type HttpServerIdSource = "options" | "env" | "hostname" | "fallback";

/**
 * resolveHttpServerId 的来源暴露版（2026-11-23 workspace 归属修复·防再发）：hostname
 * 兜底在容器部署里每次重建都会变，identity 内嵌 serverId，一旦漂移历史任务全部
 * not owned。来源供 entry-http 启动断言：hostname 兜底 + 已有任务库时拒绝启动。
 */
export function resolveHttpServerIdWithSource(options: HttpServerOptions = {}): {
  serverId: string;
  source: HttpServerIdSource;
} {
  const explicit = options.serverId?.trim();
  if (explicit) return { serverId: explicit, source: "options" };
  const fromEnv = readTrimmedEnv("ZCODE_SERVER_ID");
  if (fromEnv) return { serverId: fromEnv, source: "env" };
  const host = hostname();
  if (host) return { serverId: host, source: "hostname" };
  return { serverId: "zcode-server", source: "fallback" };
}

export function resolveHttpServerId(options: HttpServerOptions = {}): string {
  return resolveHttpServerIdWithSource(options).serverId;
}

/**
 * serverId 稳定性守卫（2026-11-23 workspace 归属修复·防再发）：
 * ① 首次启动把 serverId 固化到数据卷（<appConfigDir>/server-id）；此后每次启动比对，
 *    不一致直接拒绝启动——identity 内嵌 serverId，静默漂移会让全部历史任务 not owned
 *    （与上游 installationId 持久化的做法同向，zcode-server-cli serverIdentity.ts）。
 * ② hostname 兜底 + 数据目录已有任务库时拒绝启动：容器重建 hostname 必变，属于
 *    最易复发的漂移来源，提示显式设置 ZCODE_SERVER_ID。
 * ③ 扫描任务库中的 remote:server:<id> host/identity，发现非当前 id 的残留打告警
 *    （迁移前数据仍在线时提醒执行 scripts/ 迁移；不阻断启动）。
 * 返回 null 表示通过；否则返回拒绝原因（调用方 exit 1）。
 */
export async function assertStableHttpServerIdentity(input: {
  serverId: string;
  source: HttpServerIdSource;
  getAppConfigDir: () => string;
}): Promise<string | null> {
  const { DatabaseSync } = await import("node:sqlite");
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const path = await import("node:path");
  const configDir = input.getAppConfigDir();
  const tasksDbPath = path.join(configDir, "v2", "tasks-index.sqlite");
  const tasksDbExists = existsSync(tasksDbPath);
  if (input.source === "hostname" && tasksDbExists) {
    return (
      `ZCODE_SERVER_ID 未设置且 hostname 兜底（${input.serverId}）不稳定：数据目录已存在任务库` +
      `（${tasksDbPath}）。请在部署 env 显式设置 ZCODE_SERVER_ID 后再启动，否则 workspace ` +
      `identity 将随 hostname 漂移，历史任务全部 not owned。`
    );
  }
  mkdirSync(configDir, { recursive: true });
  const serverIdPath = path.join(configDir, "server-id");
  const previous = existsSync(serverIdPath) ? readFileSync(serverIdPath, "utf8").trim() : "";
  if (previous && previous !== input.serverId) {
    return (
      `serverId 漂移：数据卷已固化 ${previous}，当前解析为 ${input.serverId}（来源 ${input.source}）。` +
      `workspace identity 内嵌 serverId，禁止静默切换——请用 ZCODE_SERVER_ID=${previous} 启动，` +
      `或确认弃用旧数据后删除 ${serverIdPath}。`
    );
  }
  if (!previous) writeFileSync(serverIdPath, input.serverId, "utf8");
  if (tasksDbExists) {
    try {
      const db = new DatabaseSync(tasksDbPath, { readOnly: true });
      try {
        const prefix = "remote:server:";
        // host_id 形如 remote:server:<id>，workspace_key/identity 形如
        // remote:server:<id>:<path>；统一在 JS 侧提取第三段 serverId 再比对。
        const rows = db
          .prepare(
            `SELECT DISTINCT host_id AS id FROM hosts WHERE host_id LIKE ?
             UNION SELECT DISTINCT host_id FROM projects WHERE host_id LIKE ?
             UNION SELECT DISTINCT host_id FROM tasks WHERE host_id LIKE ?
             UNION SELECT DISTINCT workspace_key FROM tasks WHERE workspace_key LIKE ?
             UNION SELECT DISTINCT workspace_key FROM task_group_admissions WHERE workspace_key LIKE ?`,
          )
          .all(`${prefix}%`, `${prefix}%`, `${prefix}%`, `${prefix}%`, `${prefix}%`) as Array<{
          id: string;
        }>;
        const foreign = new Set(
          rows
            .filter((row) => typeof row.id === "string" && row.id.startsWith(prefix))
            .map((row) => row.id.slice(prefix.length).split(":")[0])
            .filter((idSegment) => idSegment && idSegment !== input.serverId),
        );
        if (foreign.size > 0) {
          console.warn(
            formatLogPrefix("zcode-server:http", process.pid),
            `任务库存在非当前 serverId 的 remote:server 身份残留（当前 ${input.serverId}）：`,
            [...foreign]
              .slice(0, 5)
              .map((id) => `${prefix}${id}`)
              .join(", "),
            "——历史行按旧 identity 寻址会 not owned，请执行 scripts/ 的 workspace identity 迁移。",
          );
        }
      } finally {
        db.close();
      }
    } catch (error) {
      console.warn(
        formatLogPrefix("zcode-server:http", process.pid),
        "serverId 自检读取任务库失败（不阻断启动）：",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return null;
}

/**
 * standalone server 启动守卫之一（2026-11-28 Start Plan 空回复修复）：
 * Agent 发模型请求时，请求头 X-ZCode-App-Version/User-Agent 的应用版本从
 * ZCODE_APP_VERSION_ENV 读，缺失时回退 CLI 自身包版本（0.18.0）。桌面版由 Desktop main
 * 注入；上游独立 server 入口（zcode-server-cli core.ts）由自身用编译期版本无条件写入，
 * 并注明「按客户端版本拦截的网关会拒绝」。本 fork 的 Web 部署直接运行 entry-http.ts，
 * 不经过该入口，Start Plan 网关于是返回 HTTP 200 但内容为空（coding plan 网关不校验
 * 版本，不受影响）。与上游语义一致：无条件写入自身编译期版本（部署里手工设置过的旧值
 * 也被覆盖），Agent spawn 时继承。
 */
export function ensureStandaloneAgentAppVersion(env: NodeJS.ProcessEnv = process.env): void {
  env[ZCODE_APP_VERSION_ENV] = ZCODE_VERSION;
}

function resolveServerWorkspaces(
  options: HttpServerOptions,
  serverId: string,
): ServerRemoteWorkspaceInfo[] {
  if (options.workspaces) {
    return options.workspaces;
  }
  const workspacePath = readTrimmedEnv("ZCODE_SERVER_WORKSPACE") || process.cwd();
  return [
    {
      path: workspacePath,
      label: basename(workspacePath) || workspacePath,
      // 持库 server 的本机身份键：Web UI 由此识别「直连独立 Server」模式——树上任务与
      // prepareSession 投影的 identity 属于该 host 时按本地 base services 执行，
      // 而不是误判成待连接的远程 attachment（会话面停在「设备未连接」）。
      workspaceIdentity: buildServerRemoteWorkspaceIdentity({ serverId, workspacePath }),
    },
  ];
}

function createServerInfo(options: HttpServerOptions): ServerRemoteInfo {
  const serverId = resolveHttpServerId(options);
  return serverRemoteInfoOutputSchema.parse({
    serverId,
    ...(options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME")
      ? { name: options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME") }
      : {}),
    version: ZCODE_VERSION,
    protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
    authRequired: options.authRequired ?? Boolean(readTrimmedEnv("ZCODE_SERVER_TOKEN")),
    workspaces: resolveServerWorkspaces(options, serverId),
    compatibility: ZCODE_COMPATIBILITY_MANIFEST,
    migration: { failedPathCount: options.migrationFailedPathCount ?? 0 },
    identity: { osUser: resolveServerOsUser(), hostname: hostname() },
    capabilities: {
      desktopContinuous: true,
      websocketRpc: true,
      ...(options.virtualProjects ? { virtualProjects: true } : {}),
      processResourceTelemetry: true,
      remoteConversationTelemetry: true,
    },
    ...(options.webRemoteControl ? { webRemoteControl: options.webRemoteControl } : {}),
  });
}

const zcodeLiteTokenCookieName = "zcode_lite_token";

const staticMimeTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

function hasValidLiteToken(c: Context, token: string): boolean {
  const authorization = c.req.header("authorization");
  if (
    authorization?.startsWith("Bearer ") &&
    authorization.slice("Bearer ".length).trim() === token
  ) {
    return true;
  }
  const url = new URL(c.req.url);
  if (url.searchParams.get("token") === token) {
    c.header(
      "Set-Cookie",
      `${zcodeLiteTokenCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`,
    );
    return true;
  }
  return parseCookieHeader(c.req.header("cookie")).get(zcodeLiteTokenCookieName) === token;
}

function isTokenProtectedPath(pathname: string): boolean {
  return pathname === "/ws" || pathname.startsWith("/ws/") || pathname.startsWith("/api/");
}

/**
 * 写端点的 CSRF 门禁：浏览器跨站请求（表单/img 回放等）会带可判定的 Origin 或
 * Sec-Fetch-Site。Origin 存在且与请求 origin 不一致、或 Sec-Fetch-Site 指示
 * cross-site/same-site（same-site 允许同站子域，但写命令要求严格同源）即拒绝；
 * 两个头都缺失（curl 等非浏览器客户端）放行，交给能力门禁与命令白名单。
 */
function isCrossSiteBrowserControlCommandRequest(c: Context): boolean {
  const requestOrigin = new URL(c.req.url).origin;
  const origin = c.req.header("origin");
  if (origin) {
    try {
      return new URL(origin).origin !== requestOrigin;
    } catch {
      return true;
    }
  }
  const fetchSite = c.req.header("sec-fetch-site");
  return Boolean(fetchSite && fetchSite !== "same-origin" && fetchSite !== "none");
}

/**
 * WS 升级请求的跨站判定：浏览器发起的 WebSocket 不受 CORS 约束，任意页面都能
 * 对局域网 server 发起 /ws/acp 升级；cookie 鉴权下这构成跨站 WS 劫持面。Origin
 * 存在且与请求 origin 不一致即拒绝；两头缺失（Zed 等非浏览器 ACP 客户端）放行，
 * 交给 token/部署级 opt-in 门禁。
 */
function isCrossSiteWebSocketUpgradeRequest(c: Context): boolean {
  const origin = c.req.header("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin !== new URL(c.req.url).origin;
  } catch {
    return true;
  }
}

function isStaticFallbackAllowed(pathname: string): boolean {
  return !isTokenProtectedPath(pathname);
}

// 盘符路径（"Z:/x"、"Z:\x"、"Z:x"）在 Windows 的 path.resolve 下会被当作绝对/盘符相对
// 路径解析到另一块盘（含 subst 虚拟盘与映射的网络盘），一律拒绝，不做静态资源解析。
const DRIVE_QUALIFIED_PATH_PATTERN = /^[a-zA-Z]:/;

export function isPathDriveQualified(pathname: string): boolean {
  return DRIVE_QUALIFIED_PATH_PATTERN.test(pathname);
}

// pathApi 可注入便于跨平台测试。Windows 跨盘时 path.relative 返回的是绝对路径（如
// "Z:\marker.txt"），不以 ".." 开头，曾因此被误判为「在静态根内」导致越盘读取；
// relative 结果为绝对路径的一律视为越界，posix 语义不受影响。
export function isInsideDirectory(
  root: string,
  candidate: string,
  pathApi: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath,
): boolean {
  const diff = pathApi.relative(root, candidate);
  if (pathApi.isAbsolute(diff)) return false;
  return diff === "" || (!diff.startsWith("..") && !diff.includes(`..${pathApi.sep}`));
}

async function resolveStaticFile(
  staticRoot: string,
  pathname: string,
  spaFallback: boolean,
): Promise<string | null> {
  const root = resolve(staticRoot);
  const normalizedPathname = pathname === "/" ? "/index.html" : pathname;
  const relativePath = decodeURIComponent(normalizedPathname).replace(/^\/+/, "");
  // 盘符路径必须在 resolve 之前拦截（含 %3A 解码后的形式），否则 Windows 上会解析到
  // 静态根所在盘之外的路径；直接 404，也不进入 SPA fallback。
  if (isPathDriveQualified(relativePath)) {
    return null;
  }
  let candidate = resolve(root, relativePath);
  if (!isInsideDirectory(root, candidate)) {
    return null;
  }

  try {
    const candidateStat = await stat(candidate);
    if (candidateStat.isDirectory()) {
      candidate = resolve(candidate, "index.html");
      if (!isInsideDirectory(root, candidate)) {
        return null;
      }
      const indexStat = await stat(candidate);
      return indexStat.isFile() ? candidate : null;
    }
    if (candidateStat.isFile()) {
      return candidate;
    }
  } catch {
    // 静态资源未命中时再进入 SPA fallback，保留真实文件错误的 404 语义。
  }

  if (!spaFallback || !isStaticFallbackAllowed(pathname)) {
    return null;
  }
  const indexFile = resolve(root, "index.html");
  try {
    const indexStat = await stat(indexFile);
    return indexStat.isFile() ? indexFile : null;
  } catch {
    return null;
  }
}

function staticContentType(filePath: string): string {
  return staticMimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function createHttpServer(
  services: ServiceCollection,
  port = 3030,
  options: HttpServerOptions = {},
) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const hostCapabilities = createHostCapabilityStore();

  const authToken = options.authToken?.trim();
  if (authToken) {
    app.use("*", async (c, next) => {
      const pathname = new URL(c.req.url).pathname;
      const validToken = hasValidLiteToken(c, authToken);
      if (!isTokenProtectedPath(pathname) || validToken) {
        await next();
        return;
      }
      return c.json({ error: "Unauthorized" }, 401);
    });
  }

  app.get("/api/server-info", (c) => c.json(createServerInfo(options)));
  app.post("/api/rpc-host-capability", (c) => c.json(hostCapabilities.issue()));
  // Web UI 配对入口：每次请求实时读取被控端状态；未装配 getter（env 未启用）时回 off。
  app.get("/api/web-remote-control/pairing", (c) =>
    c.json(options.webRemoteControlPairing?.() ?? { enabled: false, status: "off" as const }),
  );

  // 手机配对运行时开关：校验链与 POST /api/acp/enabled 逐条对齐（未装配 403 →
  // 跨站 403 → 415 → 400），通过后翻转被控端进程内状态并回最新配对信息。
  app.post("/api/web-remote-control/enabled", async (c) => {
    const runtime = options.webRemoteControlRuntime;
    if (!runtime) {
      return c.json(
        {
          error:
            "Web remote control is not configured on this server; set ZCODE_WEB_REMOTE_CONTROL=1 to enable",
        },
        403,
      );
    }
    if (isCrossSiteBrowserControlCommandRequest(c)) {
      return c.json({ error: "Cross-site remote control settings changes are not allowed" }, 403);
    }
    const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("application/json")) {
      return c.json({ error: "Content-Type must be application/json" }, 415);
    }
    const body: unknown = await c.req.json().catch(() => undefined);
    const nextEnabled =
      typeof body === "object" && body !== null
        ? (body as { enabled?: unknown }).enabled
        : undefined;
    if (typeof nextEnabled !== "boolean") {
      return c.json({ error: "Body must be { enabled: boolean }" }, 400);
    }
    return c.json(await runtime.setEnabled(nextEnabled));
  });

  // 局域网明文 HTTP 的同源配置代理：非安全上下文页面直连官方域是跨源请求，
  // 官方 server 不回 ACAO 就被浏览器拦掉（前端 communityUrl.ts 的回退链：
  // 本代理 → 直连 → 内置默认）。由 server 侧取数可复用 getSnapshot 相同的
  // endpoint/出站代理/CA 与缓存边界，且不需要新增协议字段；上游失败返回 502，
  // 前端回退链继续兜底，因此本路由挂掉不影响页面可用性。
  app.get("/api/client-configs", async (c) => {
    const clientConfigService = services.getOptional(IClientConfigService);
    if (!clientConfigService) {
      return c.json({ error: "client config service unavailable" }, 503);
    }
    const appVersion = c.req.query("app_version")?.trim() || undefined;
    try {
      const envelope = await clientConfigService.getHelpAppConfigEnvelope(
        appVersion ? { appVersion } : undefined,
      );
      return c.body(envelope, 200, { "Content-Type": "application/json" });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  });

  // Web 模式浏览器控制面板：状态与截图由 server 进程内的 ManagedCdp 无头 Chromium 提供。
  // 未装配（桌面模式 / env 关闭）时返回明确 disabled 语义；截图失败（缺 Chromium、无会话）
  // 也走 { ok: false } 契约，不抛 5xx，面板据此渲染降级说明。
  app.get("/api/browser-control/status", async (c) => {
    const browserControl = options.browserControl;
    if (!browserControl) {
      return c.json({
        enabled: false,
        available: false,
        degradedReason: "browser control is not configured on this server",
        tabs: [],
      });
    }
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    return c.json(await browserControl.status(sessionId ? { sessionId } : undefined));
  });
  app.get("/api/browser-control/screenshot", async (c) => {
    const browserControl = options.browserControl;
    if (!browserControl) {
      return c.json({ ok: false, error: "browser control is not configured on this server" });
    }
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const tabId = c.req.query("tabId")?.trim() || undefined;
    return c.json(
      await browserControl.screenshot({
        ...(sessionId ? { sessionId } : {}),
        ...(tabId ? { tabId } : {}),
      }),
    );
  });
  // 「agent 正在用浏览器」探测端点（docs spec 第六轮修复 B2）：面板未打开时前端低频轮询，
  // 活动时间戳的边沿触发自动 reveal。零副作用——只读闭包时间戳，不 ensureRuntime/
  // list，不会为探测拉起 Chromium；面板交互命令与 ambient-context 来源都不点亮 agent 活动
  // （见 serverBrowserControl）。
  app.get("/api/browser-control/agent-activity", (c) => {
    const browserControl = options.browserControl;
    if (!browserControl) {
      return c.json({
        enabled: false,
        active: false,
        lastActivityAt: null,
        sessionId: null,
      });
    }
    return c.json(browserControl.agentActivity());
  });

  // 面板交互命令（一期沿用 JSON 请求-响应，不引入 startScreencast/SSE）。写端点的
  // 三重门禁（规格 docs/browser-use/2026-11-22-web-standalone-browser-control-spec.md）：
  // 1) 能力门禁：browserControlCommandsEnabled（authToken 存在或显式 env opt-in）；
  // 2) CSRF：Content-Type 必须 application/json（hono json() 不校验 Content-Type，
  //    text/plain 的跨站简单请求可被 JSON.parse），Origin/Sec-Fetch-Site 指示跨站即拒绝；
  // 3) 命令面：browserCommandSchema 校验 + serverBrowserControl 的方法/tabId/会话白名单。
  app.post("/api/browser-control/command", async (c) => {
    const browserControl = options.browserControl;
    if (!browserControl || !options.browserControlCommandsEnabled) {
      return c.json(
        {
          ok: false,
          error: {
            code: "capability_unsupported",
            message:
              "browser control commands are disabled on this server; set an auth token or ZCODE_SERVER_BROWSER_CONTROL_COMMANDS=1 to enable",
          },
          elapsedMs: 0,
        },
        403,
      );
    }
    if (isCrossSiteBrowserControlCommandRequest(c)) {
      return c.json({ error: "Cross-site browser control commands are not allowed" }, 403);
    }
    const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("application/json")) {
      return c.json({ error: "Content-Type must be application/json" }, 415);
    }
    const body: unknown = await c.req.json().catch(() => undefined);
    const sessionId =
      typeof body === "object" &&
      body !== null &&
      typeof (body as { sessionId?: unknown }).sessionId === "string"
        ? (body as { sessionId: string }).sessionId.trim() || undefined
        : undefined;
    const commandInput =
      typeof body === "object" && body !== null
        ? (body as { command?: unknown }).command
        : undefined;
    const parsedCommand = browserCommandSchema.safeParse(commandInput);
    if (!parsedCommand.success) {
      return c.json({ error: "Invalid browser command payload" }, 400);
    }
    return c.json(
      await browserControl.executeCommand({
        ...(sessionId ? { sessionId } : {}),
        command: parsedCommand.data,
      }),
    );
  });

  // 普通 `/ws` 永远是 terminal-client；浏览器/任意客户端设置旧 mode header
  // 都不能再把自己提升为 trusted host。
  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(_event, ws) {
        setupChannelServer(
          ws.raw as WebSocket,
          services,
          "web-remote-replayable",
          options.workspaceIdentityMapper,
        );
      },
    })),
  );

  const upgradeTrustedHostWebSocket = upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      setupChannelServer(
        ws.raw as WebSocket,
        services,
        "desktop-continuous",
        options.workspaceIdentityMapper,
        options.topicResourcePeers,
      );
    },
  }));
  app.use("/ws/host", async (c, next) => {
    const capability = c.req.header(ZCODE_RPC_HOST_CAPABILITY_HEADER);
    if (!hostCapabilities.consume(capability)) {
      return c.json({ error: "Invalid or expired host capability" }, 401);
    }
    await next();
  });
  app.get("/ws/host", upgradeTrustedHostWebSocket);

  // ACP（Agent Client Protocol）接入端点：Zed 等 ACP 客户端经 WS 驱动 server 内
  // 的 zcode agent。门禁三层（spec docs/acp/2026-11-22-web-standalone-acp-spec.md）：
  // 1) 部署层：ZCODE_SERVER_ACP 显式 opt-in（entry-http 装配）；未装配 403 disabled；
  // 2) 鉴权层：/ws/ 前缀落入 authToken 中间件（?token= query / cookie；浏览器 WS
  //    无法带 Bearer header）+ 跨站 Origin 拒绝（cookie 部署下的跨站 WS 劫持面）；
  // 3) 运行时：UI 开关（POST /api/acp/enabled）关闭后 upgrade 直接 403，已建连接
  //    由 endpoint.close() 回收（不残留 app-server 子进程）。
  const acpDisabledResponse = (c: Context, runtimeDisabled: boolean) =>
    c.json(
      {
        error: runtimeDisabled
          ? "ACP endpoint is disabled at runtime; enable it from the settings page"
          : "ACP endpoint is not configured on this server; set ZCODE_SERVER_ACP=1 to enable",
      },
      403,
    );
  app.get("/api/acp/info", (c) => {
    const acp = options.acp;
    if (!acp) {
      return c.json({
        enabled: false,
        configured: false,
        authRequired: options.authRequired === true,
        endpoint: "/ws/acp",
        bundleConfigured: false,
        activeConnections: 0,
      });
    }
    return c.json(acp.info());
  });
  app.post("/api/acp/enabled", async (c) => {
    const acp = options.acp;
    if (!acp) {
      return acpDisabledResponse(c, false);
    }
    if (isCrossSiteBrowserControlCommandRequest(c)) {
      return c.json({ error: "Cross-site ACP settings changes are not allowed" }, 403);
    }
    const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("application/json")) {
      return c.json({ error: "Content-Type must be application/json" }, 415);
    }
    const body: unknown = await c.req.json().catch(() => undefined);
    const nextEnabled =
      typeof body === "object" && body !== null
        ? (body as { enabled?: unknown }).enabled
        : undefined;
    if (typeof nextEnabled !== "boolean") {
      return c.json({ error: "Body must be { enabled: boolean }" }, 400);
    }
    await acp.setEnabled(nextEnabled);
    return c.json(acp.info());
  });
  app.use("/ws/acp", async (c, next) => {
    const acp = options.acp;
    if (!acp) {
      return acpDisabledResponse(c, false);
    }
    if (!acp.info().enabled) {
      return acpDisabledResponse(c, true);
    }
    if (isCrossSiteWebSocketUpgradeRequest(c)) {
      return c.json({ error: "Cross-site ACP WebSocket connections are not allowed" }, 403);
    }
    await next();
  });
  app.get(
    "/ws/acp",
    upgradeWebSocket(() => ({
      onOpen(_event, ws) {
        // enabled 在中间件已校验；socket 交给 SDK AcpServer（每帧一条 JSON-RPC 文本）。
        options.acp?.handleWebSocket(ws.raw as WebSocket);
      },
    })),
  );

  // Agent Harness 管理接口（fork 阶段 2b-3）：本调用**总会注册路由**——即使不传
  // agentHarnessAdmin（未配置时并非零变化），GET 也从 404 变为 200 { available:
  // false }、写接口回 404。门禁链与路由体都在 agent-harness/harnessAdminHttp.ts。
  registerHarnessAdminRoutes(app, options.agentHarnessAdmin);

  const handleBotCallback = async (c: Context) => {
    const provider = c.req.param("provider") as BotProvider;
    if (!botProviders.includes(provider)) {
      return c.json({ error: `Unsupported provider: ${provider}` }, 400);
    }
    if (provider !== "webhook") {
      return c.json({ error: `Provider ${provider} does not support HTTP callbacks.` }, 400);
    }
    const botsService = services.getOptional(IBotsService);
    if (!botsService) {
      return c.json({ error: "Bots service is not available." }, 503);
    }
    const rawBodyText = await c.req.text().catch(() => "");
    let rawBody: unknown = {};
    if (rawBodyText) {
      try {
        rawBody = JSON.parse(rawBodyText) as unknown;
      } catch {
        rawBody = { payload: rawBodyText };
      }
    }
    const webhookSecret = c.req.header("x-zcode-bot-secret");
    const botId = c.req.param("botId");
    const result = await botsService.handleProviderCallbackResponse(provider, {
      ...(typeof rawBody === "object" && rawBody !== null ? rawBody : { payload: rawBody }),
      rawBody: rawBodyText,
      ...(botId ? { botId } : {}),
      ...(webhookSecret ? { webhookSecret } : {}),
    });
    const responseBody = result.responseBody ?? { ok: result.ok, replies: result.replies };
    if (result.status === 400) {
      return c.json(responseBody, 400);
    }
    if (result.status === 401) {
      return c.json(responseBody, 401);
    }
    if (result.status === 503) {
      // Bugfix：Bot 业务失败必须把可重试状态透传给 HTTP provider；返回 200 会让
      // webhook/网关误以为消息已消费，效果与提前提交 Telegram offset 相同。
      return c.json(responseBody, 503);
    }
    return c.json(responseBody, 200);
  };

  app.post("/api/bots/:provider", handleBotCallback);
  app.post("/api/bots/:provider/:botId", handleBotCallback);

  // Bug 原因：旧 `/api/connect-remote` + `/ws/remote/:id` 会在 Server 内另起临时 stdio
  // runtime，绕过 R3 的 Window Host → Source Server attachment 主链；两个入口必须一起不可达。

  if (options.staticRoot?.trim()) {
    const staticRoot = options.staticRoot.trim();
    app.get("*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const filePath = await resolveStaticFile(staticRoot, pathname, options.spaFallback ?? true);
      if (!filePath) {
        return c.notFound();
      }
      return c.body(await readFile(filePath), 200, {
        "Cache-Control": filePath.endsWith("index.html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
        "Content-Type": staticContentType(filePath),
      });
    });
  }

  const server = serve({ fetch: app.fetch, hostname: options.host, port }, () => {
    const address = server.address();
    const listenPort = typeof address === "object" && address ? address.port : port;
    const listenHost = options.host?.trim() || "localhost";
    log(`http://${listenHost}:${listenPort}`);
  });

  injectWebSocket(server);

  return server;
}
