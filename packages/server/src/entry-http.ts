import path from "node:path";
import {
  createServerHostServices,
  createTopicResourcePeers,
  getAppConfigDir,
  getDataBaseDir,
} from "@zcode/services/node";
import { IZCodeAgentService } from "@zcode/services";
import { createHarnessAdmin } from "./agent-harness/harnessAdmin.js";
import {
  HARNESS_MANAGE_ALLOW_LAN_ENV,
  parseHarnessManageAllowLan,
} from "./agent-harness/harnessAdminAccess.js";
import { createHarnessHostAssembly } from "./agent-harness/harnessHostAssembly.js";
import { createHarnessConfigStore } from "./agent-harness/harnessConfig.js";
import {
  resolveHarnessIdleReclaimOptions,
  startHarnessIdleReclaimer,
} from "./agent-harness/harnessIdleReclaimer.js";
import { resolveIdleReclaimOptions, startIdleRuntimeReclaimer } from "./idleRuntimeReclaimer.js";
import {
  materializeBundledZCodeBuiltinProviderConfig,
  readBundledZCodeBuiltinProviderConfig,
} from "./bundledZCodeBuiltinProviderConfig.js";
import {
  assertStableHttpServerIdentity,
  createHttpServer,
  ensureStandaloneAgentAppVersion,
  resolveHttpServerIdWithSource,
  type WebRemoteControlPairingInfo,
} from "./http.js";
import {
  createServerBrowserControl,
  isBrowserControlCommandsOptIn,
} from "./browser-control/serverBrowserControl.js";
import {
  createServerAcpEndpoint,
  isServerAcpOptIn,
  SERVER_ACP_ENV,
  type ServerAcpEndpoint,
} from "./acp/serverAcp.js";
import { isWebRemoteControlEnabled, startWebRemoteControlDeviceRelay } from "./web-remote/index.js";
import {
  createWebRemoteControlRuntimeSwitch,
  type WebRemoteControlRuntimeSwitch,
} from "./web-remote/webRemoteControlRuntimeSwitch.js";
import { ZCODE_VERSION, type ServerWebRemoteControlInfo } from "@zcode/shared";

async function main(): Promise<void> {
  // 2026-11-28 Start Plan 空回复修复：Agent 请求头里的 App 版本从 ZCODE_APP_VERSION 读，
  // 缺失时回退 CLI 包版本（0.18.0）；本入口不经上游 zcode-server-cli core.ts（那里由自身
  // 写入编译期版本），必须在创建任何服务、拉起任何 agent 之前补上，否则按客户端版本拦截
  // 的网关会让 Start Plan 返回 200 空内容。
  ensureStandaloneAgentAppVersion();
  const zcodeBuiltinProviderConfigFilePath = await materializeBundledZCodeBuiltinProviderConfig({
    environmentConfigRoot: getAppConfigDir(),
    content: readBundledZCodeBuiltinProviderConfig(),
  });
  const port = Number(process.env["PORT"]) || 3030;
  const host = process.env["ZCODE_SERVER_HOST"]?.trim() || process.env["HOST"]?.trim() || undefined;
  const staticRoot = process.env["ZCODE_WEB_STATIC_ROOT"]?.trim() || undefined;
  const authToken = process.env["ZCODE_SERVER_AUTH_TOKEN"]?.trim() || undefined;
  const topicResourcePeers = createTopicResourcePeers();
  // 2026-11-23 workspace 归属修复·防再发：serverId 必须跨重启稳定（identity 内嵌它）。
  // 守卫顺序：hostname 兜底+已有任务库 → 拒绝；数据卷固化 server-id 与当前解析不一致
  // → 拒绝；库内 remote:server:<旧id> 残留 → 告警（详见 assertStableHttpServerIdentity）。
  const serverIdResolution = resolveHttpServerIdWithSource();
  const serverId = serverIdResolution.serverId;
  const serverIdentityRejection = await assertStableHttpServerIdentity({
    serverId,
    source: serverIdResolution.source,
    getAppConfigDir,
  });
  if (serverIdentityRejection) {
    console.error(`[zcode-server:http] serverId 守卫拒绝启动：${serverIdentityRejection}`);
    process.exit(1);
  }
  // Agent Harness 生产装配（阶段 2b-1）：配置与冷会话持久化都随数据卷（getDataBaseDir，
  // 现网 standalone server 的持久卷；凭据/任务库同源）——配置 <dataDir>/agent-harness.json、
  // 会话存储 <dataDir>/agent-harness/sessions/。未配置（无文件或全部 enabled:false）时
  // 不传 wrapAgentService 钩子，服务行为与未引入 harness 前完全一致；配置损坏则启动失败
  // （assembly.load 抛错，静默会让用户以为配置生效了）。
  const harnessAssembly = createHarnessHostAssembly({
    configFilePath: path.join(getDataBaseDir(), "agent-harness.json"),
    storeDir: path.join(getDataBaseDir(), "agent-harness", "sessions"),
    log: (message) => console.log(message),
  });
  const harness = await harnessAssembly.load();
  console.log(
    harness.active
      ? `[zcode-server:http] agent harness: ${harness.harnessCount} enabled`
      : "[zcode-server:http] agent harness: not configured",
  );
  // Agent Harness 管理接口（阶段 2b-3）：始终装配（未配置 harness 时查看/写入配置
  // 也可用，写入后 requiresRestart 提示重启）。写接口的访问判定：配了 auth token →
  // 全局中间件已校验；无 token 只允许 loopback；ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN
  // 显式 opt-in 才放开局域网（harness 配置等同于任意命令执行凭据，见
  // harnessAdminAccess.ts）。configStore 与 assembly 内部实例同路径、无共享状态
  // （store 每次 read/write 都走 IO），分开创建不引入一致性风险。
  const harnessAdmin = createHarnessAdmin({
    assembly: harnessAssembly,
    configStore: createHarnessConfigStore({
      filePath: path.join(getDataBaseDir(), "agent-harness.json"),
      log: (message) => console.log(message),
    }),
    log: (message) => console.log(message),
    hasAuthToken: Boolean(authToken),
    allowLan: parseHarnessManageAllowLan(process.env[HARNESS_MANAGE_ALLOW_LAN_ENV]),
  });
  console.log(
    `[zcode-server:http] agent harness admin: manage=${
      authToken ? "token" : harnessAdmin.allowLan ? "lan" : "loopback"
    }`,
  );
  // harness 实例的空闲连接回收（阶段 2b-3）：ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS
  // <=0 关闭；默认 15 分钟空闲、每分钟扫一轮。只关 harness 子进程连接（会话与
  // 持久化保留，下次命令按需重连）；未装配路由层（启动时无配置文件）时无池可扫。
  const harnessIdleOptions = resolveHarnessIdleReclaimOptions(process.env);
  const harnessIdlePool = harnessAssembly.getPool();
  let harnessIdleReclaimer: ReturnType<typeof startHarnessIdleReclaimer> | undefined;
  if (!harnessIdleOptions || !harnessIdlePool) {
    console.log(
      `[zcode-server:http] agent harness idle reclaim disabled${
        harnessIdleOptions ? " (route layer not installed)" : ""
      }`,
    );
  } else {
    harnessIdleReclaimer = startHarnessIdleReclaimer({
      pool: harnessIdlePool,
      options: harnessIdleOptions,
      log: (message) => console.log(message),
    });
    console.log(
      `[zcode-server:http] agent harness idle reclaim enabled (idleMs=${harnessIdleOptions.idleMs}, intervalMs=${harnessIdleOptions.intervalMs})`,
    );
  }
  // Web 模式没有 Desktop main，browser-use 由 server 进程内的 ManagedCdp 无头 Chromium 执行。
  // env 关闭 / 缺少 Chromium 时只降级为“browser 不可用”，不影响 server 启动。
  const browserControl = createServerBrowserControl();
  // ACP（Agent Client Protocol）接入端点延后到 createServerHostServices 成功返回之后
  // 创建（fork：需要把 services 里的 agent service 传给端点做账户配置同步）。这样
  // services 装配失败退出的路径上 ACP 端点尚不存在，不会遗留 app-server 子进程。
  let acpEndpoint: ServerAcpEndpoint | undefined;
  const { services, workspaceIdentityMapper, migrationFailedPathCount } =
    await createServerHostServices({
      topicResourceRelayChannel: (request) => topicResourcePeers.getChannel(request),
      sourceServerId: serverId,
      zcodeBuiltinProviderConfigFilePath,
      providerProvisioningTargetEnabled: Boolean(authToken),
      ...(browserControl.executor ? { browserControlExecutor: browserControl.executor } : {}),
      // harness 激活时才装路由层（未激活不传该键，createLocalServices 走原样分支）。
      ...(harness.active && harness.wrapAgentService
        ? { wrapAgentService: harness.wrapAgentService }
        : {}),
    });

  // 退出前 best-effort 回收 Chromium 与 ACP 连接/子进程；失败不影响退出码。
  // 修复原因：HTTP server 常驻使事件循环永不排空，beforeExit 在主要退出路径上都不会触发
  //（SIGTERM/SIGINT 默认终止与 process.exit 都跳过它）；docker stop 走 SIGTERM，
  // 因此改挂信号处理器：先 await close 再复用默认终止行为（process.kill 自身）。
  // ACP 必须进同一 shutdown 列表：否则 docker stop 后每条连接的 app-server 子进程
  // 成为孤儿（stdin 管道随 server 进程死掉才被动触发 owner-disconnected，不如显式回收）。
  // 服务装配完成后立即注册；此时 acpEndpoint 尚未创建（undefined），信号在端点创建前
  // 到达也安全——该窗口内不存在任何 ACP 子进程。
  const shutdownServerResources = (signal: NodeJS.Signals): void => {
    // 空闲回收扫描先停（同步 clearInterval），之后的实例回收不会与扫描竞态。
    harnessIdleReclaimer?.dispose();
    void Promise.allSettled([
      browserControl.close(),
      acpEndpoint ? acpEndpoint.close() : Promise.resolve(),
      // harness 子进程回收：facade 订阅清理 + 全部工作区实例 closeAll（幂等）。
      harnessAssembly.dispose(),
    ]).finally(() => {
      process.kill(process.pid, signal);
    });
  };
  process.once("SIGTERM", () => shutdownServerResources("SIGTERM"));
  process.once("SIGINT", () => shutdownServerResources("SIGINT"));

  // ACP 端点装配：ZCODE_SERVER_ACP 显式 opt-in 时创建（部署级开关，默认关闭——
  // ACP 是完整 agent 驱动能力面，不随 auth token 自动开）。每条 /ws/acp 连接独立
  // spawn 一个 zcode.cjs app-server 子进程，断开即回收；fork 注入 agent service，
  // 让桥在子进程启动后同步账户模型配置并代答 provider runtime headers。
  acpEndpoint = isServerAcpOptIn(process.env)
    ? createServerAcpEndpoint({
        env: process.env,
        agentVersion: ZCODE_VERSION,
        authRequired: Boolean(authToken),
        // ACP 会话 identity 与 Web/手机入口共用同一 serverId（归属修复）。
        serverId,
        agentService: services.getOptional(IZCodeAgentService),
      })
    : undefined;
  if (acpEndpoint) {
    console.log(`[zcode-server:http] ACP endpoint enabled (${SERVER_ACP_ENV}=1, /ws/acp)`);
  }

  // 空闲 agent 进程回收（清道夫）：ZCODE_SERVER_IDLE_RECLAIM_MS<=0 一键关闭；默认
  // 15 分钟空闲、每分钟扫一轮。只回收「确定没人在用」的独立 runtime 进程树，共享
  // runtime / 启动中 / 有订阅等安全边界在 service 侧 reclaimer 内判定。
  const idleReclaimOptions = resolveIdleReclaimOptions(process.env);
  const idleAgentService = services.getOptional(IZCodeAgentService);
  if (!idleReclaimOptions || !idleAgentService) {
    console.log(
      `[zcode-server:http] idle reclaim disabled${idleReclaimOptions ? " (no in-process agent service)" : ""}`,
    );
  } else {
    startIdleRuntimeReclaimer({
      agentService: idleAgentService,
      options: idleReclaimOptions,
      log: (message) => console.log(message),
    });
    console.log(
      `[zcode-server:http] idle reclaim enabled (idleMs=${idleReclaimOptions.idleMs}, intervalMs=${idleReclaimOptions.intervalMs})`,
    );
  }

  // Web 远程控制被控端：ZCODE_WEB_REMOTE_CONTROL=1 时启动 device relay client。
  // 无凭据（auth-required）时不注册不建连，/api/server-info 仍下发 relay 地址、
  // enabled=true（env 已启用）与 connectionStatus=auth-required（连接健康另行表达）。
  let webRemoteControl: ServerWebRemoteControlInfo | undefined;
  let webRemoteControlPairing: (() => WebRemoteControlPairingInfo) | undefined;
  let webRemoteControlRuntime: WebRemoteControlRuntimeSwitch | undefined;
  if (isWebRemoteControlEnabled(process.env)) {
    // 首次装配与运行时开关重启共用同一启动参数（serverId 归属语义见下方注释）。
    const startRelay = () =>
      startWebRemoteControlDeviceRelay({
        services,
        workspaceIdentityMapper,
        // 2026-11-23 workspace 归属修复：relay 导航派生 identity 必须与
        // createServerHostServices/server-info 使用同一个 serverId，禁止二次推导分叉。
        serverId,
      });
    const relay = await startRelay();
    webRemoteControl = {
      // 修复（2026-11-22）：enabled 旧取 relay.status==="started" 的启动时一次性快照，
      // 与 /api/web-remote-control/pairing 的实时 enabled 语义冲突（auth-required 时一处
      // false 一处按「已尝试启用」报 error），且 /api/server-info 返回常量对象永远不会翻转。
      // 拆分后 enabled 只表达 env 配置启用（本分支内恒 true），连接健康经 connectionStatus
      // 与 pairing 端点下发。
      enabled: true,
      relayWsUrl: relay.config.relayWsUrl,
      endpointOrigin: relay.config.endpointOrigin,
      connectionStatus: relay.status,
    };
    // 配对状态每次请求实时读 manager（starting→waiting-terminal 且 qrUrl 未生成、
    // auth 门禁→enabled=false+error 等都随状态机变化），不能复用上面的启动时快照。
    // 运行时开关（POST /api/web-remote-control/enabled）翻转开关位时同步启停 relay，
    // read() 即配对端点的实时视图；重启后开关位回落 env（无持久化写入）。
    const runtimeSwitch = createWebRemoteControlRuntimeSwitch({
      startRelay,
      initialHandle: relay,
      log: (message) => console.log(message),
    });
    webRemoteControlPairing = () => runtimeSwitch.read();
    webRemoteControlRuntime = runtimeSwitch;
    console.log(
      `[zcode-server:http] web remote control device relay ${relay.status} (relay=${relay.config.relayWsUrl} mid=${relay.deviceMid})`,
    );
  }

  createHttpServer(services, port, {
    serverId,
    workspaceIdentityMapper,
    migrationFailedPathCount,
    virtualProjects: true,
    topicResourcePeers,
    browserControl,
    agentHarnessAdmin: harnessAdmin,
    ...(acpEndpoint ? { acp: acpEndpoint } : {}),
    // 命令端点（面板操控 agent 浏览器）默认关闭：仅在配置了 auth token 或显式
    // env opt-in 时开启，无鉴权局域网部署不得被任意页面借 CSRF 驱动。
    browserControlCommandsEnabled: Boolean(authToken) || isBrowserControlCommandsOptIn(process.env),
    ...(host ? { host } : {}),
    ...(staticRoot ? { staticRoot, spaFallback: true } : {}),
    ...(authToken ? { authToken, authRequired: true } : {}),
    ...(webRemoteControl ? { webRemoteControl } : {}),
    ...(webRemoteControlPairing ? { webRemoteControlPairing } : {}),
    ...(webRemoteControlRuntime ? { webRemoteControlRuntime } : {}),
  });
}

void main().catch((error: unknown) => {
  console.error("[zcode-server:http] startup failed", error);
  process.exitCode = 1;
});
