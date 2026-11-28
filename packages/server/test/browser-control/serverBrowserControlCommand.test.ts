import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceCollection } from "@zcode/services";
import type { BrowserCommand, BrowserCommandResult } from "@zcode/shared";
import type { ManagedCdpBrowserRuntime } from "@zcode/adapters/browser";
import {
  createServerBrowserControl,
  isBrowserControlCommandsOptIn,
  isBrowserControlManualSessionOptIn,
} from "../../src/browser-control/serverBrowserControl.js";
import { createHttpServer } from "../../src/http.js";

/**
 * 命令端点（executeCommand / POST /api/browser-control/command）的门禁单测：
 * 方法白名单、tabId 强制、会话白名单、闲置 touch 语义与 HTTP 层 CSRF/Content-Type。
 * Chromium 运行时用 vi.mock 替换（容器内无浏览器，也不真实驱动页面）。
 */

// vi.mock 工厂被提升执行，共享状态必须经 vi.hoisted 提前创建。
const fakeBrowser = vi.hoisted(() => {
  const state: {
    executeCalls: Array<{ sessionId: string; command: unknown }>;
    listCalls: string[];
    /** 面板集成用例操控的可变标签集合与截图负载；默认值保持旧断言语义不变。 */
    tabs: Array<{ tabId: string; url: string; title: string; active: boolean }>;
    imageBase64: string | undefined;
    /** 生命周期命令适配（第八轮）：port 同名方法的调用记录与故障注入。 */
    turnEndedCalls: Array<{ sessionId: string; turnId?: string }>;
    closeSessionCalls: string[];
    closeSessionError: Error | undefined;
    runtimeCount: number;
  } = {
    executeCalls: [],
    listCalls: [],
    tabs: [],
    imageBase64: undefined,
    turnEndedCalls: [],
    closeSessionCalls: [],
    closeSessionError: undefined,
    runtimeCount: 0,
  };
  const createRuntime = (): unknown => {
    state.runtimeCount += 1;
    return {
      browserControlPort: {
        list: async (input: { sessionId: string }) => {
          state.listCalls.push(input.sessionId);
          return [{ id: "browser-e2e", generation: 1 }];
        },
        execute: async (input: { sessionId: string; command: unknown }) => {
          state.executeCalls.push({ sessionId: input.sessionId, command: input.command });
          const command = input.command as { method: string };
          if (command.method === "list") {
            return { ok: true, tabs: state.tabs, elapsedMs: 1 };
          }
          if (command.method === "screenshot") {
            // 无图负载时保持旧语义（面板集成用例按需注入 imageBase64）。
            return state.imageBase64
              ? { ok: true, image: { base64: state.imageBase64 }, elapsedMs: 1 }
              : { ok: true, elapsedMs: 1 };
          }
          return { ok: true, elapsedMs: 1 };
        },
        turnEnded: async (input: { sessionId: string; turnId?: string }) => {
          state.turnEndedCalls.push({ sessionId: input.sessionId, turnId: input.turnId });
        },
        closeSession: async (input: { sessionId: string }) => {
          state.closeSessionCalls.push(input.sessionId);
          if (state.closeSessionError) throw state.closeSessionError;
        },
      },
      close: async () => undefined,
    };
  };
  return { state, createRuntime };
});

vi.mock("@zcode/adapters/browser", () => ({
  createManagedCdpBrowserRuntime: vi.fn(
    () => fakeBrowser.createRuntime() as ManagedCdpBrowserRuntime,
  ),
}));

function resetFakeBrowser(): void {
  fakeBrowser.state.executeCalls.length = 0;
  fakeBrowser.state.listCalls.length = 0;
  fakeBrowser.state.tabs = [];
  fakeBrowser.state.imageBase64 = undefined;
  fakeBrowser.state.turnEndedCalls.length = 0;
  fakeBrowser.state.closeSessionCalls.length = 0;
  fakeBrowser.state.closeSessionError = undefined;
  fakeBrowser.state.runtimeCount = 0;
}

describe("serverBrowserControl agent lifecycle commands", () => {
  const target = {
    workspaceKey: "test-workspace",
    workspacePath: "/tmp/test-workspace",
    clientMode: "web-remote-replayable" as const,
    sessionContext: "live" as const,
  };

  beforeEach(() => {
    resetFakeBrowser();
  });

  it("routes turnEnded / closeSession to the port methods instead of the page-command path", async () => {
    // 修复回归（2026-11-23 第八轮）：CLI 的 browser-control-broker 在回合结束、会话关闭时经
    // interaction/browserExecute 下发这两条生命周期命令，并把 ok:false 当作
    // 「Browser lifecycle cleanup failed」。此前 executor 把它们当页面命令转给
    // ManagedCdp.execute（固定回 capability_unsupported）：每个浏览器回合结束都报
    // turn_cleanup.failed，会话闲置停用时资源释放失败。
    const control = createServerBrowserControl({ env: {} });
    await control.executor!.execute({
      requestId: "lifecycle-agent-nav",
      sessionId: "agent-session",
      ...target,
      command: { method: "getState", tabId: "tab-1" },
    });
    const driven = control.agentActivity();
    const pageCommandCount = fakeBrowser.state.executeCalls.length;

    const ended = await control.executor!.execute({
      requestId: "lifecycle-turn-end",
      sessionId: "agent-session",
      turnId: "turn-1",
      ...target,
      command: { method: "turnEnded", turnId: "turn-1" },
    });
    expect(ended.ok).toBe(true);
    expect(fakeBrowser.state.turnEndedCalls).toEqual([
      { sessionId: "agent-session", turnId: "turn-1" },
    ]);

    const closed = await control.executor!.execute({
      requestId: "lifecycle-session-close",
      sessionId: "agent-session",
      ...target,
      command: { method: "closeSession" },
    });
    expect(closed.ok).toBe(true);
    expect(fakeBrowser.state.closeSessionCalls).toEqual(["agent-session"]);

    // 生命周期命令不触达页面命令路径，也不是 agent 对浏览器的使用（活动时间戳与归属会话不变）。
    expect(fakeBrowser.state.executeCalls).toHaveLength(pageCommandCount);
    expect(control.agentActivity()).toEqual(driven);

    // closeSession 成功后会话离开观察白名单：面板不得再按它重建 context。
    const observe = await control.executeCommand({
      sessionId: "agent-session",
      command: { method: "getState", tabId: "tab-1" },
    });
    expect(observe.ok).toBe(false);
    if (!observe.ok) expect(observe.error?.message).toContain("has not been driven by the agent");
    expect((await control.status()).degradedReason).toContain(
      "No agent browser session has been observed yet",
    );
    await control.close();
  });

  it("confirms lifecycle commands without creating a runtime for sessions that never used the browser", async () => {
    const control = createServerBrowserControl({ env: {} });
    const ended = await control.executor!.execute({
      requestId: "lifecycle-chat-only-turn",
      sessionId: "chat-only",
      turnId: "turn-1",
      ...target,
      command: { method: "turnEnded", turnId: "turn-1" },
    });
    const closed = await control.executor!.execute({
      requestId: "lifecycle-chat-only-close",
      sessionId: "chat-only",
      ...target,
      command: { method: "closeSession" },
    });

    // 纯聊天会话的回合结束/停用不得为生命周期命令拉起 Chromium。
    expect(ended.ok).toBe(true);
    expect(closed.ok).toBe(true);
    expect(fakeBrowser.state.runtimeCount).toBe(0);
    expect(fakeBrowser.state.listCalls).toHaveLength(0);
    expect(fakeBrowser.state.executeCalls).toHaveLength(0);
    expect(fakeBrowser.state.turnEndedCalls).toHaveLength(0);
    expect(fakeBrowser.state.closeSessionCalls).toHaveLength(0);
    await control.close();
  });

  it("does not forward cancelRequest / openScope / releaseScope to the backend", async () => {
    // ManagedCdp 不支持控制域与按 CLI requestId 取消；原样转发会在返回同一个错误之前先为
    // （可能已关闭的）会话重建 BrowserContext。
    const control = createServerBrowserControl({ env: {} });
    for (const command of [
      { method: "cancelRequest" as const, requestId: "agent-request" },
      { method: "openScope" as const },
      { method: "releaseScope" as const, closeTabs: true },
    ]) {
      const result = await control.executor!.execute({
        requestId: "lifecycle-unsupported",
        sessionId: "chat-only",
        ...target,
        command,
      });
      expect(result).toMatchObject({ ok: false, error: { code: "capability_unsupported" } });
    }
    expect(fakeBrowser.state.runtimeCount).toBe(0);
    expect(fakeBrowser.state.executeCalls).toHaveLength(0);
    expect(fakeBrowser.state.listCalls).toHaveLength(0);
    await control.close();
  });

  it("reports a failed port close instead of faking success", async () => {
    const control = createServerBrowserControl({ env: {} });
    await control.executor!.list({
      requestId: "lifecycle-list",
      sessionId: "agent-session",
      ...target,
    });
    fakeBrowser.state.closeSessionError = new Error("context close exploded");
    const closed = await control.executor!.execute({
      requestId: "lifecycle-close-failed",
      sessionId: "agent-session",
      ...target,
      command: { method: "closeSession" },
    });
    // 如实失败：CLI 侧的会话释放随之失败并保留重试责任；会话仍留在白名单内供重试。
    expect(closed).toMatchObject({
      ok: false,
      error: { code: "execution_error", message: "context close exploded" },
    });
    expect((await control.status()).sessionId).toBe("agent-session");
    await control.close();
  });
});

describe("serverBrowserControl.executeCommand panel gates", () => {
  beforeEach(() => {
    resetFakeBrowser();
  });

  it("rejects high-risk methods (evaluate/playwright/snapshot) and viewport mutation", async () => {
    const control = createServerBrowserControl({ env: {} });
    const commands: BrowserCommand[] = [
      { method: "evaluate", expression: "1+1" },
      { method: "playwright", action: { name: "locator", selector: "div", operation: "click" } },
      { method: "snapshot" },
      { method: "browserViewportSet", width: 1280, height: 720 },
      { method: "browserViewportReset" },
    ];
    for (const command of commands) {
      const result = await control.executeCommand({ sessionId: "session-driven", command });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error?.code).toBe("capability_unsupported");
    }
    // 白名单外方法不得触达后端 execute。
    expect(fakeBrowser.state.executeCalls).toHaveLength(0);
    await control.close();
  });

  it("requires an explicit tabId for page commands; navigate may omit it", async () => {
    const control = createServerBrowserControl({ env: {} });
    const noTab = await control.executeCommand({
      sessionId: "session-driven",
      command: { method: "click", x: 1, y: 2 },
    });
    expect(noTab.ok).toBe(false);
    if (!noTab.ok) expect(noTab.error?.message).toContain("tabId");

    // 先经 executor 驱动登记会话，navigate（隐式 tab 允许）应到达后端。
    await control.executor!.execute({
      requestId: "panel-test-tab",
      sessionId: "session-driven",
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable",
      sessionContext: "live",
      command: { method: "getState", tabId: "tab-1" },
    });
    const navigate = await control.executeCommand({
      sessionId: "session-driven",
      command: { method: "navigate", url: "https://example.com/" },
    });
    expect(navigate.ok).toBe(true);
    expect(fakeBrowser.state.executeCalls.at(-1)?.command).toEqual({
      method: "navigate",
      url: "https://example.com/",
    });
    await control.close();
  });

  it("rejects sessions that the agent has not driven; default session follows the last agent session", async () => {
    const control = createServerBrowserControl({ env: {} });
    const unobserved = await control.executeCommand({
      sessionId: "never-driven",
      command: { method: "getState", tabId: "tab-1" },
    });
    expect(unobserved.ok).toBe(false);
    if (!unobserved.ok)
      expect(unobserved.error?.message).toContain("has not been driven by the agent");

    // 无任何已观察会话时缺省 sessionId 也拒绝，面板不得凭空制造会话。
    const noSession = await control.executeCommand({
      command: { method: "getState", tabId: "tab-1" },
    });
    expect(noSession.ok).toBe(false);

    // agent 驱动过（executor.list 登记）后，缺省 sessionId 沿用最近会话。
    await control.executor!.list({
      requestId: "panel-test-list",
      sessionId: "agent-session",
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable",
      sessionContext: "live",
    });
    const routed = await control.executeCommand({
      command: { method: "getState", tabId: "tab-1" },
    });
    expect(routed.ok).toBe(true);
    expect(fakeBrowser.state.executeCalls.at(-1)?.sessionId).toBe("agent-session");
    await control.close();
  });

  it("returns disabled semantics when browser control is disabled by env", async () => {
    const control = createServerBrowserControl({
      env: { ZCODE_SERVER_BROWSER_CONTROL: "off" },
    });
    const result = await control.executeCommand({
      command: { method: "getState", tabId: "tab-1" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error?.message).toContain(
        "ZCODE_SERVER_BROWSER_CONTROL disabled browser control",
      );
  });

  it("parses the commands opt-in env flag", () => {
    expect(isBrowserControlCommandsOptIn({})).toBe(false);
    expect(isBrowserControlCommandsOptIn({ ZCODE_SERVER_BROWSER_CONTROL_COMMANDS: "0" })).toBe(
      false,
    );
    expect(isBrowserControlCommandsOptIn({ ZCODE_SERVER_BROWSER_CONTROL_COMMANDS: "1" })).toBe(
      true,
    );
    expect(isBrowserControlCommandsOptIn({ ZCODE_SERVER_BROWSER_CONTROL_COMMANDS: "true" })).toBe(
      true,
    );
  });

  it("parses the manual session opt-in env flag", () => {
    expect(isBrowserControlManualSessionOptIn({})).toBe(false);
    expect(
      isBrowserControlManualSessionOptIn({ ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION: "off" }),
    ).toBe(false);
    expect(
      isBrowserControlManualSessionOptIn({ ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION: "1" }),
    ).toBe(true);
    expect(
      isBrowserControlManualSessionOptIn({ ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION: "yes" }),
    ).toBe(true);
  });
});

describe("serverBrowserControl manual session fallback", () => {
  beforeEach(() => {
    resetFakeBrowser();
  });

  it("falls back to the manual session when enabled and no agent session exists", async () => {
    // 修复回归：无 agent runtime 的 standalone 部署（无模型/无会话）此前无法观察或
    // 操控任何会话，「截图流更新/点击输入转发」验收场景不可达。
    const control = createServerBrowserControl({
      env: { ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION: "1" },
    });
    const status = await control.status();
    expect(status.available).toBe(true);
    expect(status.sessionId).toBe("manual-panel");

    const screenshot = await control.screenshot();
    // fake runtime 的 execute 返回无 image payload：走 screenshot 命令失败分支即可，
    // 关键断言是请求已路由到手动会话（不因无会话被拒绝）。
    expect(screenshot.ok).toBe(false);

    const navigate = await control.executeCommand({
      command: { method: "navigate", url: "https://example.com/" },
    });
    expect(navigate.ok).toBe(true);
    expect(fakeBrowser.state.executeCalls.at(-1)?.sessionId).toBe("manual-panel");
    await control.close();
  });

  it("keeps agent sessions prioritized over the manual fallback", async () => {
    const control = createServerBrowserControl({
      env: { ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION: "1" },
    });
    await control.executor!.list({
      requestId: "panel-test-manual-agent-first",
      sessionId: "agent-session",
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable",
      sessionContext: "live",
    });
    const status = await control.status();
    expect(status.sessionId).toBe("agent-session");
    const routed = await control.executeCommand({
      command: { method: "getState", tabId: "tab-1" },
    });
    expect(routed.ok).toBe(true);
    expect(fakeBrowser.state.executeCalls.at(-1)?.sessionId).toBe("agent-session");
    await control.close();
  });

  it("still rejects unobserved sessions and stays sessionless when the flag is off", async () => {
    const control = createServerBrowserControl({ env: {} });
    const status = await control.status();
    expect(status.available).toBe(false);
    expect(status.degradedReason).toContain("No agent browser session");
    const explicit = await control.status({ sessionId: "manual-panel" });
    expect(explicit.available).toBe(false);
    expect(explicit.degradedReason).toContain("has not been driven by the agent");
    const command = await control.executeCommand({
      command: { method: "navigate", url: "https://example.com/" },
    });
    expect(command.ok).toBe(false);
    if (!command.ok) expect(command.error?.message).toContain("No agent browser session");
    await control.close();
  });
});

describe("POST /api/browser-control/command http gates", () => {
  let control: ReturnType<typeof createServerBrowserControl>;
  let server: ReturnType<typeof createHttpServer>;
  let baseUrl: string;
  let baselineExecuteCalls: number;

  beforeEach(async () => {
    resetFakeBrowser();
    control = createServerBrowserControl({ env: {} });
    // 先经 agent executor 驱动登记会话，供后续命令使用。
    await control.executor!.execute({
      requestId: "panel-test-setup",
      sessionId: "session-driven",
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable",
      sessionContext: "live",
      command: { method: "getState", tabId: "tab-1" },
    });
    server = createHttpServer(new ServiceCollection(), 0, {
      host: "127.0.0.1",
      browserControl: control,
      browserControlCommandsEnabled: true,
    });
    // Node listen 是异步绑定：address() 在 listening 前返回 null，必须先等事件。
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
    // beforeEach 的 setup execute 会登记 1 次调用；门禁断言以此为基线比较增量。
    baselineExecuteCalls = fakeBrowser.state.executeCalls.length;
  });

  afterEach(async () => {
    server.close();
    await control.close();
  });

  it("rejects cross-site origin, cross-site fetch metadata and non-JSON content types", async () => {
    const crossOrigin = await fetch(`${baseUrl}/api/browser-control/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example.com" },
      body: JSON.stringify({ command: { method: "navigate", url: "https://example.com/" } }),
    });
    expect(crossOrigin.status).toBe(403);

    const crossSite = await fetch(`${baseUrl}/api/browser-control/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ command: { method: "navigate", url: "https://example.com/" } }),
    });
    expect(crossSite.status).toBe(403);

    const textPlain = await fetch(`${baseUrl}/api/browser-control/command`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ command: { method: "navigate", url: "https://example.com/" } }),
    });
    expect(textPlain.status).toBe(415);
    // 三次门禁拒绝都不应触达后端 execute。
    expect(fakeBrowser.state.executeCalls.length).toBe(baselineExecuteCalls);
  });

  it("schema-validates the command payload with 400", async () => {
    const malformed = await fetch(`${baseUrl}/api/browser-control/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: { method: "no-such-method" } }),
    });
    expect(malformed.status).toBe(400);
    expect(fakeBrowser.state.executeCalls.length).toBe(baselineExecuteCalls);
  });

  it("delivers an allowed command to the backend executor", async () => {
    const response = await fetch(`${baseUrl}/api/browser-control/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "session-driven",
        command: { method: "click", x: 10, y: 20, tabId: "tab-1" },
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as BrowserCommandResult;
    expect(body.ok).toBe(true);
    expect(fakeBrowser.state.executeCalls.at(-1)).toEqual({
      sessionId: "session-driven",
      command: { method: "click", x: 10, y: 20, tabId: "tab-1" },
    });
  });

  it("returns 403 disabled semantics when the commands flag is off", async () => {
    const disabledControl = createServerBrowserControl({ env: {} });
    const disabledServer = createHttpServer(new ServiceCollection(), 0, {
      host: "127.0.0.1",
      browserControl: disabledControl,
    });
    await once(disabledServer, "listening");
    const address = disabledServer.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/browser-control/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: { method: "navigate", url: "https://example.com/" } }),
      });
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain("disabled");
    } finally {
      disabledServer.close();
      await disabledControl.close();
    }
  });
});

/**
 * 面板视角的交互链路集成（验收「IAB 可交互」的可重复回归）：
 * 手动会话 opt-in 部署下，面板轮询/命令的三端点串起来——
 * status 观察到会话与 tab → 地址栏 navigate（无 tabId 隐式建页）→ 命令触达手动会话 →
 * 截图端点按 tab 返回图。真实 UI 的 img 渲染由 object-contain data URL 完成（web 包），
 * 这里锁定 server 侧给面板的完整数据契约。
 */
describe("panel interaction loop on the manual session (HTTP)", () => {
  let control: ReturnType<typeof createServerBrowserControl>;
  let server: ReturnType<typeof createHttpServer>;
  let baseUrl: string;

  beforeEach(async () => {
    resetFakeBrowser();
    control = createServerBrowserControl({
      env: { ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION: "1" },
    });
    server = createHttpServer(new ServiceCollection(), 0, {
      host: "127.0.0.1",
      browserControl: control,
      browserControlCommandsEnabled: true,
    });
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    server.close();
    await control.close();
  });

  it("serves status → navigate → screenshot for the panel without an agent session", async () => {
    // 1) status：回退手动会话，可用、tabs 空（面板显示空态）。
    const statusBefore = (await (await fetch(`${baseUrl}/api/browser-control/status`)).json()) as {
      available: boolean;
      sessionId?: string;
      tabs: unknown[];
    };
    expect(statusBefore.available).toBe(true);
    expect(statusBefore.sessionId).toBe("manual-panel");
    expect(statusBefore.tabs).toHaveLength(0);

    // 2) 地址栏 navigate：不带 tabId（隐式建页），触达手动会话。
    const navigateResponse = await fetch(`${baseUrl}/api/browser-control/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: { method: "navigate", url: "https://example.com/" } }),
    });
    expect(navigateResponse.status).toBe(200);
    expect(fakeBrowser.state.executeCalls.at(-1)).toEqual({
      sessionId: "manual-panel",
      command: { method: "navigate", url: "https://example.com/" },
    });

    // 3) 页面打开后 list 出 tab，status 面板视图可见 URL。
    fakeBrowser.state.tabs = [
      { tabId: "tab-1", url: "https://example.com/", title: "Example Domain", active: true },
    ];
    const statusAfter = (await (await fetch(`${baseUrl}/api/browser-control/status`)).json()) as {
      available: boolean;
      sessionId?: string;
      tabs: { url: string }[];
      currentUrl?: string;
    };
    expect(statusAfter.available).toBe(true);
    expect(statusAfter.tabs).toHaveLength(1);
    expect(statusAfter.currentUrl).toBe("https://example.com/");

    // 4) 截图端点按 tab 返回 PNG 负载（面板以 data URL 渲染截图流）。
    fakeBrowser.state.imageBase64 = "aWFiLXNjcmVlbnNob3Q=";
    const shot = (await (await fetch(`${baseUrl}/api/browser-control/screenshot`)).json()) as {
      ok: boolean;
      mimeType?: string;
      base64?: string;
      tabId?: string;
    };
    expect(shot.ok).toBe(true);
    expect(shot.mimeType).toBe("image/png");
    expect(shot.base64).toBe("aWFiLXNjcmVlbnNob3Q=");
    expect(shot.tabId).toBe("tab-1");

    // 5) 点击转发：page 命令显式 tabId，坐标触达同一手动会话。
    const click = await fetch(`${baseUrl}/api/browser-control/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        command: { method: "click", x: 320, y: 240, tabId: "tab-1" },
      }),
    });
    expect(click.status).toBe(200);
    expect(fakeBrowser.state.executeCalls.at(-1)).toEqual({
      sessionId: "manual-panel",
      command: { method: "click", x: 320, y: 240, tabId: "tab-1" },
    });
  });
});

/**
 * agent-activity 探测（docs spec 第六轮修复 B2）：面板未打开时前端低频轮询该端点，
 * 活动时间戳的新边沿触发自动 reveal。关键不变量：
 * - 只有 agent 真实驱动（executor.list/execute，不带 source）点亮活动；面板交互命令
 *   （executeCommand，含手动会话）与 ambient-context 来源（每条消息前的只读 ambient
 *   收集）都不是 agent 活动；
 * - sessionId 与 lastActivityAt 成对写入：前端只对当前会话的活动自动展开；
 * - 零副作用：探测不触达后端 list/execute（不会为探测拉起 Chromium）。
 */
describe("serverBrowserControl.agentActivity", () => {
  beforeEach(() => {
    resetFakeBrowser();
  });

  it("stays inactive until the agent drives the executor", async () => {
    const control = createServerBrowserControl({ env: {} });
    expect(control.agentActivity()).toEqual({
      enabled: true,
      active: false,
      lastActivityAt: null,
      sessionId: null,
    });

    await control.executor!.list({
      requestId: "agent-activity-list",
      sessionId: "agent-session",
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable",
      sessionContext: "live",
    });
    const after = control.agentActivity();
    expect(after.active).toBe(true);
    expect(after.lastActivityAt).not.toBeNull();
    // 面板常开修复：活动会话随活动一起回报，前端据此只对当前会话自动展开。
    expect(after.sessionId).toBe("agent-session");
    await control.close();
  });

  it("falls back to inactive after the 5-minute window elapses", async () => {
    const control = createServerBrowserControl({ env: {} });
    await control.executor!.execute({
      requestId: "agent-activity-execute",
      sessionId: "agent-session",
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable",
      sessionContext: "live",
      command: { method: "getState", tabId: "tab-1" },
    });
    const drivenAt = control.agentActivity().lastActivityAt;
    expect(drivenAt).not.toBeNull();

    // 5 分钟窗口由 agentActivity 内的 Date.now 差值判定；spy 推进时钟验证回落。
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue((drivenAt as number) + 6 * 60 * 1000);
    try {
      const later = control.agentActivity();
      expect(later.active).toBe(false);
      expect(later.lastActivityAt).toBe(drivenAt);
    } finally {
      nowSpy.mockRestore();
    }
    await control.close();
  });

  it("does not treat panel commands (manual session) as agent activity", async () => {
    const control = createServerBrowserControl({
      env: { ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION: "1" },
    });
    // 面板地址栏 navigate 走 executeCommand → 手动会话；agent 活动必须保持沉默。
    const navigate = await control.executeCommand({
      command: { method: "navigate", url: "https://example.com/" },
    });
    expect(navigate.ok).toBe(true);
    expect(control.agentActivity()).toEqual({
      enabled: true,
      active: false,
      lastActivityAt: null,
      sessionId: null,
    });
    await control.close();
  });

  it("does not light up for ambient-context collection (pre-message browser probing)", async () => {
    // 面板常开修复（2026-11-23）：每条消息发送前的只读 ambient 收集同样经过
    // executor.list/execute（collectBrowserAmbientContext 带 source="ambient-context"）。
    // 它不是 agent 对浏览器的真实使用，不得点亮 agent 活动——否则纯聊天也会触发面板
    // 自动展开。
    const control = createServerBrowserControl({ env: {} });
    const target = {
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable" as const,
      sessionContext: "live" as const,
    };
    await control.executor!.list({
      requestId: "ambient-list",
      sessionId: "chat-session",
      ...target,
      source: "ambient-context",
    });
    await control.executor!.execute({
      requestId: "ambient-execute",
      sessionId: "chat-session",
      ...target,
      source: "ambient-context",
      command: { method: "list" },
    });
    expect(control.agentActivity()).toEqual({
      enabled: true,
      active: false,
      lastActivityAt: null,
      sessionId: null,
    });
    await control.close();
  });

  it("reports the session paired with the latest agent-driven activity", async () => {
    const control = createServerBrowserControl({ env: {} });
    const target = {
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable" as const,
      sessionContext: "live" as const,
    };
    // CLI 的 interaction/browserExecute 路径不带 source：真实使用照常点亮，并回报会话。
    await control.executor!.execute({
      requestId: "agent-execute-a",
      sessionId: "session-a",
      ...target,
      command: { method: "getState", tabId: "tab-1" },
    });
    const driven = control.agentActivity();
    expect(driven.active).toBe(true);
    expect(driven.sessionId).toBe("session-a");

    // 随后另一会话的 ambient 收集走同一 executor：既不点亮，也不得把已点亮活动的会话
    // 改写成它（sessionId 必须与 lastActivityAt 成对，前端按会话过滤自动展开）。
    await control.executor!.list({
      requestId: "ambient-list-b",
      sessionId: "session-b",
      ...target,
      source: "ambient-context",
    });
    expect(control.agentActivity()).toEqual({
      enabled: true,
      active: true,
      lastActivityAt: driven.lastActivityAt,
      sessionId: "session-a",
    });

    // 另一会话真实使用浏览器：活动与 sessionId 一起切到它。
    await control.executor!.list({ requestId: "agent-list-b", sessionId: "session-b", ...target });
    expect(control.agentActivity()).toMatchObject({ active: true, sessionId: "session-b" });
    await control.close();
  });

  it("serves the probe over HTTP without touching the backend executor", async () => {
    const control = createServerBrowserControl({ env: {} });
    const server = createHttpServer(new ServiceCollection(), 0, {
      host: "127.0.0.1",
      browserControl: control,
    });
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/browser-control/agent-activity`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        enabled: true,
        active: false,
        lastActivityAt: null,
        sessionId: null,
      });
      // 零副作用：探测不得触达后端（不拉起浏览器）。
      expect(fakeBrowser.state.executeCalls).toHaveLength(0);
      expect(fakeBrowser.state.listCalls).toHaveLength(0);
    } finally {
      server.close();
      await control.close();
    }
  });

  it("serves the driving session over HTTP once the agent used the browser", async () => {
    const control = createServerBrowserControl({ env: {} });
    await control.executor!.execute({
      requestId: "agent-activity-http",
      sessionId: "agent-session",
      workspaceKey: "test-workspace",
      workspacePath: "/tmp/test-workspace",
      clientMode: "web-remote-replayable",
      sessionContext: "live",
      command: { method: "getState", tabId: "tab-1" },
    });
    const server = createHttpServer(new ServiceCollection(), 0, {
      host: "127.0.0.1",
      browserControl: control,
    });
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/browser-control/agent-activity`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        enabled: true,
        active: true,
        sessionId: "agent-session",
      });
    } finally {
      server.close();
      await control.close();
    }
  });

  it("reports disabled semantics when browser control is off", () => {
    const control = createServerBrowserControl({
      env: { ZCODE_SERVER_BROWSER_CONTROL: "off" },
    });
    expect(control.agentActivity()).toEqual({
      enabled: false,
      active: false,
      lastActivityAt: null,
      sessionId: null,
    });
  });

  it("serves the same disabled payload over HTTP when browser control is not wired", async () => {
    // 面板常开修复：未注入 browserControl 时路由直接回 disabled 契约，字段形状必须与
    // agentActivity() 一致（含 sessionId），前端按同一份契约解析。
    const server = createHttpServer(new ServiceCollection(), 0, { host: "127.0.0.1" });
    await once(server, "listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/browser-control/agent-activity`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        enabled: false,
        active: false,
        lastActivityAt: null,
        sessionId: null,
      });
    } finally {
      server.close();
    }
  });
});
