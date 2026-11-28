import { afterEach, describe, expect, it, vi } from "vitest";

// R1 / R3：兜底结算与回合归属。
// - R1：load 回退的重新激活让会话表换成继承后的新对象，而兜底计时器回调闭包捕获的
//   是旧对象。回调必须查表操作**当前条目**，否则表里条目上的占位残留 → 该会话此后
//   每个 prompt 都回 "a prompt is already running"（fork / delete 同样被拒）。
// - R3：终态按回合归属。F3 兜底超时转发 session/stop 后，app-server 迟到的旧回合
//   cancelled 终态不得结算客户端已经重试的新 prompt。
//
// 超时值经 vi.mock 缩短（生产 10min / 10s）：prompt 兜底 300ms、cancel 兜底 400ms。
const { PROMPT_TIMEOUT_MS } = vi.hoisted(() => ({ PROMPT_TIMEOUT_MS: 300 }));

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

describe("R1：继承后由兜底计时器结算不能让会话被锁死", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("回合中 load 回退 → 终态不来 → 兜底超时 → 同会话再 prompt / fork 不被拒", async () => {
    harness = connectBridge({
      scenario: "replay-timeout-no-terminal",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    // 1) 冷 load 进本地表。
    await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 2) 回合开始（夹具挂住不结算）——占位与兜底计时器落在**当前**条目上。
    const promptPromise = harness
      .prompt("sess_read_fail", "first")
      .catch((error: unknown) => error);
    // 3) 回合运行中第二次 load → read 失败 → 回退激活：会话表换成继承后的新条目
    //    （兜底计时器闭包仍捕获旧条目）。必须在兜底 300ms 触发之前完成。
    await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 4) 终态永不到来 —— 兜底计时器触发。
    const first = await promptPromise;
    expect((first as { message?: string }).message).toContain(
      "turn did not complete before the fallback timeout",
    );
    // 5) 修复前的形态：兜底回调只清旧对象的占位，表里的新条目仍有占位 →
    //    这里得到 -32602 "a prompt is already running for this session"。
    const retried = await harness.prompt("sess_read_fail", "retry");
    expect(retried).toEqual({ stopReason: "end_turn" });
    // fork 不被「在途 prompt」拒绝。
    const forkError = await harness
      .request("session/fork", { sessionId: "sess_read_fail", cwd: process.cwd() })
      .catch((error: unknown) => error);
    expect((forkError as { message?: string } | undefined)?.message ?? "").not.toContain(
      "prompt is running",
    );
  });

  it("回滚变体：subscribe 窗口内兜底触发 → 回滚 → 继承源上不得残留占位", async () => {
    harness = connectBridge({
      scenario: "rollback-with-pending-prompt",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 回合开始后第二次 load：read 失败 → 回退激活；subscribe 在 500ms 后报错（兜底
    // 300ms 先触发并结算 prompt）。
    const promptPromise = harness
      .prompt("sess_read_fail", "first")
      .catch((error: unknown) => error);
    const loadPromise = harness
      .request("session/load", { sessionId: "sess_read_fail", cwd: process.cwd(), mcpServers: [] })
      .catch((error: unknown) => error);
    await promptPromise;
    const loadError = await loadPromise;
    expect((loadError as { code?: number }).code).toBe(-32603);
    // 回滚把条目恢复为继承源：占位必须已被兜底回调清掉（修复前搬回的是残留占位）。
    const retried = await harness
      .prompt("sess_read_fail", "retry")
      .catch((error: unknown) => error);
    expect((retried as { message?: string } | undefined)?.message ?? "").not.toContain(
      "already running",
    );
  });
});

describe("R3：迟到的旧回合终态不结算新 prompt", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("兜底超时 → 立刻重试 → 旧回合 cancelled 终态迟到：新 prompt 仍 end_turn 且无多余 usage_update", async () => {
    harness = connectBridge({
      scenario: "late-terminal-after-timeout",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      // usage_update 需要窗口大小来源（旧回合若被误结算会补发一条）。
      onLog: () => {},
    });
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    try {
      const sessionId = await harness.sessionIdPromise;
      const first = await harness.prompt(sessionId, "first").catch((error: unknown) => error);
      expect((first as { message?: string }).message).toContain(
        "turn did not complete before the fallback timeout",
      );
      // 超时后立刻重试：新回合 120ms 内完成，而旧回合的 cancelled 终态在 100ms 后
      // 才到（修复前会把新占位结算成 cancelled）。
      const retried = await harness.prompt(sessionId, "retry");
      expect(retried).toEqual({ stopReason: "end_turn" });
      // 留一段时间让迟到终态落地。
      await new Promise((resolve) => setTimeout(resolve, 250));
      // 旧回合的 cancelled 终态不得产出任何出站更新（尤其不能多一条 usage_update）。
      expect(updatesOfKind(harness, "usage_update")).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("兜底超时 → 立刻重试 → 旧终态先到、新回合 turn.started 迟到：新 prompt 仍 end_turn", async () => {
    // 与上一条同一形态，但新回合的 turn.started 推迟 150ms（旧终态在 100ms 到达）：
    // 新占位已落下、promptTurnId 仍是 undefined。修复前 isStaleTurnTerminal 的
    // 「占位未绑定 → 维持旧行为」会把新 prompt 结算成旧回合的 cancelled。
    // 窗口大小必须在 connectBridge 之前设好：ctx.contextWindowSizeFromEnv 在桥
    // 创建时读一次，之后 stubEnv 不再影响它（旧终态若没被忽略会多一条 usage_update）。
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    try {
      harness = connectBridge({
        scenario: "late-terminal-before-retry-start",
        clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
        onLog: () => {},
      });
      const sessionId = await harness.sessionIdPromise;
      const first = await harness.prompt(sessionId, "first").catch((error: unknown) => error);
      expect((first as { message?: string }).message).toContain(
        "turn did not complete before the fallback timeout",
      );
      const retried = await harness.prompt(sessionId, "retry");
      expect(retried).toEqual({ stopReason: "end_turn" });
      // 留一段时间让迟到终态与新回合收尾都落地。
      await new Promise((resolve) => setTimeout(resolve, 300));
      // 只有新回合那一条 usage_update：旧回合的终态被整条忽略（否则会是 2 条）。
      expect(updatesOfKind(harness, "usage_update")).toHaveLength(1);
      // 重试回合的正文照常送达（新回合真的跑完了，不是被旧终态截断）。
      const texts = harness.updates
        .filter(
          (update) =>
            (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
        )
        .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "");
      expect(texts.some((text) => text.includes("retry ok"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("兜底超时后不重试：旧回合的 cancelled 终态（旧 turnId）仍产出 usage_update", async () => {
    // 没有在途占位时终态不再被归属判定吞掉：这一回合的 usage 照常发给客户端。
    // 窗口大小必须在 connectBridge 之前设好（ctx.contextWindowSizeFromEnv 在桥
    // 创建时读一次，之后 stubEnv 不再影响它）。
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    try {
      harness = connectBridge({
        scenario: "late-terminal-after-timeout",
        clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
        onLog: () => {},
      });
      const sessionId = await harness.sessionIdPromise;
      const first = await harness.prompt(sessionId, "first").catch((error: unknown) => error);
      expect((first as { message?: string }).message).toContain(
        "turn did not complete before the fallback timeout",
      );
      // 不重试：占位已被兜底清掉，夹具在 session/stop 之后 100ms 补发旧回合的
      // cancelled 终态（带旧 turnId，与 state.turnId 相等）。旧规则在没有在途占位时
      // 也把它判为陈旧终态整条忽略，客户端永远收不到这次回合的 usage。
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(updatesOfKind(harness, "usage_update")).toEqual([
        expect.objectContaining({ used: 0, size: 200000 }),
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
