import { afterEach, describe, expect, it, vi } from "vitest";

// N1：turn 终态收尾（finalizeTurn）与「操作当前会话条目」的约束。
// 终态到达时若 planSync 还有挂起工作，finalizeTurn 要等 flush 之后才执行；等待期间
// load 回退可能把会话表里的条目换成继承后的新对象，而 finalizeTurn 闭包捕获的是旧
// 对象。旧实现按对象身份复核并直接 return，prompt 只能干等兜底超时——本用例覆盖
// 这条时序。
//
// 超时值经 vi.mock 缩短（生产 10min）：prompt 兜底 4s，远长于 plan 读取的 250–400ms
// 延迟，因此修复后的结算窗口（flush 完成即结算）不被兜底计时器干扰；修复前则一定
// 落到兜底 reject。取 4s 而不是更短：close → 冷 load 的用例要等过 flush 上限
//（PLAN_SYNC_FLUSH_TIMEOUT_MS = 2s）之后仍能观察新 prompt 的占位。
const { PROMPT_TIMEOUT_MS } = vi.hoisted(() => ({ PROMPT_TIMEOUT_MS: 4_000 }));

vi.mock("../src/acp/app-server-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/acp/app-server-client.js")>();
  return { ...actual, promptFallbackTimeoutMs: () => PROMPT_TIMEOUT_MS };
});

const { ALL_SCENARIOS_CAPABILITIES, connectBridge } =
  await import("./helpers/acp-bridge-harness.js");
type Harness = import("./helpers/acp-bridge-harness.js").Harness;

vi.setConfig({ testTimeout: 20_000, retry: 2 });

function updatesOfKind(harness: Harness, kind: string): Array<Record<string, unknown>> {
  return harness.updates
    .filter((update) => (update.update as { sessionUpdate?: string })?.sessionUpdate === kind)
    .map((update) => update.update as Record<string, unknown>);
}

describe("N1：plan 同步 flush 等待期间 load 回退换代，终态仍结算 prompt", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("flush 在途读取 + load 回退重新激活：prompt 以 end_turn 结算而不是等兜底超时", async () => {
    // usage_update 需要窗口大小来源：必须在 connectBridge 之前设置（桥实例创建时
    // 读一次 env），也是「终态真的走到了 finalizeTurn」的观察口。
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    harness = connectBridge({
      scenario: "plan-reload-race",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    // 回合：turn.started → TodoWrite result → turn.completed。终态让 bridge 先
    // await planSync.flush（fixture 的首次 session/read 延迟 250ms）。
    const promptPromise = harness.prompt(sessionId, "plan");
    // 落在 flush 的等待窗口内：load 的 read 报错 → 回退冷路径重新激活同一会话，
    // 会话表条目在 finalizeTurn 之前换代。
    await new Promise((resolve) => setTimeout(resolve, 100));
    const loaded = (await harness.request("session/load", {
      sessionId,
      cwd: process.cwd(),
      mcpServers: [],
    })) as { modes?: { currentModeId?: string } };
    expect(loaded.modes?.currentModeId).toBe("build");
    // 修复前：身份复核失败直接 return，prompt 等到 2s 兜底 → reject。
    expect(await promptPromise).toEqual({ stopReason: "end_turn" });
    // 终态确实走完了 finalizeTurn（usage_update 取 env 的窗口大小）。
    expect(updatesOfKind(harness, "usage_update")).toHaveLength(1);
  });

  it("flush 等待期间 close → 冷 load → 新 prompt：旧终态不得结算新回合的占位", async () => {
    // 窗口大小是观察口：旧终态若结算了新条目，会先补一条 usage_update。
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    harness = connectBridge({
      scenario: "plan-close-reopen",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    // 首个回合的终态到达时 plan 同步挂着（夹具的 session/read 延迟 400ms 应答），
    // finalizeTurn 被推到 flush 之后。
    const firstPromise = harness.prompt(sessionId, "first");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await harness.request("session/close", { sessionId });
    expect(await firstPromise).toEqual({ stopReason: "cancelled" });
    // 同一 sessionId 冷 load：会话表里换成一个全新的条目（与旧条目不共享占位）。
    await harness.request("session/load", {
      sessionId,
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 新 prompt：夹具让这个回合挂住不结算（app-server 上的回合仍在跑）。
    const PENDING = Symbol("pending");
    let settled: unknown = PENDING;
    const secondPromise = harness.prompt(sessionId, "after reopen");
    void secondPromise.then(
      (result) => {
        settled = result;
      },
      (error: unknown) => {
        settled = error;
      },
    );
    // 等过 flush 上限（PLAN_SYNC_FLUSH_TIMEOUT_MS = 2s）：plan 读取 400ms 就应答，
    // 迟到的 finalizeTurn 早已执行。修复前它拿旧回合的终态把新占位结算成 end_turn
    // （客户端以为回合结束了，app-server 上其实还在跑）。
    await new Promise((resolve) => setTimeout(resolve, 2_600));
    expect(settled).toBe(PENDING);
    // 旧终态不属于重开会话的回合：usage_update 也不得落到新条目上。
    expect(updatesOfKind(harness, "usage_update")).toHaveLength(0);
  });
});
