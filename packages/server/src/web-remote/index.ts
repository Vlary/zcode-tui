import { basename } from "node:path";
import { getAppConfigDir, ensureTelemetryDeviceMid } from "@zcode/services/node";
import { IProjectService, type ServiceCollection } from "@zcode/services";
import type { SourceServerWorkspaceIdentityMapper } from "@zcode/services/node";
import {
  ZCODE_VERSION,
  buildServerRemoteWorkspaceIdentity,
  resolveRuntimeZCodeEndpointOrigin,
  resolveWebRemoteControlRelayWsUrl,
  resolveWorkspaceKey,
  type WebRemoteControlWorkspaceBridgeOpenPayload,
  type WebRemoteControlWorkspaceTarget,
} from "@zcode/shared";
import { WebRemoteControlV2ConnectionError } from "@zcode/shared/web-remote-relay";
import {
  resolveHttpServerId,
  setupChannelServerOverSocket,
  type WebRemoteControlPairingInfo,
  type WebRemoteControlPairingStatusKind,
} from "../http.js";
import {
  createWebRemoteControlDeviceFileStorage,
  createWebRemoteControlDeviceIdentity,
} from "./webRemoteControlDeviceIdentity.js";
import {
  createWebRemoteControlDeviceManager,
  type WebRemoteControlDeviceStatus,
} from "./webRemoteControlDeviceManager.js";
import {
  createWebRemoteControlServerLogin,
  WEB_REMOTE_CONTROL_JWT_ENV,
} from "./webRemoteControlLogin.js";
import type { WebRemoteControlLogin } from "./contract.js";

/**
 * Web 远程控制被控端（device relay）装配入口。
 *
 * env 覆盖入口（server 自带读取；desktop 侧读取方不在本仓库，不能参照）：
 * - ZCODE_WEB_REMOTE_CONTROL=1|true —— 总开关；未设置时不注册不建连。
 * - ZCODE_WEB_REMOTE_CONTROL_URL —— 端点 origin 覆盖（默认走 shared
 *   resolveRuntimeZCodeEndpointOrigin → buildRuntimeZCodeEndpointUrls 的推导链，
 *   见 zcodeEndpoint.ts:205-250）。
 * - ZCODE_WEB_REMOTE_CONTROL_RELAY_WS_URL —— relay WS 完整覆盖，作为 overrideUrl 传
 *   resolveWebRemoteControlRelayWsUrl。
 * - ZCODE_WEB_REMOTE_CONTROL_JWT —— 凭据 store 读不到时的 JWT 回退。
 */

export const WEB_REMOTE_CONTROL_ENABLED_ENV = "ZCODE_WEB_REMOTE_CONTROL";
export const WEB_REMOTE_CONTROL_URL_ENV = "ZCODE_WEB_REMOTE_CONTROL_URL";
export const WEB_REMOTE_CONTROL_RELAY_WS_URL_ENV = "ZCODE_WEB_REMOTE_CONTROL_RELAY_WS_URL";

export function isWebRemoteControlEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = env[WEB_REMOTE_CONTROL_ENABLED_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

export interface WebRemoteControlServerConfig {
  endpointOrigin: string;
  relayWsUrl: string;
  /** 配对二维码 base（endpoint 的 /remote/v4 页面）。 */
  remoteControlUrl: string;
}

export function resolveWebRemoteControlServerConfig(
  env: NodeJS.ProcessEnv,
): WebRemoteControlServerConfig {
  const endpointOverride = env[WEB_REMOTE_CONTROL_URL_ENV]?.trim();
  // overrideOrigin 只在非 production 生效（shared zcodeEndpoint.ts:185-196），显式覆盖
  // 必须始终优先：改用 envBaseOrigin（ZCODE_BASE_URL）注入，它在两种 env 下都最高优先。
  const endpointOrigin = resolveRuntimeZCodeEndpointOrigin(
    endpointOverride ? { ...env, ZCODE_BASE_URL: endpointOverride } : env,
  );
  const origin = new URL(endpointOrigin).origin;
  const relayWsUrl = resolveWebRemoteControlRelayWsUrl({
    endpointOrigin: origin,
    overrideUrl: env[WEB_REMOTE_CONTROL_RELAY_WS_URL_ENV],
  });
  return { endpointOrigin: origin, relayWsUrl, remoteControlUrl: `${origin}/remote/v4` };
}

/**
 * server 工作区（与 http.ts resolveServerWorkspaces 同一推导：env 或 cwd）。
 *
 * 远控页整页重载修复（2026-11-23）：补 workspaceIdentity——持库 server 的本机身份键
 * remote:server:<id>:<path>，与树上任务投影（readTasks 的 backfillRemoteHostIdentity）同
 * host 同构。bootstrap 首开（手机打开 /remote/v4，open 请求不带 taskHostId）从这个列表
 * 建 Root tab；不带身份时 Root tab 的键是路径，而任务列表的键是投影 identity，于是
 * 同一项目内第一次点任务被判 cross-workspace，走 switchWorkspace 整页重建 bridge。
 * serverId 与 http.ts resolveHttpServerId 同源（显式参数 → env ZCODE_SERVER_ID →
 * hostname）；调用方传入与 server-info / 导航 identity 相同的 serverId，避免两套 identity。
 * kind 维持 "local"：手机端 isWebRemoteControlBridgeableWorkspaceTarget 对 kind:"remote"
 * 的列表项要求 remoteSessionId；桥接形态（kind:"remote"）只在 bridge 契约上表达。
 */
export function resolveWebRemoteControlWorkspaces(
  env: NodeJS.ProcessEnv,
  serverId?: string,
): WebRemoteControlWorkspaceTarget[] {
  const workspacePath = env["ZCODE_SERVER_WORKSPACE"]?.trim() || process.cwd();
  return [
    {
      workspacePath,
      workspaceIdentity: buildServerRemoteWorkspaceIdentity({
        serverId: serverId?.trim() || resolveHttpServerId(),
        workspacePath,
      }),
      label: basename(workspacePath) || workspacePath,
      kind: "local",
    },
  ];
}

/**
 * server 版项目/任务导航（desktop prepareProjectWorkspace 的内联实现；不直接复用
 * services 的 createProjectWorkspaceNavigation——其 local 分支的 readTask 匹配按
 * item.hostId === hostId 过滤，在独立 server（owner=remote:server:*）上永不命中，
 * 且其 workspaceIdentity 相等性校验在 server 读侧投影下恒失败）。
 *
 * 语义与依据：
 * - hostId 归一复用 IProjectService.route() 的语义（project/index.ts:136-143）：把手机
 *   原样的 taskHostId/project.hostId 传给 readTree/prepareSession/resolveSessionDirectories，
 *   {缺失, "local", projectStorageHostId} 落本 Host，其余远程 host 抛 project.host-offline
 *   透传。绝不改写 tasks 表的 workspace_key/host_id（导航匹配只在投影层做）。
 * - 任务匹配不比对 item.hostId：readTree 已按 owner 过滤（project-repository.ts:257）；
 *   键同时接受 remote identity（手机任务列表，project 树投影）与 workspacePath（恢复
 *   链路 taskHostId:"local" + 旧 bridge 路径键，webRemoteControlBridgeRecovery.ts:49-58）
 *   两种形态。命中后直接用树上投影的 workspacePath（见下方任务分支注释）。
 * - 导航匹配不得依赖 backfill 投影与 resolveDirectories 返回值 identity 的相等性：
 *   树上 identity 是 backfillRemoteHostIdentity 的临时投影（project-repository.ts:
 *   123-139），resolveDirectories 返回值没有 workspaceIdentity 字段（:93-121），
 *   identity 相等性校验只在桌面 local owner 下成立（spec 已登记）。
 */
async function prepareServerProjectWorkspaceNavigation(
  projectService: IProjectService,
  env: NodeJS.ProcessEnv,
  request: WebRemoteControlWorkspaceBridgeOpenPayload,
  serverId: string,
): Promise<{ workspacePath: string; workspaceIdentity?: string }> {
  const project = request.project;
  const taskId = request.fileTreeTaskId ?? request.taskId;
  // 2026-11-23 workspace 归属修复：server 上所有导航目标都在持库 server 本机，每个分支
  // 都必须返回与树上任务投影同构的 server identity（buildServerRemoteWorkspaceIdentity，
  // 同 node.ts projectWorkspaceIdentity 的派生）。此前 draft 兜底/project/裸 workspaceKey
  // 三个分支只回 workspacePath，手机端以 path 为 workspaceKey 建会话，CLI 侧按 identity
  // 校验持久会话归属时报 Request workspace is not owned by this CLI。
  const withServerIdentity = (workspacePath: string, projected?: string) => ({
    workspacePath,
    workspaceIdentity:
      projected?.trim() || buildServerRemoteWorkspaceIdentity({ serverId, workspacePath }),
  });
  if (project) {
    // 手机 unclassified draft（projectId:null + draftId，web main.tsx:1686-1703）：独立
    // server 上 prepareSession 的 remoteOwner 守卫（project/index.ts:289-291）必抛
    // project.remote-project-required（手机全局新建任务 100% 失败）。产品决策（评审）：
    // 归一到 server 工作区目录（不 mkdir）保住入口；草稿目录本身由手机端
    // ensurePendingTaskDraft 在首条消息时落盘。回填的 server identity 让外部 bridge 走
    // 上游 remote 分支（见 webRemoteControlDeviceManager.toExternalBridge）。
    if (project.projectId == null && project.draftId) {
      const fallback = resolveWebRemoteControlWorkspaces(env, serverId)[0]!;
      return withServerIdentity(fallback.workspacePath);
    }
    // project 导航：prepareSession（project/index.ts:281-355）。hostId 原样传入由
    // route() 归一；projectId 非空返回项目 primary root（复检存在性），远程 owner 下
    // draft mkdir 分支不可达（remote-project-required 先拒）。
    const directories = await projectService.prepareSession({
      ...(project.hostId ? { hostId: project.hostId } : {}),
      ...(project.projectId != null ? { projectId: project.projectId } : {}),
      ...(project.draftId ? { draftId: project.draftId } : {}),
      ...(project.draftId && project.reuseDraft ? { reuseDraft: true } : {}),
    });
    return withServerIdentity(directories.workspacePath, directories.workspaceIdentity);
  }
  if (taskId && request.taskHostId) {
    // task/fileTreeTaskId 导航：readTree 落本 Host（route 归一）后按 taskId + 双形态
    // 键匹配。命中后直接采用树上投影的 workspacePath：server 读侧的树上任务投影与
    // tasks 行同源（readTasks 用 row.root_path），不存在可比较的第二目录来源；且
    // resolveSessionDirectories 在 remote owner 下对无项目归属的任务行会触发
    // project.remote-project-required 断言（remote-policy.ts:23），不能作为 server 导航
    // 的固化路径。目录漂移由后续会话运行时（agent spawn / 文件服务）各自校验。
    const tree = await projectService.readTree({
      hostId: request.taskHostId,
      includeDeleted: true,
    });
    const task = tree.tasks.find(
      (item) =>
        item.taskId === taskId &&
        (request.workspaceKey === resolveWorkspaceKey(item) ||
          request.workspaceKey === item.workspacePath),
    );
    if (!task) throw new Error("project.task-not-found");
    // workspaceIdentity 原样回填树上投影（手机任务列表的键即该 identity）：bridge 的
    // workspaceKey 因此与手机端任务键同构，恢复链路（preferredWorkspaceKey=旧 bridge 键）
    // 与 currentBridge 候选补入按同一键匹配；无 identity 的行（local 形态）回退路径键。
    return {
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
    };
  }
  // 「仅 workspaceKey」的项目目录导航（project-file-navigation.ts:22-34 发
  // switchWorkspace(rootPath)，不带 project/taskHostId/fileTreeTaskId）：键命中本 Host
  // 未删除项目的 primary root 时按项目导航处理（复用 prepareSession 的主目录复检），
  // 未命中抛 project.not-found，由 manager 转回「目标工作区不在当前 server 工作区
  // 列表中」的既有文案。
  const tree = await projectService.readTree();
  const matched = tree.projects.find(
    (item) =>
      !item.deleted &&
      item.roots.some((root) => root.isPrimary && root.rootPath === request.workspaceKey),
  );
  if (!matched) throw new Error("project.not-found");
  const directories = await projectService.prepareSession({ projectId: matched.id });
  return withServerIdentity(directories.workspacePath, directories.workspaceIdentity);
}

export interface StartWebRemoteControlDeviceRelayOptions {
  services: ServiceCollection;
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper;
  /**
   * 当前 server 的稳定 id（resolveHttpServerId 同源推导：显式参数 → env
   * ZCODE_SERVER_ID → hostname）。导航目标必须派生 remote:server:<serverId>:<path>
   * 形态的 workspaceIdentity（2026-11-23 workspace 归属修复），缺省经
   * resolveHttpServerId() 解析，保证与 server-info 下发的 identity 一致。
   */
  serverId?: string;
  env?: NodeJS.ProcessEnv;
  logger?: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  /** 单测注入；缺省从共享 credential store + env 回退读取。 */
  getLogin?(): Promise<WebRemoteControlLogin | undefined>;
  deviceMid?: string;
  configDir?: string;
}

export interface WebRemoteControlDeviceRelayHandle {
  status: "started" | "auth-required";
  config: WebRemoteControlServerConfig;
  deviceMid: string;
  /** 配对二维码与 relay 注册使用的设备名（zcode-server@<cwd basename>）。 */
  deviceName: string;
  /** 被控端实时状态（manager.getStatus 的透传）；配对路由每次请求调用。 */
  getStatus(): WebRemoteControlDeviceStatus;
  stop(reason: string): Promise<void>;
}

/**
 * manager 实时状态 → GET /api/web-remote-control/pairing 契约映射：
 * - idle → off：relay handle 已装配但运行时未起/已停，与未启用同形（enabled=false）。
 * - starting/running → waiting-terminal：running 即 transport waiting_terminal（已连
 *   relay 等手机）；starting 阶段 qrUrl 尚未生成（manager 初始空串，getStatusOf 省略），
 *   前端以字段缺失渲染 loading。
 * - active → paired；auth-required/error → error。
 * enabled 仅在 idle 与 auth 门禁（启动即无凭据 / JWT 被替换）时为 false：auth-required
 * 映射 enabled=false + status="error"（远控已按 env 尝试启用，与「未启用 off」区分；
 * /api/server-info 的 enabled 自 2026-11-22 起只表达 env 配置启用，连接健康看其
 * connectionStatus 与本端点，两处不再共用同一布尔）。
 */
export function toWebRemoteControlPairingInfo(
  handle: WebRemoteControlDeviceRelayHandle,
): WebRemoteControlPairingInfo {
  const device = handle.getStatus();
  let pairingStatus: WebRemoteControlPairingStatusKind;
  let enabled: boolean;
  switch (device.status) {
    case "active":
      pairingStatus = "paired";
      enabled = true;
      break;
    case "starting":
    case "running":
      pairingStatus = "waiting-terminal";
      enabled = true;
      break;
    case "error":
      pairingStatus = "error";
      enabled = true;
      break;
    case "auth-required":
      pairingStatus = "error";
      enabled = false;
      break;
    case "idle":
    default:
      pairingStatus = "off";
      enabled = false;
      break;
  }
  return {
    enabled,
    status: pairingStatus,
    ...(device.qrUrl ? { qrUrl: device.qrUrl } : {}),
    deviceName: handle.deviceName,
    relayWsUrl: handle.config.relayWsUrl,
  };
}

const fallbackLogger = {
  // 模块内日志消息已带 [web-remote-control:server] 前缀，这里不再重复包装。
  info: (...args: unknown[]) => console.log(...args),
  warn: (...args: unknown[]) => console.warn(...args),
  error: (...args: unknown[]) => console.error(...args),
};

export async function startWebRemoteControlDeviceRelay(
  options: StartWebRemoteControlDeviceRelayOptions,
): Promise<WebRemoteControlDeviceRelayHandle> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? fallbackLogger;
  const config = resolveWebRemoteControlServerConfig(env);
  const deviceMid =
    options.deviceMid ??
    (await ensureTelemetryDeviceMid().catch((error: unknown) => {
      logger.warn(
        "deviceMid 初始化失败，使用进程占位:",
        error instanceof Error ? error.message : String(error),
      );
      return `server-${process.pid}`;
    }));
  const loginProvider = options.getLogin
    ? { getLogin: options.getLogin }
    : createWebRemoteControlServerLogin({ env, logger });
  const requireLogin = async (): Promise<WebRemoteControlLogin> => {
    const login = await loginProvider.getLogin();
    if (!login?.jwt || !login.userId) throw new WebRemoteControlV2ConnectionError("auth-required");
    return login;
  };
  const storage = createWebRemoteControlDeviceFileStorage({
    configDir: options.configDir ?? getAppConfigDir(),
    logger,
  });
  const deviceIdentity = createWebRemoteControlDeviceIdentity({
    endpointOrigin: config.endpointOrigin,
    deviceMid,
    getLogin: requireLogin,
    storage,
    logger,
  });
  const deviceName = `zcode-server@${basename(process.cwd()) || "server"}`;
  // 项目/任务导航依赖 IProjectService（node.ts createLocalServices 已注册）；服务缺席
  // （异常装配）时不注入，manager 保留 server-lite 的 unsupported 行为。
  const projectService = options.services.getOptional(IProjectService);
  // 导航 identity 的 serverId：显式注入优先，缺省与 http.ts resolveHttpServerId 同源
  // （options.serverId → env ZCODE_SERVER_ID → hostname），避免与 server-info 下发的
  // identity 出现两个 serverId 并存（历史会话 then not owned 的根因之一）。
  const navigationServerId = options.serverId?.trim() || resolveHttpServerId();
  const manager = createWebRemoteControlDeviceManager({
    endpointOrigin: config.endpointOrigin,
    relayWsUrl: config.relayWsUrl,
    remoteControlUrl: config.remoteControlUrl,
    deviceMid,
    deviceName,
    appVersion: ZCODE_VERSION,
    platform: process.platform,
    getLogin: () => loginProvider.getLogin(),
    deviceIdentity,
    getWorkspaces: () => resolveWebRemoteControlWorkspaces(env, navigationServerId),
    ...(projectService
      ? {
          prepareProjectWorkspace: (request) =>
            prepareServerProjectWorkspaceNavigation(
              projectService,
              env,
              request,
              navigationServerId,
            ),
        }
      : {}),
    attachChannelServer: (socket) => {
      setupChannelServerOverSocket(
        socket,
        options.services,
        "web-remote-replayable",
        options.workspaceIdentityMapper,
      );
    },
    logger,
  });
  const status = await manager.start();
  return {
    status: status.status === "auth-required" ? "auth-required" : "started",
    config,
    deviceMid,
    deviceName,
    getStatus: () => manager.getStatus(),
    stop: (reason) => manager.stop(reason),
  };
}

export { WEB_REMOTE_CONTROL_JWT_ENV };
