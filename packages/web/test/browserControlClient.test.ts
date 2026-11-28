import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchBrowserControlAgentActivity,
  resolveBrowserControlHttpErrorMessage,
} from "@web/browser-control/client.js";

/**
 * 命令端点 4xx 错误体的可展示文案解析回归：
 * 修复前 {error:{code,message}}（命令端点 403 disabled 的 BrowserCommandResult 形状）
 * 被原样塞进 Error message，面板渲染成「命令被拒绝: [object Object]」，操作者无法
 * 分辨能力门禁关闭与会话缺失。
 */
describe("resolveBrowserControlHttpErrorMessage", () => {
  it("extracts the string error field", () => {
    expect(resolveBrowserControlHttpErrorMessage({ error: "Content-Type must be JSON" }, 415)).toBe(
      "Content-Type must be JSON",
    );
  });

  it("extracts message from the BrowserCommandResult-shaped error object", () => {
    expect(
      resolveBrowserControlHttpErrorMessage(
        {
          ok: false,
          error: {
            code: "capability_unsupported",
            message: "browser control commands are disabled",
          },
          elapsedMs: 0,
        },
        403,
      ),
    ).toBe("browser control commands are disabled");
  });

  it("falls back to the HTTP status for unknown payload shapes", () => {
    expect(resolveBrowserControlHttpErrorMessage(undefined, 400)).toBe("HTTP 400");
    expect(resolveBrowserControlHttpErrorMessage({}, 500)).toBe("HTTP 500");
    expect(
      resolveBrowserControlHttpErrorMessage({ error: { code: "backend_unavailable" } }, 403),
    ).toBe("HTTP 403");
  });
});

/**
 * agent-activity 探测客户端（docs spec 第六轮修复 B2）：自动 reveal 的数据源。
 * 只锁定同源请求形状与 JSON 解析；边沿触发的 reveal 判定是纯函数
 * （webBrowserControlAutoRevealDecision），其 effect 宿主（WebBrowserControlAutoReveal）
 * 由手动验收覆盖。
 */
describe("fetchBrowserControlAgentActivity", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requests the same-origin probe endpoint and parses the payload", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL) =>
        new Response(
          JSON.stringify({
            enabled: true,
            active: true,
            lastActivityAt: 1234,
            sessionId: "task-1",
          }),
          {
            status: 200,
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const activity = await fetchBrowserControlAgentActivity();
    expect(activity).toEqual({
      enabled: true,
      active: true,
      lastActivityAt: 1234,
      sessionId: "task-1",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0] as [RequestInfo | URL, RequestInit | undefined];
    expect(String(input)).toBe("/api/browser-control/agent-activity");
    expect(init?.credentials).toBe("same-origin");
  });

  it("normalizes a payload without a session (older server) to sessionId null", async () => {
    // 面板常开修复（2026-11-23）：旧 server 不下发 sessionId；缺失按 null 处理，
    // 判定层 fail-closed（不自动展开），不能退化成任意会话的活动都弹开当前面板。
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ enabled: true, active: true, lastActivityAt: 1234 }), {
            status: 200,
          }),
      ),
    );
    expect(await fetchBrowserControlAgentActivity()).toEqual({
      enabled: true,
      active: true,
      lastActivityAt: 1234,
      sessionId: null,
    });
  });

  it("throws on non-2xx responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 502 })),
    );
    await expect(fetchBrowserControlAgentActivity()).rejects.toThrow("HTTP 502");
  });
});
