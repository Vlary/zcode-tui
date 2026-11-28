// 「总闸」与各 case 畸形防御的单元测试（不依赖 echo-agent 子进程）。
import { describe, expect, it } from "vitest";
import {
  createHarnessSessionProjection,
  type HarnessSessionProjection,
} from "../../src/agent-harness/sessionProjection.js";

function update(value: unknown): SessionUpdate {
  return value as SessionUpdate;
}
import type { SessionUpdate } from "@agentclientprotocol/sdk";

function makeProjection(): HarnessSessionProjection {
  return createHarnessSessionProjection({ sessionId: "sess_malformed", logEpoch: "t" });
}

describe("投影畸形 update 防御（各 case 三样本）", () => {
  const samples: SessionUpdate[] = [
    // agent_message_chunk：content 缺失 / 类型错 / null
    update({ sessionUpdate: "agent_message_chunk" }),
    update({ sessionUpdate: "agent_message_chunk", content: "text" }),
    update({ sessionUpdate: "agent_message_chunk", content: null }),
    // agent_thought_chunk：type 非字符串
    update({ sessionUpdate: "agent_thought_chunk", content: { type: 42 } }),
    update({ sessionUpdate: "agent_thought_chunk", content: true }),
    update({ sessionUpdate: "agent_thought_chunk" }),
    // tool_call / tool_call_update：toolCallId 缺失 / 非字符串 / null
    update({ sessionUpdate: "tool_call", status: "pending" }),
    update({ sessionUpdate: "tool_call", toolCallId: 42, status: "completed" }),
    update({ sessionUpdate: "tool_call_update", toolCallId: null }),
    // usage_update：used/size 非数字
    update({ sessionUpdate: "usage_update", used: "100", size: 200 }),
    update({ sessionUpdate: "usage_update", used: NaN, size: 200 }),
    update({ sessionUpdate: "usage_update" }),
    // current_mode_update：currentModeId 缺失 / 非字符串
    update({ sessionUpdate: "current_mode_update" }),
    update({ sessionUpdate: "current_mode_update", currentModeId: 42 }),
    update({ sessionUpdate: "current_mode_update", currentModeId: null }),
    // session_info_update：title 非字符串
    update({ sessionUpdate: "session_info_update", title: 42 }),
    update({ sessionUpdate: "session_info_update", title: { text: "x" } }),
    update({ sessionUpdate: "session_info_update" }),
    // config_option_update：configOptions 非数组 / null / 含非对象项
    update({ sessionUpdate: "config_option_update", configOptions: "x" }),
    update({ sessionUpdate: "config_option_update", configOptions: null }),
    update({ sessionUpdate: "config_option_update", configOptions: [{}] }),
    // available_commands_update：commands 非数组 / null
    update({ sessionUpdate: "available_commands_update", availableCommands: "x" }),
    update({ sessionUpdate: "available_commands_update", availableCommands: null }),
    update({ sessionUpdate: "available_commands_update" }),
    // plan / plan_update / plan_removed：plan 非 object / planId 缺失 / entries 非数组
    update({ sessionUpdate: "plan_update", plan: "items" }),
    update({ sessionUpdate: "plan_update", plan: { type: "items", planId: null } }),
    update({ sessionUpdate: "plan_update", plan: { type: "items", planId: "m", entries: "x" } }),
    update({ sessionUpdate: "plan", entries: "x" }),
    update({ sessionUpdate: "plan" }),
    update({ sessionUpdate: "plan_removed", planId: null }),
    update({ sessionUpdate: "plan_removed" }),
    // planId 防御：lone surrogate（encodeURIComponent 抛 URIError）/ 超长（>256）
    update({
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "\ud800", entries: [{ content: "x", status: "pending" }] },
    }),
    update({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "p".repeat(257),
        entries: [{ content: "x", status: "pending" }],
      },
    }),
    update({ sessionUpdate: "plan_removed", planId: "\ud800" }),
    // 全坏项非空数组（content 净化后全空）→ 忽略，不清空分组
    update({ sessionUpdate: "plan", entries: [{ content: 42, status: "pending" }] }),
    // chunk 的 text 非字符串（type=text 但 text 类型错）
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: 42 } }),
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: {} } }),
    // tool_call 系 name/title 非字符串、content 非数组（无 turn 时同样不抛错）
    update({
      sessionUpdate: "tool_call",
      toolCallId: "tc_bad",
      name: 42,
      title: {},
      content: "not-array",
      status: "pending",
    }),
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_missing",
      name: [],
      content: {},
    }),
  ];

  it("每个畸形样本不抛错且 revision 不变", () => {
    const projection = makeProjection();
    const revisionBefore = projection.getSnapshot().revision;
    // 诊断收集进数组、随断言失败输出（不用 console：通过用例的输出会被测试框架吞掉）。
    const failures: string[] = [];
    for (let i = 0; i < samples.length; i++) {
      const beforeSample = projection.getSnapshot().revision;
      try {
        projection.applyAcpUpdate(samples[i]!);
      } catch (error) {
        failures.push(`sample ${i} threw: ${String(error)}`);
      }
      const afterSample = projection.getSnapshot().revision;
      if (afterSample !== beforeSample) {
        failures.push(
          `sample ${i} produced delta: ${JSON.stringify(samples[i]).slice(0, 120)} revision ${beforeSample}->${afterSample}`,
        );
      }
    }
    expect(failures).toEqual([]);
    expect(projection.getSnapshot().revision).toBe(revisionBefore);
  });
});

describe("「总闸」：单条 update 的处理异常不向上传播", () => {
  it("畸形 plan（content 非 string）被 normalize 丢弃后不产生 delta", async () => {
    const sessionId = "sess_gate";
    const source = createHarnessSessionProjection({
      sessionId,
      logEpoch: "t",
      callbacks: { onCommit: () => {} },
    });
    source.setHarness({ id: "echo", name: "Echo" });
    const before = source.getSnapshot().revision;
    // 畸形 plan（content 非字符串）→ normalize 丢弃该条 → 组为空 → 不提交。
    source.applyPlanUpdate(
      update({
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: "main", entries: [{ content: 42, status: "pending" }] },
      }),
    );
    expect(source.getSnapshot().revision).toBe(before);
  });
});

describe("「总闸」（防线 2）：applyAcpUpdate 抛错被 harnessSessionNotifications 捕获", () => {
  it("投影抛错被 catch 兜住：不向上传播、log 记录、后续 update 正常处理", async () => {
    const { createHarnessNotificationHandlers } =
      await import("../../src/agent-harness/harnessSessionNotifications.js");
    const projection = makeProjection();
    projection.setHarness({ id: "echo", name: "Echo" });
    // 基线：正常 plan_update 进快照。
    projection.applyPlanUpdate({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "main",
        entries: [{ content: "m1", status: "pending" }],
      },
    } as never);
    const baseline = projection.getSnapshot().revision;
    // sessions 以对外 sessionId（sess_malformed）为键：recordByAcpSessionId 经 acpIndex
    // 反查命中 record，抛错注入的 applyAcpUpdate 真的被调用（否则用例空转）。
    const logs: string[] = [];
    const handlers = createHarnessNotificationHandlers({
      sessions: new Map([
        [
          "sess_malformed",
          {
            sessionId: "sess_malformed",
            harnessId: "echo",
            harnessName: "Echo",
            acpSessionId: "sess_echo_1",
            cwd: "/tmp",
            projection,
            responders: new Map(),
            meta: {
              type: "meta",
              sessionId: "sess_malformed",
              harnessId: "echo",
              harnessName: "Echo",
              cwd: "/tmp",
              createdAt: 1,
              title: "",
              titleSource: "default",
            },
            connectionGone: false,
            ready: true,
            queuedUpdates: [],
            lastActivityAt: 1,
          },
        ],
      ]) as never,
      acpIndex: new Map([["sess_echo_1", "sess_malformed"]]),
      log: (message) => logs.push(message),
    });
    const originalApply = projection.applyAcpUpdate;
    Object.defineProperty(projection, "applyAcpUpdate", {
      value: () => {
        throw new Error("injected projection failure");
      },
      writable: true,
      configurable: true,
    });
    // 通过 handlers 发 update → record 命中 → applyAcpUpdate 抛错 → try/catch 兜住：
    // 不向上抛、log 恰好记录一条（含注入的错误消息）。
    expect(() =>
      handlers.onSessionUpdate(
        "sess_echo_1",
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "x" },
        }),
      ),
    ).not.toThrow();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("session/update handler failed");
    expect(logs[0]).toContain("injected projection failure");
    // 恢复 projection 后正常 update 仍被处理（不再产生新日志）。
    Object.defineProperty(projection, "applyAcpUpdate", {
      value: originalApply,
      writable: true,
      configurable: true,
    });
    expect(() =>
      handlers.onSessionUpdate(
        "sess_echo_1",
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "y" },
        }),
      ),
    ).not.toThrow();
    expect(logs).toHaveLength(1);
    void baseline;
  });
});

describe("session_info_update 的合法超长标题", () => {
  it("截断到 500 字符（不是忽略）", () => {
    const projection = makeProjection();
    const before = projection.getSnapshot().revision;
    projection.applyAcpUpdate(
      update({ sessionUpdate: "session_info_update", title: "长".repeat(600) }),
    );
    expect(projection.getSnapshot().meta.title).toBe("长".repeat(500));
    expect(projection.getSnapshot().revision).toBe(before + 1);
  });
});

describe("「总闸」（防线 2）覆盖排队回放：deliverSessionUpdate 单条失败不中断其余", () => {
  it("第一条抛错被 catch 兜住（log 记录、不向上抛），恢复后第二条正常应用", async () => {
    const { deliverSessionUpdate } =
      await import("../../src/agent-harness/harnessSessionNotifications.js");
    const projection = makeProjection();
    const record = {
      sessionId: "sess_malformed",
      harnessId: "echo",
      harnessName: "Echo",
      acpSessionId: "sess_echo_1",
      cwd: "/tmp",
      projection,
      responders: new Map(),
      meta: {
        type: "meta",
        sessionId: "sess_malformed",
        harnessId: "echo",
        harnessName: "Echo",
        cwd: "/tmp",
        createdAt: 1,
        title: "",
        titleSource: "default",
      },
      connectionGone: false,
      ready: true,
      queuedUpdates: [],
      lastActivityAt: 1,
    } as never;
    const logs: string[] = [];
    const log = (message: string): void => logs.push(message);
    // 注入投影抛错（确定性触发；端到端路径上 planId 防御等分支守卫会先拦掉已知的
    // 坏形态，总闸是最后兜底，只能注入测）。
    const originalApply = projection.applyAcpUpdate;
    Object.defineProperty(projection, "applyAcpUpdate", {
      value: () => {
        throw new Error("injected projection failure");
      },
      writable: true,
      configurable: true,
    });
    expect(() =>
      deliverSessionUpdate(
        record,
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } }),
        log,
      ),
    ).not.toThrow();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("session/update handler failed");
    // 恢复投影后：回放循环的下一条 update 仍被正常投递并应用（单条失败不中断其余）。
    Object.defineProperty(projection, "applyAcpUpdate", {
      value: originalApply,
      writable: true,
      configurable: true,
    });
    deliverSessionUpdate(
      record,
      update({
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: "main", entries: [{ content: "m1", status: "pending" }] },
      }),
      log,
    );
    expect(logs).toHaveLength(1);
    expect(projection.getSnapshot().plan?.items.map((item) => item.id)).toEqual(["main#0"]);
  });
});

describe("「总闸」覆盖排队回放：replayQueuedUpdates 单条失败不中断其余", () => {
  it("三条 update 中间一条抛错 → 不向上抛、首尾两条被应用、log 恰一条", async () => {
    const { replayQueuedUpdates } =
      await import("../../src/agent-harness/harnessSessionNotifications.js");
    const projection = makeProjection();
    const planUpdate = (planId: string, content: string): SessionUpdate =>
      update({
        sessionUpdate: "plan_update",
        plan: { type: "items", planId, entries: [{ content, status: "pending" }] },
      });
    const record = {
      sessionId: "sess_malformed",
      harnessId: "echo",
      harnessName: "Echo",
      acpSessionId: "sess_echo_1",
      cwd: "/tmp",
      projection,
      responders: new Map(),
      meta: {
        type: "meta",
        sessionId: "sess_malformed",
        harnessId: "echo",
        harnessName: "Echo",
        cwd: "/tmp",
        createdAt: 1,
        title: "",
        titleSource: "default",
      },
      connectionGone: false,
      ready: true,
      queuedUpdates: [
        planUpdate("main", "m1"),
        planUpdate("main", "m2"),
        planUpdate("notes", "n1"),
      ],
      lastActivityAt: 1,
    } as never;
    const logs: string[] = [];
    const log = (message: string): void => logs.push(message);
    // 注入「第二次调用抛错」（确定性触发：中间那条失败；端到端路径上 planId 防御
    // 等分支守卫会先拦掉已知的坏形态，总闸是最后兜底，只能注入测）。
    const originalApply = projection.applyAcpUpdate;
    let calls = 0;
    Object.defineProperty(projection, "applyAcpUpdate", {
      value: (applyUpdate: SessionUpdate) => {
        calls += 1;
        if (calls === 2) throw new Error("injected projection failure");
        originalApply.call(projection, applyUpdate);
      },
      writable: true,
      configurable: true,
    });
    expect(() => replayQueuedUpdates(record, log)).not.toThrow();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("session/update handler failed");
    expect(logs[0]).toContain("injected projection failure");
    // 队列已取空；首尾两条正常应用（中间那条被丢弃）。
    expect(record.queuedUpdates).toEqual([]);
    expect(projection.getSnapshot().plan?.items.map((item) => item.id)).toEqual([
      "main#0",
      "notes#0",
    ]);
  });
});
