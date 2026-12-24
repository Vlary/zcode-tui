import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// P5：取消早于回合启动到达。
//
// app-server 的 session/stop 只 abort 当前回合的 abort controller（bootstrap
// server-operations.ts stopSession）：回合还没启动时它是空操作，也不记住这次停止。
// 客户端在 prompt 刚发出、turn.started 还没到时取消，桥立刻发出的 stop 落空，回合
// 随后照常启动——桥必须在本回合的 turn.started 认领在途占位时补发一次 stop，否则
// 只能等 10s 取消兜底，期间回合一直在跑。
//
// 取消兜底经 vi.mock 缩短（生产默认 10s 不适合测试；不引入测试专用的依赖注入
// 字段）：2000ms。夹具 delayed-turn-start 的回合延迟 800ms 启动，补发后 prompt 应在
// 1s 内结算——远小于兜底。
const { CANCEL_TIMEOUT_MS } = vi.hoisted(() => ({ CANCEL_TIMEOUT_MS: 2000 }));

vi.mock("../src/acp/app-server-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/acp/app-server-client.js")>();
  return {
    ...actual,
    ACP_CANCEL_FALLBACK_TIMEOUT_MS: CANCEL_TIMEOUT_MS,
  };
});

const { ALL_SCENARIOS_CAPABILITIES, connectBridge } =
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

/** 夹具 delayed-turn-start 场景下带 id 的 session/stop 记录（按到达顺序，去重）。 */
function echoedStopRecords(harness: Harness): Array<{ turnRunning?: boolean }> {
  // echo 是夹具 receivedRequests 的全量快照，取最后一份即可（同一请求不重复）。
  let latest: Array<{ id?: unknown; method?: string; turnRunning?: boolean }> = [];
  for (const update of harness.updates) {
    const inner = update.update as { sessionUpdate?: string; content?: { text?: string } };
    if (inner.sessionUpdate !== "agent_message_chunk") continue;
    let parsed: { tag?: string; requests?: typeof latest } | undefined;
    try {
      parsed = JSON.parse(inner.content?.text ?? "") as typeof parsed;
    } catch {
      continue;
    }
    if (parsed?.tag === "requests") latest = parsed.requests ?? [];
  }
  return latest.filter((record) => record.method === "session/stop");
}

describe("acp bridge: 取消早于回合启动（P5）", () => {
  let harness: Harness | undefined;

  beforeEach(() => {
    harness = undefined;
  });

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("回合启动晚于取消：turn.started 时补发 session/stop，prompt 不等兜底即以 cancelled 结算", async () => {
    harness = connectBridge({
      scenario: "delayed-turn-start",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const startedAt = Date.now();
    const running = harness.prompt(sessionId, "cancel me before the turn starts");
    // prompt 刚发出就取消（间隔是一次通知的写出，远小于夹具 800ms 的启动延迟）。
    await harness.cancel(sessionId);
    const result = await running;
    const elapsed = Date.now() - startedAt;

    // 靠补发的 stop 结算，而不是靠取消兜底：兜底 2000ms，这里必须远小于它。
    expect(result).toEqual({ stopReason: "cancelled" });
    expect(elapsed).toBeLessThan(CANCEL_TIMEOUT_MS - 500);

    // 夹具只收到过两次 stop：第一次到达时回合还没启动（空操作），第二次在
    // turn.started 之后——cancelled 终态只可能由它触发。
    await waitFor(() => echoedStopRecords(harness!).length >= 2);
    const stops = echoedStopRecords(harness!);
    expect(stops.length).toBe(2);
    expect(stops[0]?.turnRunning).toBe(false);
    expect(stops[1]?.turnRunning).toBe(true);
  });

  it("回合已启动后才取消：仍只发一次 stop（既有行为不变）", async () => {
    harness = connectBridge({
      scenario: "cancel-on-stop",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const running = harness.prompt(sessionId, "stop me");
    // 夹具 cancel-on-stop 的回合同步启动，等它跑起来再取消。
    await new Promise((resolve) => setTimeout(resolve, 120));
    await harness.cancel(sessionId);
    expect(await running).toEqual({ stopReason: "cancelled" });
    const stops = echoedStopRecords(harness);
    expect(stops.length).toBe(1);
  });

  it("send 被拒后重试：残留的取消标记不停掉新回合", async () => {
    harness = connectBridge({
      scenario: "send-rejected",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const rejected = harness.prompt(sessionId, "first").catch((caught: unknown) => caught);
    await harness.cancel(sessionId);
    // 第一次 send 被 app-server 拒绝：桥撤掉占位（abortPromptPlaceholder 清占位与
    // 取消计时器，但 cancelRequested 复位只发生在 settleTurn / 兜底超时里）。
    expect(((await rejected) as { message?: string }).message).toContain("already running");
    expect(await harness.prompt(sessionId, "retry")).toEqual({ stopReason: "end_turn" });
    // 取消标记此时仍残留为 true，而重试回合的 turn.started 同样会认领新占位——
    // 补发判据必须靠「取消计时器已不在」识破它。夹具在该场景对 stop 只回 {}，
    // 误发的 stop 不改变 stopReason，所以从夹具的请求记录观察：全程只有取消时那一次。
    const stops = echoedStopRecords(harness);
    expect(stops.length).toBe(1);
  });
});
