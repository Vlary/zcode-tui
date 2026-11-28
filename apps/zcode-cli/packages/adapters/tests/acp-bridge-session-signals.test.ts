import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActiveSessionMessage } from "@agentclientprotocol/sdk";
import {
  ALL_SCENARIOS_CAPABILITIES,
  connectActiveSession,
  connectBridge,
  sessionUpdateKinds,
  type ActiveSessionHarness,
  type Harness,
} from "./helpers/acp-bridge-harness.js";

// ACP 桥的会话信号端到端集成测试：A 斜杠命令目录（available_commands_update）、
// B 计划/待办（TodoWrite → session/read → plan_update/plan_removed）、C 子智能体
// （subagent_update）、D 上下文压缩（compaction_update），以及 BackgroundTask
// 同形反例不误判。工装与 fixture 同 acp-bridge-flow.test.ts
// （tests/helpers/acp-bridge-harness.ts + tests/fixtures/fake-app-server.mjs）。
// A 与 plan-sync 走 connectActiveSession：SDK 官方客户端路径（SessionUpdateRouter
// 按 sessionId 路由 + ActiveSession 消息队列），能抓住「通知先于响应被丢弃」与
// 「plan 通知晚于终态」两类裸 onNotification 观察不到的时序缺陷。
vi.setConfig({ testTimeout: 15_000, retry: 2 });

function isUpdateKind(
  message: ActiveSessionMessage,
  kind: string,
): message is Extract<ActiveSessionMessage, { kind: "session_update" }> {
  return (
    message.kind === "session_update" &&
    (message.update as { sessionUpdate?: string }).sessionUpdate === kind
  );
}

/** 从 ActiveSession 消息流里取 echo（tag=requests 的 text_delta），解析请求记录。 */
function requestEchoes(messages: ActiveSessionMessage[]): Array<{ method: string }>[] {
  return messages
    .filter((message) => isUpdateKind(message, "agent_message_chunk"))
    .map((message) => (message.update as { content?: { text?: string } }).content?.text ?? "")
    .filter((text) => text.includes(`"tag":"requests"`))
    .map((text) => (JSON.parse(text) as { requests: Array<{ method: string }> }).requests);
}

function updatesOfKind(harness: Harness, kind: string): Array<Record<string, unknown>> {
  return harness.updates
    .filter((update) => (update.update as { sessionUpdate?: string })?.sessionUpdate === kind)
    .map((update) => update.update as Record<string, unknown>);
}

describe("acp bridge session signals (fake app-server)", () => {
  let harness: Harness | undefined;
  let active: ActiveSessionHarness | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    active?.bridge.dispose();
    active?.finish();
    active = undefined;
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("commands: create 快照的 slashCommands → 一条 available_commands_update（净化/过滤/截断）", async () => {
    active = await connectActiveSession({
      scenario: "commands",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    // 走 SDK SessionUpdateRouter 的官方客户端路径：通知若先于 session/new 响应上线
    // 会被路由层按未知 sessionId 静默丢弃，此用例（nextUpdate 挂起等待）会超时失败。
    const first = await active.session.nextUpdate();
    expect(first.kind).toBe("session_update");
    expect(isUpdateKind(first, "available_commands_update")).toBe(true);
    expect((first as { update: Record<string, unknown> }).update).toEqual({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "goal", description: "Set a session goal", input: { hint: "/goal <目标>" } },
        { name: "compact", description: "Compress the conversation context" },
        { name: "review", description: "Review recent changes", input: { hint: "/review branch" } },
        // 名字命中禁用字符（控制/空白）整条过滤；
        // description 600 字符截断到 512。
        { name: "verbose", description: "d".repeat(512) },
      ],
    });
  });

  it("plan-sync: 三次 TodoWrite 合并为一次 session/read，plan_update 先于终态到达", async () => {
    active = await connectActiveSession({
      scenario: "plan-sync",
      echo: true,
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const promptPromise = active.session.prompt("plan");
    // 排空消息直到 stop：plan_update 必须出现在 stop 之前（flush 先于 stopReason
    // 结算）——顺序断言对「flush 不等待」的退化实现确定性失败，不依赖 sleep。
    const messages: ActiveSessionMessage[] = [];
    for (;;) {
      const message = await active.session.nextUpdate();
      messages.push(message);
      if (message.kind === "stop") break;
    }
    const result = await promptPromise;
    expect(result.stopReason).toBe("end_turn");

    const planUpdates = messages.filter((message) => isUpdateKind(message, "plan_update"));
    expect(planUpdates).toHaveLength(1);
    expect(messages.findIndex((message) => isUpdateKind(message, "plan_update"))).toBeLessThan(
      messages.findIndex((message) => message.kind === "stop"),
    );
    expect((planUpdates[0] as { update: Record<string, unknown> }).update).toMatchObject({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "zcode-todos",
        entries: [
          { content: "Inspect the bridge", priority: "high", status: "completed" },
          { content: "Wire the plan sync", priority: "medium", status: "in_progress" },
          { content: "Report results", priority: "low", status: "pending" },
        ],
      },
    });
    // app-server 实际只收到一次 session/read：停止前最后一个 echo 是 read 的
    // （echo 先于各自响应返回，请求按序到达，最后一个 echo 携带累计请求表）。
    const echoes = requestEchoes(messages);
    expect(echoes.length).toBeGreaterThanOrEqual(1);
    expect(
      echoes[echoes.length - 1]!.filter((request) => request.method === "session/read"),
    ).toHaveLength(1);
  });

  it("plan-cleared: todos 空数组 → plan_removed", async () => {
    harness = connectBridge({
      scenario: "plan-cleared",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "clear");
    expect(updatesOfKind(harness, "plan_removed")).toEqual([
      { sessionUpdate: "plan_removed", planId: "zcode-todos" },
    ]);
    expect(updatesOfKind(harness, "plan_update")).toHaveLength(0);
  });

  it("plan-close-race: read 在途时 close，之后不再有该会话的 plan/usage 通知", async () => {
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    harness = connectBridge({
      scenario: "plan-close-race",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const promptPromise = harness.prompt(sessionId, "plan");
    // fixture 的 session/read 延迟 400ms 应答：此刻读取在途。
    await new Promise((resolve) => setTimeout(resolve, 150));
    await harness.request("session/close", { sessionId });
    const result = await promptPromise;
    expect(result).toEqual({ stopReason: "cancelled" });
    // 等延迟应答窗口（400ms）走完：sendUpdate 的会话表守卫与 finalizeTurn 的终态
    // 守卫必须拦住迟到的 plan/usage 通知（若守卫缺失，两者都会在 close 后发出）。
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(updatesOfKind(harness, "plan_update")).toHaveLength(0);
    expect(updatesOfKind(harness, "usage_update")).toHaveLength(0);
    expect(updatesOfKind(harness, "plan_removed")).toHaveLength(0);
  });

  it("plan-read-hang: session/read 挂起时 prompt 仍按 2s 上限结算且带 usage_update", async () => {
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    harness = connectBridge({
      scenario: "plan-read-hang",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const started = Date.now();
    const result = await harness.prompt(sessionId, "plan");
    const elapsed = Date.now() - started;
    expect(result).toEqual({ stopReason: "end_turn" });
    // flush 等待被 PLAN_SYNC_FLUSH_TIMEOUT_MS（2s）封顶：既不能立即结算，也不得
    // 无界拖住（此前会一直挂到 10min prompt 兜底）。
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    expect(elapsed).toBeLessThan(8000);
    expect(updatesOfKind(harness, "usage_update")).toHaveLength(1);
    // 读取永不返回：迟到的 plan 通知也不存在。
    expect(updatesOfKind(harness, "plan_update")).toHaveLength(0);
  });

  it("plan-read-hang-once: flush 超时 forget 条目后，下一回合 TodoWrite 恢复同步", async () => {
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    harness = connectBridge({
      scenario: "plan-read-hang-once",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    // 回合 1：首次 read 挂起 → flush 等满 2s 上限后结算，无 plan_update。
    const started1 = Date.now();
    const result1 = await harness.prompt(sessionId, "turn1");
    const elapsed1 = Date.now() - started1;
    expect(result1).toEqual({ stopReason: "end_turn" });
    expect(elapsed1).toBeGreaterThanOrEqual(1900);
    expect(updatesOfKind(harness, "plan_update")).toHaveLength(0);
    // 回合 2：超时已 forget 该会话条目 → TodoWrite 重新建档、read 正常应答，快速
    // 结算且带 plan_update（若超时后不清条目，回合 2 仍等满 2s 且 plan 同步失效）。
    const started2 = Date.now();
    const result2 = await harness.prompt(sessionId, "turn2");
    const elapsed2 = Date.now() - started2;
    expect(result2).toEqual({ stopReason: "end_turn" });
    expect(elapsed2).toBeLessThan(500);
    const planUpdates = updatesOfKind(harness, "plan_update");
    expect(planUpdates).toHaveLength(1);
    expect(planUpdates[0]).toMatchObject({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "zcode-todos",
        entries: [
          { content: "Inspect the bridge", priority: "high", status: "completed" },
          { content: "Wire the plan sync", priority: "medium", status: "in_progress" },
          { content: "Report results", priority: "low", status: "pending" },
        ],
      },
    });
  });

  it("subagent: 启动/结束两条 session.updated → 两条 subagent_update（state 随生命周期）", async () => {
    harness = connectBridge({
      scenario: "subagent",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "spawn");
    expect(result).toEqual({ stopReason: "end_turn" });
    expect(updatesOfKind(harness, "subagent_update")).toEqual([
      {
        sessionUpdate: "subagent_update",
        sessionId: "sess_child_1",
        title: "Explore the repo",
        description: "Explore the repo",
        state: { state: "running" },
      },
      {
        sessionUpdate: "subagent_update",
        sessionId: "sess_child_1",
        state: { state: "idle", stopReason: "end_turn" },
      },
    ]);
    expect(updatesOfKind(harness, "compaction_update")).toHaveLength(0);
  });

  it("compact: started/completed → 两条 compaction_update（状态映射），能力门禁外不发", async () => {
    harness = connectBridge({
      scenario: "compact",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "compact");
    expect(result).toEqual({ stopReason: "end_turn" });
    expect(updatesOfKind(harness, "compaction_update")).toEqual([
      { sessionUpdate: "compaction_update", compactionId: "op-1", status: "in_progress" },
      { sessionUpdate: "compaction_update", compactionId: "op-1", status: "completed" },
    ]);
    expect(updatesOfKind(harness, "subagent_update")).toHaveLength(0);
  });

  it("compact: 客户端未声明 compaction 能力时不发 compaction_update", async () => {
    harness = connectBridge({
      scenario: "compact",
      // 只有 notices，没有 compaction（SDK CompactionUpdate 的能力门禁）。
      clientCapabilities: { elicitation: { form: {} }, session: { notices: {} } },
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "compact");
    expect(updatesOfKind(harness, "compaction_update")).toHaveLength(0);
    expect(updatesOfKind(harness, "subagent_update")).toHaveLength(0);
  });

  it("background-task: BackgroundTask 同形事件不产生 subagent_update / compaction_update", async () => {
    harness = connectBridge({
      scenario: "background-task",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "bg");
    expect(result).toEqual({ stopReason: "end_turn" });
    const kinds = sessionUpdateKinds(harness);
    expect(kinds).not.toContain("subagent_update");
    expect(kinds).not.toContain("compaction_update");
    expect(updatesOfKind(harness, "subagent_update")).toHaveLength(0);
    expect(updatesOfKind(harness, "compaction_update")).toHaveLength(0);
  });
});
