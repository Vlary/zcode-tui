import { useCallback, useEffect, useState } from "react";
import type { BrowserCommand, BrowserCommandResult } from "@zcode/shared";
import {
  executeBrowserControlCommand,
  fetchBrowserControlScreenshot,
  fetchBrowserControlStatus,
  type BrowserControlPanelStatus,
} from "./client.js";

/**
 * Agent 浏览器控制面板的观察轮询 + 命令状态。
 *
 * 轮询策略（第一期不引入 startScreencast/SSE，docs spec「轮询策略」）：
 * - GET /status 5s；GET /screenshot 自适应——截图变化（页面活跃/加载中）后 ~800ms 提频，
 *   连续无变化逐步降到 2.5s；
 * - 仅面板 visible 且 document 可见时轮询；两者任一不满足即挂起（不发请求）；
 * - 观察轮询不触碰 observedSessions 活动时间（无人值守面板不得无限保活）。
 *
 * 命令（用户显式动作）：
 * - page 命令一律显式带 tabId（评审修订「tab 耦合」）：面板查看态不得改写 agent
 *   不带 tabId 命令的默认目标，也不得在空会话隐式建 tab；仅 navigate/newTab/list 允许不带；
 * - 命令响应中的 state（url/canGoBack/canGoForward…）回填工具栏按钮态；
 *   观察轮询（status/screenshot）不回传 state，因此按钮态只在用户操作后刷新，
 *   不用 getState 轮询（getState 走 command 端点会 touch 闲置计时，违背保活语义）。
 */

const STATUS_POLL_INTERVAL_MS = 5_000;
const SCREENSHOT_ACTIVE_INTERVAL_MS = 800;
const SCREENSHOT_IDLE_INTERVAL_MS = 2_500;
const SCREENSHOT_SLOWDOWN_FACTOR = 1.5;
/** 命令触发页面跳转后给渲染留出的首帧延迟，再拉取新截图。 */
const POST_COMMAND_SCREENSHOT_DELAY_MS = 400;

export interface BrowserControlPageState {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  /**
   * 页面逻辑视口尺寸（BrowserCommandResult.state 透传，adapters readManagedPageState）。
   * 面板用它断言坐标换算不变量「截图 naturalWidth/Height == 页面 CSS px」
   * （docs spec 第六轮修复 A3）：mismatch 时点击坐标不可信，footer 显示警告。
   */
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface WebBrowserControlPanelState {
  status: BrowserControlPanelStatus | null;
  statusError: string | null;
  screenshotDataUrl: string | null;
  screenshotError: string | null;
  pageState: BrowserControlPageState | null;
  selectedTabId: string | null;
  commandError: string | null;
  /** 命令可用：browser-control 启用、可用且已观察到 agent 会话。 */
  commandsEnabled: boolean;
  selectTab: (tabId: string) => void;
  sendCommand: (command: BrowserCommand) => Promise<BrowserCommandResult | null>;
  refresh: () => void;
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

/** 允许不带 tabId 的方法：navigate/newTab 是显式开页动作，list 是会话级枚举。 */
const IMPLICIT_TAB_METHODS = new Set(["navigate", "newTab", "list"]);

/**
 * 有页面副作用的命令方法：成功后立即触发截图刷新（docs spec 第六轮修复 A1）。
 * 修复原因：旧触发条件 result.tab||result.tabs 只覆盖 newTab/list；这些方法成功后仅返回
 * {ok:true}（navigate/back/forward/reload 带 state 但无 tab），面板要等下一轮截图轮询
 * （800ms~2.5s）才可见效果——交互上表现为「点击/导航没反应」。getState/screenshot/list
 * 等只读方法不在列（探针不得触发刷新）。
 */
const SIDE_EFFECT_COMMAND_METHODS = new Set([
  "navigate",
  "back",
  "forward",
  "reload",
  "click",
  "type",
  "press",
  "cuaKeypress",
  "cuaScroll",
]);

export function useWebBrowserControlPanelState(options: {
  visible: boolean;
}): WebBrowserControlPanelState {
  const { visible } = options;
  const [status, setStatus] = useState<BrowserControlPanelStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [screenshotDataUrl, setScreenshotDataUrl] = useState<string | null>(null);
  const [screenshotError, setScreenshotError] = useState<string | null>(null);
  const [pageState, setPageState] = useState<BrowserControlPageState | null>(null);
  const [selectedTabId, setSelectedTabId] = useState<string | null>(null);
  const [commandError, setCommandError] = useState<string | null>(null);
  // refreshTick：命令后/手动刷新时立即触发一轮观察轮询。
  const [refreshTick, setRefreshTick] = useState(0);

  const pollStatus = useCallback(async (signal: AbortSignal) => {
    try {
      const next = await fetchBrowserControlStatus(signal);
      setStatus(next);
      setStatusError(null);
    } catch (error) {
      if (signal.aborted) return;
      setStatusError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  // 观察轮询循环：visible 与 document 可见性共同门控；不可见时清空定时器并挂起。
  // 定时器句柄收在闭包变量里并由唯一的 schedule* 入口管理，避免 visibilitychange
  // 恢复时叠加第二条轮询链。
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    let disposed = false;
    let statusTimer: number | undefined;
    let screenshotTimer: number | undefined;
    let screenshotIntervalMs = SCREENSHOT_ACTIVE_INTERVAL_MS;
    let lastScreenshotUrl: string | null = null;

    const clearScreenshotTimer = () => {
      if (screenshotTimer !== undefined) {
        window.clearTimeout(screenshotTimer);
        screenshotTimer = undefined;
      }
    };

    const runScreenshotPoll = async () => {
      const previousUrl = lastScreenshotUrl;
      const next = await fetchBrowserControlScreenshot(
        selectedTabId ? { tabId: selectedTabId } : {},
        controller.signal,
      );
      if (disposed || controller.signal.aborted) return;
      let nextUrl: string | null = null;
      if (next) {
        nextUrl = `data:${next.mimeType};base64,${next.base64}`;
        setScreenshotDataUrl(nextUrl);
        setScreenshotError(null);
      } else {
        // 409：浏览器可用但还没有 tab（观察轮询不得隐式建 tab），显示空态。
        setScreenshotDataUrl(null);
        setScreenshotError(null);
      }
      const changed = nextUrl !== null && nextUrl !== previousUrl;
      lastScreenshotUrl = nextUrl;
      // 加载/交互后提频；连续无变化按倍率降到 idle 档，避免常驻 800ms 轮询。
      screenshotIntervalMs = changed
        ? SCREENSHOT_ACTIVE_INTERVAL_MS
        : Math.min(
            Math.round(screenshotIntervalMs * SCREENSHOT_SLOWDOWN_FACTOR),
            SCREENSHOT_IDLE_INTERVAL_MS,
          );
      if (!disposed) scheduleScreenshot(screenshotIntervalMs);
    };

    const scheduleScreenshot = (delayMs: number) => {
      clearScreenshotTimer();
      screenshotTimer = window.setTimeout(() => {
        if (!isDocumentVisible()) {
          // 页面进入后台：暂停轮询，恢复可见时由 visibilitychange 立即拉一次。
          return;
        }
        void runScreenshotPoll();
      }, delayMs);
    };

    const scheduleStatus = () => {
      if (statusTimer !== undefined) window.clearTimeout(statusTimer);
      statusTimer = window.setTimeout(async () => {
        await pollStatus(controller.signal);
        if (!disposed && isDocumentVisible()) scheduleStatus();
      }, STATUS_POLL_INTERVAL_MS);
    };

    const handleVisibilityChange = () => {
      if (!isDocumentVisible() || disposed) {
        clearScreenshotTimer();
        if (statusTimer !== undefined) {
          window.clearTimeout(statusTimer);
          statusTimer = undefined;
        }
        return;
      }
      void pollStatus(controller.signal);
      scheduleStatus();
      scheduleScreenshot(0);
    };

    void pollStatus(controller.signal);
    scheduleStatus();
    scheduleScreenshot(0);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      disposed = true;
      controller.abort();
      if (statusTimer !== undefined) window.clearTimeout(statusTimer);
      clearScreenshotTimer();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [pollStatus, refreshTick, selectedTabId, visible]);

  const sendCommand = useCallback(
    async (command: BrowserCommand): Promise<BrowserCommandResult | null> => {
      // page 命令补显式 tabId：查看目标 tab 优先选中态；没有选中态（空会话）时照发——
      // 仅 navigate/newTab/list 能过 server 白名单，其余会被拒并给出可读错误。
      const hasTabId = "tabId" in command && Boolean(command.tabId);
      const resolvedCommand =
        !hasTabId && !IMPLICIT_TAB_METHODS.has(command.method) && selectedTabId
          ? ({ ...command, tabId: selectedTabId } as BrowserCommand)
          : command;
      try {
        const result = await executeBrowserControlCommand({ command: resolvedCommand });
        setCommandError(result.ok ? null : (result.error?.message ?? "command failed"));
        if (result.ok && result.state) {
          setPageState({
            url: result.state.url,
            title: result.state.title,
            canGoBack: result.state.canGoBack,
            canGoForward: result.state.canGoForward,
            ...(result.state.viewportWidth !== undefined
              ? { viewportWidth: result.state.viewportWidth }
              : {}),
            ...(result.state.viewportHeight !== undefined
              ? { viewportHeight: result.state.viewportHeight }
              : {}),
          });
        }
        if (
          result.ok &&
          (result.tab || result.tabs || SIDE_EFFECT_COMMAND_METHODS.has(command.method))
        ) {
          // newTab/list 等回传 tabs 时对齐 status 视图；副作用命令（click/type/navigate…）
          // 成功后立即补拉截图——不等下一轮轮询，避免「点了没反应」的观感（修复 A1）。
          if (result.tab) setSelectedTabId(result.tab.tabId);
          setRefreshTick((tick) => tick + 1);
          window.setTimeout(
            () => setRefreshTick((tick) => tick + 1),
            POST_COMMAND_SCREENSHOT_DELAY_MS,
          );
        }
        return result;
      } catch (error) {
        setCommandError(error instanceof Error ? error.message : String(error));
        return null;
      }
    },
    [selectedTabId],
  );

  const selectTab = useCallback((tabId: string) => {
    // 评审修订（tab 耦合）：切换查看目标只改本地轮询与命令寻址，
    // 不发送 activateTab（那会改写 agent 不带 tabId 命令的默认目标）。
    setSelectedTabId(tabId);
    setRefreshTick((tick) => tick + 1);
  }, []);

  const refresh = useCallback(() => {
    setRefreshTick((tick) => tick + 1);
  }, []);

  const available = status?.enabled === true && status.available === true;
  return {
    status,
    statusError,
    screenshotDataUrl,
    screenshotError,
    pageState,
    selectedTabId,
    commandError,
    commandsEnabled: available && Boolean(status?.sessionId),
    selectTab,
    sendCommand,
    refresh,
  };
}
