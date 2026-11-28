import {
  createManagedCdpBrowserRuntime,
  type ManagedCdpBrowserRuntime,
} from "@zcode/adapters/browser";
import type { BrowserControlExecutor } from "@zcode/services/node";
import {
  formatLogPrefix,
  type BrowserBackendDescriptor,
  type BrowserCommand,
  type BrowserCommandResult,
} from "@zcode/shared";

/**
 * Web（standalone server）模式的 browser-use 执行桥。
 *
 * 桌面模式下 executor 由 Desktop Host 注入（host→main WebContentsView+CDP）；Web 模式没有
 * Electron main，因此这里在 server 进程内创建 ManagedCdp 无头 Chromium 运行时，把
 * BrowserControlPort 适配成 Services 认识的 BrowserControlExecutor。
 *
 * 设计约束：
 * - 浏览器按需启动（首次 list/execute 才 launch），server 启动过程不依赖 Chromium；
 * - 缺少 Playwright/Chromium、显式 executablePath 无效、launch 失败时只降级为
 *   “browser 不可用”（list 返回空、execute 返回 backend_unavailable），并记录一次日志，
 *   绝不向调用栈抛出导致 server 崩溃；
 * - 不做任何随机性/加解密替代，token/密钥语义不受影响。
 */

/** 关闭 browser-use 执行桥的 env 开关（默认开启；0/false/off 关闭）。 */
export const SERVER_BROWSER_CONTROL_ENV = "ZCODE_SERVER_BROWSER_CONTROL";
/** 显式指定 Chromium/Chrome 可执行文件绝对路径（容器内无浏览器时使用）。 */
export const SERVER_BROWSER_EXECUTABLE_ENV = "ZCODE_BROWSER_EXECUTABLE";
/**
 * 无 token 部署下显式开启 POST /api/browser-control/command 写端点的 env 开关。
 * 命令端点把面板从只读观察升级为操控 agent 浏览器（navigate/click/type）；无鉴权
 * 部署默认关闭，避免局域网内任意页面借 CSRF 驱动 agent 会话（http.ts 同步校验
 * Content-Type 与 Origin/Sec-Fetch-Site，此处是能力面门禁）。
 */
export const SERVER_BROWSER_CONTROL_COMMANDS_ENV = "ZCODE_SERVER_BROWSER_CONTROL_COMMANDS";

/**
 * 无 agent 会话部署下显式开启「面板手动会话」的 env 开关（默认关闭）。
 * 修复原因：standalone server 部署可能长期没有 agent runtime（无模型/无会话），
 * 面板观察的会话白名单只收 agent 驱动过的 sessionId，导致「截图流更新/点击输入
 * 转发」在这类部署上永不可达、也无法验收。开启后，无显式会话且无最近 agent 会话
 * 时回退到固定手动会话（独立 BrowserContext，不承载 agent 上下文）；agent 会话
 * 一旦出现仍优先。安全边界与 COMMANDS 开关同模式：部署级显式 opt-in，命令端点
 * 的三重门禁（能力门禁/CSRF/命令白名单）不因此放宽。
 */
export const SERVER_BROWSER_CONTROL_MANUAL_SESSION_ENV =
  "ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION";

/** 面板手动会话的固定 ID：与 agent 会话同格式，但不由 executor 登记。 */
const MANUAL_SESSION_ID = "manual-panel";

/**
 * 「agent 正在用浏览器」的活动判定窗口（docs spec 第六轮修复 B2）：executor 被驱动后
 * 5 分钟内视为活跃。窗口覆盖一次 turn 内的调用间隔；agent 停止后探测自然回落 false，
 * 再次驱动会重新点亮（前端按 false→true 边沿 reveal 面板）。
 */
const AGENT_ACTIVITY_WINDOW_MS = 5 * 60 * 1000;

export function isBrowserControlCommandsOptIn(env: Record<string, string | undefined>): boolean {
  const raw = env[SERVER_BROWSER_CONTROL_COMMANDS_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function isBrowserControlManualSessionOptIn(
  env: Record<string, string | undefined>,
): boolean {
  const raw = env[SERVER_BROWSER_CONTROL_MANUAL_SESSION_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export interface ServerBrowserControlTab {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

/** GET /api/browser-control/status 的响应契约（Web 面板按同一字段约定实现）。 */
export interface ServerBrowserControlStatus {
  enabled: boolean;
  available: boolean;
  /** 降级原因：未安装 Chromium、launch 失败或 env 关闭。 */
  degradedReason?: string;
  browserId?: string;
  browserGeneration?: number;
  /** 当前观察的 agent 会话（服务端记录的最后一次 agent 调用）。 */
  sessionId?: string;
  tabs: ServerBrowserControlTab[];
  currentUrl?: string;
  title?: string;
}

export type ServerBrowserControlScreenshot =
  | { ok: true; mimeType: "image/png"; base64: string; tabId: string }
  | { ok: false; error: string };

/** POST /api/browser-control/command 的响应契约：成功即后端 BrowserCommandResult。 */
export type ServerBrowserControlCommandResult = BrowserCommandResult;

/**
 * GET /api/browser-control/agent-activity 的响应契约（docs spec 第六轮修复 B2）。
 * `active` = 最近 AGENT_ACTIVITY_WINDOW_MS 内 executor.list/execute 被 agent 驱动过——
 * 供 Web 前端在面板未打开时探测「agent 正在用浏览器」并自动 reveal 面板。
 * 零副作用：只读闭包时间戳，不 ensureRuntime/list，不会为探测拉起 Chromium；面板交互
 * 命令（executeCommand 路径）不点亮它（手动会话/面板操作不是 agent 活动）；ambient-context
 * 来源（每条消息前的只读 ambient 收集）也不点亮它——那不是 agent 对浏览器的真实使用。
 */
export interface ServerBrowserControlAgentActivity {
  enabled: boolean;
  active: boolean;
  /** 最近一次 agent 驱动（executor.list/execute）的时间戳（ms）；从未驱动过为 null。 */
  lastActivityAt: number | null;
  /**
   * 最近一次 agent 驱动所属会话，与 lastActivityAt 成对写入；从未驱动过为 null。
   * 前端只对当前会话的活动自动展开面板（对齐桌面 shouldReveal 的 session 维度），
   * 后台会话的浏览器活动不再弹开当前面板。
   */
  sessionId: string | null;
}

export interface ServerBrowserControl {
  readonly enabled: boolean;
  /** 注入到 createLocalServices/createServerHostServices；env 关闭时为 undefined。 */
  readonly executor?: BrowserControlExecutor;
  status(input?: { sessionId?: string }): Promise<ServerBrowserControlStatus>;
  screenshot(input?: {
    sessionId?: string;
    tabId?: string;
  }): Promise<ServerBrowserControlScreenshot>;
  agentActivity(): ServerBrowserControlAgentActivity;
  /**
   * 面板交互命令入口（一期不做 startScreencast/SSE，沿用 JSON 请求-响应）：
   * 白名单校验（方法 + tabId + 会话）后执行——交互命令 touch observedSessions
   * 活动时间（手动导航重置 30min 闲置回收），与观察路径的「不 touch」语义分界不变。
   */
  executeCommand(input?: {
    sessionId?: string;
    command: BrowserCommand;
  }): Promise<ServerBrowserControlCommandResult>;
  close(): Promise<void>;
}

/**
 * 面板命令方法白名单：只放行低危导航/输入/读取方法；evaluate/playwright/snapshot 等
 * 高危方法（任意 JS 执行、DOM 结构枚举）一律拒绝。browserViewportSet/Reset 一期不放行：
 * Agent viewport 是固定运行契约（command-metadata.ts:11-15），面板尺寸改写 agent 逻辑
 * viewport 违背「Agent viewport 运行态不得读写」（command-metadata.ts:53），截图缩放由
 * 面板侧 object-contain 完成。
 */
const PANEL_COMMAND_METHODS: readonly BrowserCommand["method"][] = [
  "navigate",
  "back",
  "forward",
  "reload",
  "click",
  "type",
  "press",
  "cuaKeypress",
  "cuaScroll",
  "getState",
  "screenshot",
  "activateTab",
  "newTab",
  "close",
  "list",
];

/**
 * 允许不带 tabId 的方法：navigate/newTab 是显式开页动作，允许 ensureTab 隐式建
 * about:blank；list 是会话级枚举（无 tab 寻址）。其余 page 命令（click/type/press/…）
 * 必须显式带 tabId——缺省会落到 agent 会话的 activeTab（adapters session.ts:35-44
 * 的 ensureTab 取 activeTabId），面板查看态不得改写 agent 不带 tabId 命令的默认
 * 目标，也不得在空会话隐式建 tab。zod 解析不会补 absent optional 字段，因此判断
 * command.tabId 真值而非 "tabId" in command。
 */
const PANEL_COMMAND_IMPLICIT_TAB_METHODS: readonly BrowserCommand["method"][] = [
  "navigate",
  "newTab",
  "list",
];

function panelCommandRejection(message: string): BrowserCommandResult {
  return {
    ok: false,
    error: { code: "capability_unsupported", message },
    elapsedMs: UNAVAILABLE_RESULT_ELAPSED_MS,
  };
}

interface ServerBrowserControlOptions {
  env?: Record<string, string | undefined>;
  log?: (message: string, detail?: unknown) => void;
}

function isDisabled(env: Record<string, string | undefined>): boolean {
  const raw = env[SERVER_BROWSER_CONTROL_ENV]?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const UNAVAILABLE_RESULT_ELAPSED_MS = 0;

function unavailableResult(message: string): BrowserCommandResult {
  return {
    ok: false,
    error: { code: "backend_unavailable", message },
    elapsedMs: UNAVAILABLE_RESULT_ELAPSED_MS,
  };
}

export function createServerBrowserControl(
  options: ServerBrowserControlOptions = {},
): ServerBrowserControl {
  const env = options.env ?? process.env;
  const log =
    options.log ??
    ((message: string, detail?: unknown) => {
      const prefix = formatLogPrefix("zcode-server:browser", process.pid);
      if (detail === undefined) console.warn(prefix, message);
      else console.warn(prefix, message, detail);
    });

  if (isDisabled(env)) {
    log(`browser control disabled by ${SERVER_BROWSER_CONTROL_ENV}`);
    return {
      enabled: false,
      status: async () => ({
        enabled: false,
        available: false,
        degradedReason: `${SERVER_BROWSER_CONTROL_ENV} disabled browser control`,
        tabs: [],
      }),
      screenshot: async () => ({
        ok: false,
        error: `${SERVER_BROWSER_CONTROL_ENV} disabled browser control`,
      }),
      agentActivity: () => ({
        enabled: false,
        active: false,
        lastActivityAt: null,
        sessionId: null,
      }),
      executeCommand: async () =>
        panelCommandRejection(`${SERVER_BROWSER_CONTROL_ENV} disabled browser control`),
      close: async () => {},
    };
  }

  const executablePath = env[SERVER_BROWSER_EXECUTABLE_ENV]?.trim() || undefined;

  let runtime: ManagedCdpBrowserRuntime | undefined;
  let runtimeCreationFailed = false;
  let degradedReason: string | undefined;
  let degradedLogged = false;
  /** 最近一次 agent 调用使用的 session；Web 面板默认观察这个会话。 */
  let lastSessionId: string | undefined;
  /** 最近一次 agent 驱动（executor.list/execute）的时间戳；面板自动 reveal 的探测源。 */
  let lastAgentActivityAt: number | undefined;
  /**
   * 与 lastAgentActivityAt 成对的会话。不复用 lastSessionId：后者是「面板默认观察的会话」，
   * 会被 ambient 收集与面板命令改写，与活动时间戳不属于同一次调用。
   */
  let lastAgentActivitySessionId: string | undefined;
  /**
   * 面板常开修复（2026-11-23）：只有 agent 对浏览器的真实使用才点亮活动。每条消息发送前的
   * 只读 ambient 收集（source="ambient-context"）同样经过 executor.list/execute，此前被一并
   * 点亮，导致纯聊天也触发面板自动展开。CLI 的 interaction/browserList、browserExecute
   * 不带该标记，照常点亮。
   */
  const noteAgentActivity = (input: { sessionId: string; source?: string }): void => {
    if (input.source === "ambient-context") return;
    lastAgentActivityAt = Date.now();
    lastAgentActivitySessionId = input.sessionId;
  };
  /**
   * executor 驱动过的会话白名单（sessionId → 最近活动时间）。
   * 修复原因：ManagedCdp 对每个新 sessionId 都会新建独立 BrowserContext 且无回收；
   * status/screenshot 的 ?sessionId= 若不设防，任意已鉴权客户端都能按需制造 context，
   * 长驻 server 的 Chromium 渲染进程会无限累积。观察路径只放行 agent 真正驱动过的会话，
   * 并在观察入口惰性回收闲置会话（不引入定时器：无人观察就不触发，也不阻止进程退出）。
   */
  const observedSessions = new Map<string, number>();
  const SESSION_IDLE_RECYCLE_MS = 30 * 60 * 1000;
  /**
   * 手动会话回退（ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION，默认关闭）：仅在既无
   * 显式会话也无最近 agent 会话时生效——agent 会话优先的语义不变。观察（status/
   * screenshot）与命令（executeCommand）共用同一解析，保证面板两条链路看到同一会话。
   */
  const manualSessionEnabled = isBrowserControlManualSessionOptIn(env);
  const fallbackSessionId = (): string | undefined =>
    manualSessionEnabled ? MANUAL_SESSION_ID : undefined;

  const noteDegraded = (message: string, error?: unknown): void => {
    degradedReason = message;
    if (!degradedLogged) {
      degradedLogged = true;
      log(message, error === undefined ? undefined : errorMessage(error));
    }
  };

  const ensureRuntime = (): ManagedCdpBrowserRuntime | undefined => {
    if (runtime) return runtime;
    if (runtimeCreationFailed) return undefined;
    try {
      runtime = createManagedCdpBrowserRuntime(
        executablePath
          ? { executablePath, env: env as NodeJS.ProcessEnv }
          : { env: env as NodeJS.ProcessEnv },
      );
      return runtime;
    } catch (error) {
      // 典型原因：ZCODE_BROWSER_EXECUTABLE 不是绝对路径或文件不存在/不可执行。
      runtimeCreationFailed = true;
      noteDegraded(
        `browser control unavailable: failed to create managed CDP runtime (${errorMessage(error)})`,
        error,
      );
      return undefined;
    }
  };

  const descriptorFor = async (
    sessionId: string,
  ): Promise<{ runtime: ManagedCdpBrowserRuntime; browser: BrowserBackendDescriptor }> => {
    const activeRuntime = ensureRuntime();
    if (!activeRuntime) throw new Error(degradedReason ?? "browser control unavailable");
    const descriptors = await activeRuntime.browserControlPort.list({ sessionId });
    const browser = descriptors[0];
    if (!browser) throw new Error("browser control unavailable: no browser backend was discovered");
    return { runtime: activeRuntime, browser };
  };

  const executeForStatus = async (
    sessionId: string,
    command: BrowserCommand,
  ): Promise<BrowserCommandResult> => {
    const { runtime: activeRuntime, browser } = await descriptorFor(sessionId);
    return await activeRuntime.browserControlPort.execute({
      browserId: browser.id,
      browserGeneration: browser.generation,
      sessionId,
      command,
    });
  };
  const recycleIdleSessions = async (): Promise<void> => {
    if (observedSessions.size === 0) return;
    const now = Date.now();
    for (const [sessionId, lastUsedAt] of observedSessions) {
      if (now - lastUsedAt < SESSION_IDLE_RECYCLE_MS) continue;
      observedSessions.delete(sessionId);
      if (lastSessionId === sessionId) lastSessionId = undefined;
      if (!runtime) continue;
      // closeSession 是 BrowserControlPort 的可选方法（并非所有实现都提供，见 contracts
      // browser-control.port.ts 的 closeSession? 声明）；缺席表示无可回收的受管会话，跳过即可。
      try {
        await runtime.browserControlPort.closeSession?.({ sessionId });
      } catch (error) {
        noteDegraded(`browser session recycle failed: ${errorMessage(error)}`, error);
      }
    }
  };

  /** 未登记会话的拒绝文案；白名单内返回 undefined。 */
  const rejectUnobservedSession = (sessionId: string): string | undefined => {
    if (observedSessions.has(sessionId)) return undefined;
    // 手动会话是部署级显式 opt-in 的公开观察目标（不承载 agent 上下文），与缺省
    // 回退路径（fallbackSessionId）保持同一可达性：显式请求它也不得被白名单拒绝，
    // 否则面板「缺省可用、显式被拒」会出现两条不一致的会话语义。
    if (manualSessionEnabled && sessionId === MANUAL_SESSION_ID) return undefined;
    return (
      `session ${sessionId} has not been driven by the agent; ` +
      "only agent-driven sessions can be observed"
    );
  };

  /**
   * agent 会话/回合生命周期命令的落点（2026-11-23 第八轮修复）。
   *
   * 根因：CLI 的 browser-control-broker 在回合结束、会话关闭时经 interaction/browserExecute 下发
   * turnEnded / closeSession，并把 ok:false 当作「Browser lifecycle cleanup failed」。此前这里把它们
   * 当页面命令转给 ManagedCdp.execute——后者对这组方法固定回 capability_unsupported，且转发前已
   * ensureSession：于是每个浏览器回合结束都报 turn_cleanup.failed，会话闲置停用时资源释放失败，
   * 整个会话进入「Session runtime release failed」。ManagedCdp 的 BrowserControlPort 本身有同名方法，
   * 这里直接落到它们；runtime 尚未创建（会话从未触发浏览器命令）时无可取消/关闭，直接确认。
   *
   * 生命周期命令不是 agent 对浏览器的使用：不 ensureRuntime、不点亮 agent 活动、不登记观察白名单。
   * 返回 undefined 表示不是生命周期命令，交回页面命令路径。
   */
  const runAgentLifecycleCommand = async (input: {
    sessionId: string;
    turnId?: string;
    command: BrowserCommand;
  }): Promise<BrowserCommandResult | undefined> => {
    const startedAt = Date.now();
    const { command, sessionId } = input;
    if (
      command.method === "cancelRequest" ||
      command.method === "openScope" ||
      command.method === "releaseScope"
    ) {
      // ManagedCdp 不支持控制域，也不按 CLI 的 requestId 取消（在途表以内部 id 为键）；原样转发
      // 只会为已关闭的会话重建 BrowserContext 再返回同一个错误。回合取消由 turnEnded 兜底。
      return {
        ok: false,
        error: {
          code: "capability_unsupported",
          message: `Browser command '${command.method}' is unavailable in managed headless CDP`,
        },
        elapsedMs: UNAVAILABLE_RESULT_ELAPSED_MS,
      };
    }
    if (command.method !== "turnEnded" && command.method !== "closeSession") return undefined;
    const port = runtime?.browserControlPort;
    try {
      if (command.method === "turnEnded") {
        await port?.turnEnded?.({ sessionId, ...(input.turnId ? { turnId: input.turnId } : {}) });
      } else {
        await port?.closeSession?.({ sessionId });
        // 会话已释放：面板不得再按白名单为它重建 context；重新激活后的下一次 agent 驱动会重新登记。
        observedSessions.delete(sessionId);
        if (lastSessionId === sessionId) lastSessionId = undefined;
      }
    } catch (error) {
      // 如实失败：CLI 侧的会话释放会随之失败并保留重试责任，这里不伪造成功。
      log(`browser ${command.method} failed: ${errorMessage(error)}`);
      return {
        ok: false,
        error: { code: "execution_error", message: errorMessage(error) },
        elapsedMs: Date.now() - startedAt,
      };
    }
    return { ok: true, elapsedMs: Date.now() - startedAt };
  };

  const executor: BrowserControlExecutor = {
    async list(input) {
      lastSessionId = input.sessionId;
      noteAgentActivity(input);
      observedSessions.set(input.sessionId, Date.now());
      const activeRuntime = ensureRuntime();
      if (!activeRuntime) return [];
      try {
        return await activeRuntime.browserControlPort.list({
          sessionId: input.sessionId,
          ...(input.turnId ? { turnId: input.turnId } : {}),
        });
      } catch (error) {
        // 缺 Chromium / launch 失败：对 agent 表现为“没有可用 browser”，而不是 RPC 错误。
        noteDegraded(
          `browser control unavailable: ${errorMessage(error)}. ` +
            `Install Chromium or set ${SERVER_BROWSER_EXECUTABLE_ENV} to an absolute executable path.`,
          error,
        );
        return [];
      }
    },
    async execute(input) {
      const lifecycleResult = await runAgentLifecycleCommand(input);
      if (lifecycleResult) return lifecycleResult;
      lastSessionId = input.sessionId;
      noteAgentActivity(input);
      observedSessions.set(input.sessionId, Date.now());
      const activeRuntime = ensureRuntime();
      if (!activeRuntime) {
        return unavailableResult(degradedReason ?? "browser control unavailable");
      }
      try {
        let browserId = input.browserId;
        let browserGeneration = input.browserGeneration;
        if (!browserId || browserGeneration === undefined) {
          // agent 通常带着 discovery 得到的 backend identity；缺省时补一次 discovery。
          const descriptors = await activeRuntime.browserControlPort.list({
            sessionId: input.sessionId,
          });
          const browser = descriptors[0];
          if (!browser) {
            return unavailableResult(
              "browser control unavailable: no browser backend was discovered",
            );
          }
          browserId = browser.id;
          browserGeneration = browser.generation;
        }
        return await activeRuntime.browserControlPort.execute({
          browserId,
          browserGeneration,
          sessionId: input.sessionId,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          command: input.command,
        });
      } catch (error) {
        noteDegraded(`browser control unavailable: ${errorMessage(error)}`, error);
        return unavailableResult(degradedReason ?? "browser control unavailable");
      }
    },
  };

  const status = async (input?: { sessionId?: string }): Promise<ServerBrowserControlStatus> => {
    await recycleIdleSessions();
    // 显式指定的会话必须在白名单内：否则观察请求本身会为任意 sessionId 新建 BrowserContext。
    const requestedSessionId = input?.sessionId?.trim() || undefined;
    if (requestedSessionId) {
      const rejection = rejectUnobservedSession(requestedSessionId);
      if (rejection) {
        return { enabled: true, available: false, degradedReason: rejection, tabs: [] };
      }
    }
    const sessionId = requestedSessionId || lastSessionId || fallbackSessionId();
    if (!sessionId) {
      return {
        enabled: true,
        available: false,
        // 修复原因：无 agent 会话是常见初始态而非故障，此前不返回 degradedReason，
        // Web 观察面板的降级文案会落到 "unknown"，无法区分「还没会话」与真实故障。
        // 与 screenshot 的无会话错误文案保持一致；已有真实降级记录时优先展示它。
        degradedReason: degradedReason ?? "No agent browser session has been observed yet",
        tabs: [],
      };
    }
    try {
      const { runtime: activeRuntime, browser } = await descriptorFor(sessionId);
      const listResult = await activeRuntime.browserControlPort.execute({
        browserId: browser.id,
        browserGeneration: browser.generation,
        sessionId,
        command: { method: "list" },
      });
      if (!listResult.ok) {
        const message = listResult.error?.message ?? "browser tab listing failed";
        if (degradedReason === undefined) degradedReason = message;
        return {
          enabled: true,
          available: false,
          degradedReason: message,
          sessionId,
          tabs: [],
        };
      }
      const tabs: ServerBrowserControlTab[] = (listResult.tabs ?? []).map((tab) => ({
        tabId: tab.tabId,
        url: tab.url,
        title: tab.title,
        active: tab.active === true,
      }));
      const current = tabs.find((tab) => tab.active) ?? tabs.at(-1);
      return {
        enabled: true,
        available: true,
        browserId: browser.id,
        browserGeneration: browser.generation,
        sessionId,
        tabs,
        ...(current ? { currentUrl: current.url, title: current.title } : {}),
      };
    } catch (error) {
      noteDegraded(`browser control unavailable: ${errorMessage(error)}`, error);
      return {
        enabled: true,
        available: false,
        degradedReason: degradedReason ?? errorMessage(error),
        sessionId,
        tabs: [],
      };
    }
  };

  const screenshot = async (input?: {
    sessionId?: string;
    tabId?: string;
  }): Promise<ServerBrowserControlScreenshot> => {
    await recycleIdleSessions();
    // 与 status 相同的白名单：观察请求不得为任意 sessionId 新建 BrowserContext。
    const requestedSessionId = input?.sessionId?.trim() || undefined;
    if (requestedSessionId) {
      const rejection = rejectUnobservedSession(requestedSessionId);
      if (rejection) return { ok: false, error: rejection };
    }
    const sessionId = requestedSessionId || lastSessionId || fallbackSessionId();
    if (!sessionId) {
      return { ok: false, error: "No agent browser session has been observed yet" };
    }
    try {
      // 先确认已有 tab：screenshot 的 ensureTab 会在空会话里新建 about:blank，
      // 面板轮询不能因此改变 agent 会话的 tab 集合（只读观察）。
      const listResult = await executeForStatus(sessionId, { method: "list" });
      if (!listResult.ok) {
        return { ok: false, error: listResult.error?.message ?? "browser tab listing failed" };
      }
      const tabs = listResult.tabs ?? [];
      const tabId =
        input?.tabId?.trim() || tabs.find((tab) => tab.active)?.tabId || tabs.at(-1)?.tabId;
      if (!tabId) return { ok: false, error: "The agent browser has no open tabs yet" };

      const result = await executeForStatus(sessionId, { method: "screenshot", tabId });
      if (!result.ok) {
        return { ok: false, error: result.error?.message ?? "screenshot failed" };
      }
      if (!result.image) return { ok: false, error: "screenshot returned no image payload" };
      return { ok: true, mimeType: "image/png", base64: result.image.base64, tabId };
    } catch (error) {
      noteDegraded(`browser control unavailable: ${errorMessage(error)}`, error);
      return { ok: false, error: degradedReason ?? errorMessage(error) };
    }
  };

  const executeCommand = async (input?: {
    sessionId?: string;
    command: BrowserCommand;
  }): Promise<ServerBrowserControlCommandResult> => {
    const command = input?.command;
    if (!command) {
      return panelCommandRejection("browser command payload is required");
    }
    if (!PANEL_COMMAND_METHODS.includes(command.method)) {
      return panelCommandRejection(
        `browser command method ${command.method} is not allowed for the panel`,
      );
    }
    // zod 解析不会补 absent optional 字段，因此判 command.tabId 真值（联合上部分
    // 成员无 tabId 字段，用 in 收窄）而不是 "tabId" in command。
    const commandTabId = "tabId" in command ? command.tabId : undefined;
    if (!PANEL_COMMAND_IMPLICIT_TAB_METHODS.includes(command.method) && !commandTabId) {
      return panelCommandRejection(
        `browser command ${command.method} requires an explicit tabId; implicit active-tab targeting is reserved for the agent`,
      );
    }
    // 会话边界与 status/screenshot 一致：显式会话必须在白名单内（不新建 context）；
    // 缺省沿用最近 agent 会话；两者皆无时不驱动（面板不得凭空制造会话）——除非部署
    // 显式开启手动会话（fallbackSessionId，见 env 注释），供无 agent runtime 的
    // standalone 部署保住面板操控链路。
    await recycleIdleSessions();
    const requestedSessionId = input?.sessionId?.trim() || undefined;
    if (requestedSessionId) {
      const rejection = rejectUnobservedSession(requestedSessionId);
      if (rejection) return panelCommandRejection(rejection);
    }
    const sessionId = requestedSessionId || lastSessionId || fallbackSessionId();
    if (!sessionId) {
      return panelCommandRejection("No agent browser session has been observed yet");
    }
    // 交互命令 touch 白名单活动时间并沿用最近会话（与 agent 侧 executor.execute 同
    // 语义）：手动导航天然重置 30min 闲置回收；观察路径（status/screenshot）保持
    // 不 touch。不直接复用 executor 变量——其签名要求 agent 上下文字段
    // （requestId/workspaceKey/…），面板侧没有这些事实，底层执行走 executeForStatus。
    observedSessions.set(sessionId, Date.now());
    lastSessionId = sessionId;
    return await executeForStatus(sessionId, command);
  };

  const agentActivity = (): ServerBrowserControlAgentActivity => ({
    enabled: true,
    active:
      lastAgentActivityAt !== undefined &&
      Date.now() - lastAgentActivityAt < AGENT_ACTIVITY_WINDOW_MS,
    lastActivityAt: lastAgentActivityAt ?? null,
    sessionId: lastAgentActivitySessionId ?? null,
  });

  return {
    enabled: true,
    executor,
    status,
    screenshot,
    agentActivity,
    executeCommand,
    async close() {
      const activeRuntime = runtime;
      runtime = undefined;
      if (activeRuntime) await activeRuntime.close();
    },
  };
}
