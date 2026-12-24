import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// F3：prompt 兜底超时回调必须走统一收尾（clearSessionTimers + 复位 cancelRequested
// + 清占位）并向 app-server 转发 session/stop。旧回调只清 promptTimeout 与占位：
// 残留的取消计时器会把客户端重试的**新** prompt 结算成 cancelled，app-server 上的
// 回合也继续跑（客户端已被告知失败）。
//
// 超时值经 vi.mock 缩短（生产默认 10min / 10s 不适合测试；不引入测试专用的依赖
// 注入字段）：prompt 兜底 300ms、cancel 兜底 400ms。
const { PROMPT_TIMEOUT_MS, CANCEL_TIMEOUT_MS } = vi.hoisted(() => ({
  PROMPT_TIMEOUT_MS: 300,
  CANCEL_TIMEOUT_MS: 400,
}));

vi.mock("../src/acp/app-server-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/acp/app-server-client.js")>();
  return {
    ...actual,
    promptFallbackTimeoutMs: () => PROMPT_TIMEOUT_MS,
    ACP_CANCEL_FALLBACK_TIMEOUT_MS: CANCEL_TIMEOUT_MS,
  };
});

const { ALL_SCENARIOS_CAPABILITIES, connectBridge, echoedRequests } =
  await import("./helpers/acp-bridge-harness.js");
type Harness = import("./helpers/acp-bridge-harness.js").Harness;

vi.setConfig({ testTimeout: 20_000, retry: 2 });

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("acp bridge: prompt 兜底超时（F3）", () => {
  let harness: Harness | undefined;

  beforeEach(() => {
    harness = undefined;
  });

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("回合挂起：兜底超时以既有文案 reject，且 app-server 收到带 id 的 session/stop 请求", async () => {
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      // 回合挂到 400ms；兜底 300ms 先触发。
      extraArgs: ["--pending-turn"],
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness.prompt(sessionId, "hang").catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    expect((error as { message?: string }).message).toContain(
      "turn did not complete before the fallback timeout",
    );
    // 修复前回调不通知 app-server：修复后夹具经 echo 证明收到了 session/stop。
    await waitFor(() =>
      echoedRequests(harness!).some((record) => record.method === "session/stop"),
    );
    // 且必须是**带 id 的请求**：app-server 对「有 method 无 id」的帧一律忽略（bootstrap
    // zcode-protocol/server.ts handleMessage），通知形式的 stop 停不掉回合。
    const stops = echoedRequests(harness!).filter((record) => record.method === "session/stop");
    expect(stops.length).toBeGreaterThan(0);
    expect(stops.every((record) => typeof record.id === "number")).toBe(true);
  });

  it("取消兜底之后重试的新 prompt 不被残留的取消计时器结算成 cancelled", async () => {
    harness = connectBridge({
      scenario: "hang-then-retry",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    // 第一次 prompt 永不结算。
    const hanging = harness.prompt(sessionId, "hang").catch((caught: unknown) => caught);
    await harness.cancel(sessionId);
    // 兜底 300ms 先于夹具的任何终态触发。
    const timeoutError = await hanging;
    expect((timeoutError as { message?: string }).message).toContain(
      "turn did not complete before the fallback timeout",
    );
    // 立刻重试：第二次 send 600ms 后正常完成——晚于取消兜底 400ms。修复前残留的
    // cancelTimeout（以及未复位的 cancelRequested）会把这一轮结算成 cancelled。
    const retried = await harness.prompt(sessionId, "retry");
    expect(retried).toEqual({ stopReason: "end_turn" });
    // 再等超过取消兜底时长：结算已发生，不会再有二次结算/串扰。
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(retried.stopReason).not.toBe("cancelled");
  });
});
