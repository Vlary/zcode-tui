import type { BrowserCommand, BrowserCommandResult } from "@zcode/shared";

/**
 * browser-control-web 的同源 HTTP 客户端（GET /api/browser-control/status|screenshot +
 * POST /api/browser-control/command）。
 *
 * 职责边界（docs/browser-use/2026-11-22-web-standalone-browser-control-spec.md）：
 * - status/screenshot 是纯观察轮询，不触碰 server 的 observedSessions 活动时间
 *   （无人值守面板不得无限保活 agent 会话）；
 * - command 只在用户显式动作时调用（navigate/click/type…），server 会 touch 白名单
 *   活动时间并重置 30min 闲置回收——因此本模块的面板绝不把 command 用于轮询。
 * - command 端点强制 Content-Type: application/json 并受同源/CSRF 校验（server http.ts），
 *   fetch 默认同源 credentials + JSON 头即可满足。
 */

export interface BrowserControlPanelTab {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserControlPanelStatus {
  enabled: boolean;
  available: boolean;
  degradedReason?: string;
  browserId?: string;
  browserGeneration?: number;
  sessionId?: string;
  tabs: BrowserControlPanelTab[];
  currentUrl?: string;
  title?: string;
}

export interface BrowserControlPanelScreenshot {
  mimeType: string;
  base64: string;
  /** 截图实际来源 tab；无 tab 时端点返回 409 语义（见 fetchBrowserControlScreenshot）。 */
  tabId: string;
}

/** GET /api/browser-control/agent-activity 响应（docs spec 第六轮修复 B2）。 */
export interface BrowserControlAgentActivity {
  enabled: boolean;
  active: boolean;
  lastActivityAt: number | null;
  /**
   * 活动所属会话（面板常开修复，2026-11-23）；从未驱动过为 null。自动展开只对当前会话
   * 生效；旧 server 未下发该字段时按 null 处理（fail-closed：不展开），不会退化成
   * 「任意会话的活动都弹开当前面板」。
   */
  sessionId: string | null;
}

/**
 * 「agent 正在用浏览器」探测：面板未打开时的低频轮询源（自动 reveal 的边沿信号）。
 * 服务端实现零副作用（只读闭包时间戳，不 ensureRuntime/list），不会为探测拉起 Chromium。
 */
export async function fetchBrowserControlAgentActivity(
  signal?: AbortSignal,
): Promise<BrowserControlAgentActivity> {
  const response = await fetch("/api/browser-control/agent-activity", {
    credentials: "same-origin",
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const payload = (await response.json()) as Partial<BrowserControlAgentActivity>;
  return {
    enabled: payload.enabled === true,
    active: payload.active === true,
    lastActivityAt: typeof payload.lastActivityAt === "number" ? payload.lastActivityAt : null,
    sessionId:
      typeof payload.sessionId === "string" && payload.sessionId ? payload.sessionId : null,
  };
}

/** 命令端点失败（非 BrowserCommandResult 的 4xx）：只保留可展示的 message。 */
export class BrowserControlCommandHttpError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "BrowserControlCommandHttpError";
  }
}

/**
 * 从 4xx 错误体提取可展示文案。两种形态：多数端点是 {error:string}；命令端点 403
 * （commands disabled）返回 BrowserCommandResult 形状（error 为 {code,message} 对象）。
 * 修复原因：旧逻辑只按字符串解析，把 error 对象原样塞进 Error message，面板渲染成
 * 「[object Object]」，操作者无法分辨能力门禁关闭与会话缺失。
 */
export function resolveBrowserControlHttpErrorMessage(payload: unknown, status: number): string {
  const raw = (payload as { error?: unknown } | null | undefined)?.error;
  if (typeof raw === "string") return raw;
  if (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as { message?: unknown }).message === "string"
  ) {
    return (raw as { message: string }).message;
  }
  return `HTTP ${status}`;
}

export async function fetchBrowserControlStatus(
  signal?: AbortSignal,
): Promise<BrowserControlPanelStatus> {
  const response = await fetch("/api/browser-control/status", {
    credentials: "same-origin",
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as BrowserControlPanelStatus;
}

/**
 * 观察截图：200 返回 {ok:true,mimeType,base64,tabId}；无 tab 时端点返回 409——
 * 那是“浏览器可用但暂无页面”的正常态，调用方应显示空态而不是报错。
 */
export async function fetchBrowserControlScreenshot(
  options: { tabId?: string; sessionId?: string } = {},
  signal?: AbortSignal,
): Promise<BrowserControlPanelScreenshot | null> {
  const params = new URLSearchParams();
  if (options.tabId) params.set("tabId", options.tabId);
  if (options.sessionId) params.set("sessionId", options.sessionId);
  const query = params.toString();
  const response = await fetch(`/api/browser-control/screenshot${query ? `?${query}` : ""}`, {
    credentials: "same-origin",
    signal,
    cache: "no-store",
  });
  if (response.status === 409) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    ok: boolean;
    mimeType?: string;
    base64?: string;
    tabId?: string;
    error?: string;
  };
  if (!payload.ok || !payload.base64) {
    throw new Error(payload.error ?? "screenshot unavailable");
  }
  return {
    mimeType: payload.mimeType ?? "image/png",
    base64: payload.base64,
    tabId: payload.tabId ?? "",
  };
}

/**
 * 用户显式动作专用：POST /api/browser-control/command。
 * 返回 BrowserCommandResult（ok=false 时由调用方展示 error.message）。
 * 服务端方法白名单外的命令（evaluate/playwright 等）会被拒——客户端不越权拼装。
 */
export async function executeBrowserControlCommand(
  input: { sessionId?: string; command: BrowserCommand },
  signal?: AbortSignal,
): Promise<BrowserCommandResult> {
  const response = await fetch("/api/browser-control/command", {
    method: "POST",
    credentials: "same-origin",
    signal,
    headers: {
      // 写端点强制 JSON Content-Type（CSRF 门禁的一部分，见 server http.ts）。
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      command: input.command,
    }),
  });
  if (!response.ok) {
    // 4xx 错误体有两种形态（见 resolveBrowserControlHttpErrorMessage）；解析失败回
    // HTTP <status> 兜底，绝不让对象形态泄进 Error message 渲染成「[object Object]」。
    const detail = await response
      .json()
      .then((payload) => resolveBrowserControlHttpErrorMessage(payload, response.status))
      .catch(() => `HTTP ${response.status}`);
    throw new BrowserControlCommandHttpError(detail, response.status);
  }
  return (await response.json()) as BrowserCommandResult;
}

/** 面板可导航 URL 白名单，与 server 侧 isAllowedManagedBrowserUrl 同口径。 */
export function isBrowserControlNavigableUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    /^https?:\/\/\S+$/iu.test(trimmed) ||
    /^about:blank$/iu.test(trimmed) ||
    // 无 scheme 输入按域名处理，交给 server 端归一（http:// 前缀补全在这里做）。
    /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/u.test(trimmed)
  );
}

/** 把地址栏输入归一成可提交 URL；不合法时返回 null（不发起导航）。 */
export function normalizeBrowserControlAddressInput(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed === "about:blank") return trimmed;
  if (/^https?:\/\/\S+$/iu.test(trimmed)) return trimmed;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]\S*)?$/u.test(trimmed)) return `http://${trimmed}`;
  return null;
}
