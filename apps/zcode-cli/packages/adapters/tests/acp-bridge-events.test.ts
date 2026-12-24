import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAvailableCommandsUpdate } from "../src/acp/session-commands.js";
import {
  acpToolKind,
  createBridgeSessionState,
  reduceSessionEvent,
  type BridgeSessionState,
} from "../src/acp/session-events.js";
import {
  buildPlanUpdateFromSnapshot,
  createPlanSyncController,
  isTodoWriteResultEvent,
  matchCompactionSignal,
  matchSubagentSignal,
  PLAN_SYNC_DEBOUNCE_MS,
  type PlanSyncControllerOptions,
  ZCODE_TODOS_PLAN_ID,
} from "../src/acp/session-signals.js";

// reduceSessionEvent 的分支单测：wire 上事件类型在 params.type、负载在
// params.payload（zcodeSessionEventSchema envelope），本组用例锚定 tool_call/
// tool_call_update 归并、progress 节流、turn 终态映射与各类型缺省安全。

function state(): BridgeSessionState {
  return createBridgeSessionState();
}

function event(type: string, payload: unknown, sessionId = "sess_1") {
  return { sessionId, type, payload };
}

function updateKinds(result: { updates: Array<Record<string, unknown>> }): string[] {
  return result.updates.map((update) => {
    const inner = update.update as { sessionUpdate?: string };
    return inner?.sessionUpdate ?? "";
  });
}

describe("reduceSessionEvent: model.streaming", () => {
  it("text_delta -> agent_message_chunk", () => {
    const result = reduceSessionEvent(
      state(),
      event("model.streaming", { kind: "text_delta", delta: "hi" }),
    );
    expect(result.updates).toHaveLength(1);
    expect(result.updates[0]).toEqual({
      sessionId: "sess_1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
    });
    expect(result.turn).toBeUndefined();
  });

  it("reasoning_delta -> agent_thought_chunk", () => {
    const result = reduceSessionEvent(
      state(),
      event("model.streaming", { kind: "reasoning_delta", delta: "think" }),
    );
    expect(result.updates[0]?.update).toMatchObject({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "think" },
    });
  });

  it("其它 kind 与缺 delta 忽略", () => {
    const reduced = reduceSessionEvent(state(), event("model.streaming", { kind: "text_start" }));
    expect(reduced.updates).toHaveLength(0);
    expect(
      reduceSessionEvent(state(), event("model.streaming", { kind: "text_delta" })).updates,
    ).toHaveLength(0);
    // payload 缺省安全
    expect(reduceSessionEvent(state(), event("model.streaming", undefined)).updates).toHaveLength(
      0,
    );
  });

  it("tool_call 流事件缓存 input、不产生 ACP 更新（M2：真实 wire 上 input 的唯一交付点）", () => {
    const shared = state();
    const reduced = reduceSessionEvent(
      shared,
      event("model.streaming", {
        kind: "tool_call",
        toolCallId: "tc9",
        toolName: "Bash",
        input: { command: "ls" },
      }),
    );
    expect(reduced.updates).toHaveLength(0);
    expect(shared.toolInputs.get("tc9")).toEqual({ command: "ls" });
    // 缺 toolCallId 或缺 input 不缓存
    reduceSessionEvent(shared, event("model.streaming", { kind: "tool_call", toolName: "Bash" }));
    reduceSessionEvent(shared, event("model.streaming", { kind: "tool_call", toolCallId: "tc10" }));
    expect(shared.toolInputs.has("tc10")).toBe(false);
  });
});

describe("reduceSessionEvent: tool.updated", () => {
  it("scheduled -> 首条 tool_call（title/kind/status/rawInput）", () => {
    const result = reduceSessionEvent(
      state(),
      event("tool.updated", {
        kind: "scheduled",
        toolCallId: "tc1",
        toolName: "Bash",
        input: { command: "ls" },
      }),
    );
    expect(result.updates).toHaveLength(1);
    // name 取 wire 的 toolName 原样；Bash 没有路径输入，不带 locations/content。
    expect(result.updates[0]).toEqual({
      sessionId: "sess_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc1",
        title: "Bash",
        name: "Bash",
        kind: "execute",
        status: "pending",
        rawInput: { command: "ls" },
      },
    });
  });

  it("scheduled 无 input 时回填 model.streaming(tool_call) 缓存的 rawInput；result 后清除（M2 真实 live 序列）", () => {
    const shared = state();
    reduceSessionEvent(
      shared,
      event("model.streaming", {
        kind: "tool_call",
        toolCallId: "tc1",
        toolName: "Bash",
        input: { command: "ls -la" },
      }),
    );
    const scheduled = reduceSessionEvent(
      shared,
      event("tool.updated", {
        kind: "scheduled",
        toolCallId: "tc1",
        toolName: "Bash",
        description: "List files",
      }),
    );
    expect(scheduled.updates[0]!.update).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "tc1",
      rawInput: { command: "ls -la" },
    });
    const result = reduceSessionEvent(
      shared,
      event("tool.updated", { kind: "result", toolCallId: "tc1", result: { output: "ok" } }),
    );
    expect(result.updates[0]!.update).toMatchObject({ status: "completed" });
    // 生命周期结束：缓存清除，后续 scheduled 不再回填。
    const afterResult = reduceSessionEvent(
      shared,
      event("tool.updated", { kind: "scheduled", toolCallId: "tc1", toolName: "Bash" }),
    );
    expect(afterResult.updates[0]!.update).not.toHaveProperty("rawInput");
  });

  it("scheduled 的 input 缺省时不带 rawInput 键；title 回落 description/toolCallId", () => {
    const result = reduceSessionEvent(
      state(),
      event("tool.updated", {
        kind: "scheduled",
        toolCallId: "tc2",
        toolName: "Read",
        description: "Read a file",
      }),
    );
    expect(result.updates[0]?.update).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "tc2",
      title: "Read a file",
      name: "Read",
      kind: "read",
      status: "pending",
    });
    expect("rawInput" in (result.updates[0]!.update as Record<string, unknown>)).toBe(false);
  });

  it("scheduled 之后 started/progress/result 全部是 tool_call_update（不再发第二条 tool_call）", () => {
    const s = state();
    reduceSessionEvent(
      s,
      event("tool.updated", { kind: "scheduled", toolCallId: "tc1", toolName: "Bash" }),
    );
    const started = reduceSessionEvent(
      s,
      event("tool.updated", { kind: "started", toolCallId: "tc1" }),
    );
    expect(updateKinds(started)).toEqual(["tool_call_update"]);
    expect(started.updates[0]?.update).toMatchObject({ toolCallId: "tc1", status: "in_progress" });
    const progress = reduceSessionEvent(
      s,
      event("tool.updated", { kind: "progress", toolCallId: "tc1", stdoutTail: "out\n" }),
    );
    expect(progress.updates[0]?.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc1",
      content: [{ type: "content", content: { type: "text", text: "out\n" } }],
    });
    const done = reduceSessionEvent(
      s,
      event("tool.updated", {
        kind: "result",
        toolCallId: "tc1",
        result: { output: "ok" },
        duration: 12,
      }),
    );
    expect(done.updates[0]?.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc1",
      status: "completed",
      rawOutput: { output: "ok" },
      content: [{ type: "content", content: { type: "text", text: "ok" } }],
    });
  });

  it("started 先于 scheduled 到达时发 tool_call（status in_progress）", () => {
    const s = state();
    const started = reduceSessionEvent(
      s,
      event("tool.updated", { kind: "started", toolCallId: "tc3", toolName: "Grep" }),
    );
    expect(updateKinds(started)).toEqual(["tool_call"]);
    expect(started.updates[0]?.update).toMatchObject({
      toolCallId: "tc3",
      status: "in_progress",
      kind: "search",
    });
    // 重复 started 是增量
    expect(
      updateKinds(
        reduceSessionEvent(s, event("tool.updated", { kind: "started", toolCallId: "tc3" })),
      ),
    ).toEqual(["tool_call_update"]);
  });

  it("progress 500ms 节流：窗口内的第二条被丢弃，无文本不发", () => {
    const s = state();
    const first = reduceSessionEvent(
      s,
      event("tool.updated", { kind: "progress", toolCallId: "tc1", stdoutTail: "a" }),
    );
    expect(first.updates).toHaveLength(1);
    const second = reduceSessionEvent(
      s,
      event("tool.updated", { kind: "progress", toolCallId: "tc1", stdoutTail: "b" }),
    );
    expect(second.updates).toHaveLength(0);
    // outputPreview.text 也算可显示文本
    const preview = reduceSessionEvent(
      s,
      event("tool.updated", {
        kind: "progress",
        toolCallId: "tc1",
        outputPreview: {
          text: "p",
          fullText: "p",
          totalLines: 1,
          totalBytes: 1,
          linesEstimated: false,
        },
      }),
    );
    expect(preview.updates).toHaveLength(0); // 仍在节流窗口内
    const silent = reduceSessionEvent(
      s,
      event("tool.updated", { kind: "progress", toolCallId: "tc1", elapsedMs: 10 }),
    );
    expect(silent.updates).toHaveLength(0);
  });

  it("result 的可读文本按 output/text/content/summary 优先，缺省序列化截断", () => {
    const s = state();
    const byField = reduceSessionEvent(
      s,
      event("tool.updated", { kind: "result", toolCallId: "tc1", result: { output: "plain" } }),
    );
    expect(
      (byField.updates[0]!.update as { content?: Array<{ content: { text: string } }> })
        .content![0]!.content.text,
    ).toBe("plain");

    const serialized = reduceSessionEvent(
      s,
      event("tool.updated", { kind: "result", toolCallId: "tc1", result: { nested: { deep: 1 } } }),
    );
    expect(
      (serialized.updates[0]!.update as { content?: Array<{ content: { text: string } }> })
        .content![0]!.content.text,
    ).toBe(JSON.stringify({ nested: { deep: 1 } }));
  });

  it("error -> tool_call_update status failed + error.message 文本", () => {
    const result = reduceSessionEvent(
      state(),
      event("tool.updated", {
        kind: "error",
        toolCallId: "tc9",
        error: { type: "exec", message: "boom" },
      }),
    );
    expect(result.updates[0]?.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc9",
      status: "failed",
      rawOutput: { type: "exec", message: "boom" },
    });
    expect(
      (result.updates[0]!.update as { content?: Array<{ content: { text: string } }> }).content![0]!
        .content.text,
    ).toBe("boom");
  });

  it("batch/raw 与缺 toolCallId 忽略", () => {
    const s = state();
    expect(
      reduceSessionEvent(
        s,
        event("tool.updated", {
          kind: "batch",
          toolCallIds: ["a"],
          successCount: 1,
          errorCount: 0,
        }),
      ).updates,
    ).toHaveLength(0);
    expect(
      reduceSessionEvent(s, event("tool.updated", { kind: "raw", payload: {} })).updates,
    ).toHaveLength(0);
    expect(
      reduceSessionEvent(s, event("tool.updated", { kind: "scheduled", toolName: "Bash" })).updates,
    ).toHaveLength(0);
  });
});

describe("reduceSessionEvent: turn 终态", () => {
  it("turn.completed success -> end_turn + usage（无窗口字段）", () => {
    const result = reduceSessionEvent(
      state(),
      event("turn.completed", {
        response: "done",
        tokenCount: 15,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        toolCallCount: 0,
        duration: 1,
        resultType: "success",
      }),
    );
    expect(result.turn).toBe("completed");
    expect(result.stopReason).toBe("end_turn");
    expect(result.usage).toEqual({
      used: 15,
      contextWindowSize: undefined,
      // 完整用量明细（ZCODE_ACP_USAGE_LOG 旁路灯）：wire 上 ZCodeUsage 字段的映射。
      detail: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 15,
      },
    });
    expect(result.updates).toHaveLength(0);
  });

  it("turn.completed cancelled -> turn cancelled", () => {
    const result = reduceSessionEvent(
      state(),
      event("turn.completed", {
        response: "",
        tokenCount: 0,
        toolCallCount: 0,
        duration: 0,
        resultType: "cancelled",
      }),
    );
    expect(result.turn).toBe("cancelled");
    expect(result.stopReason).toBe("cancelled");
    expect(result.updates).toHaveLength(0);
  });

  it("error_max_turns -> max_turn_requests 且不发 notice", () => {
    const result = reduceSessionEvent(
      state(),
      event("turn.completed", {
        response: "",
        tokenCount: 0,
        toolCallCount: 0,
        duration: 0,
        resultType: "error_max_turns",
      }),
    );
    expect(result.turn).toBe("completed");
    expect(result.stopReason).toBe("max_turn_requests");
    expect(updateKinds(result)).toEqual([]);
  });

  it("其余 error_* -> end_turn + notice（severity error，title 为 resultType）", () => {
    for (const resultType of [
      "error_max_budget",
      "error_during_execution",
      "error_max_tool_calls",
    ]) {
      const result = reduceSessionEvent(
        state(),
        event("turn.completed", {
          response: "",
          tokenCount: 0,
          toolCallCount: 0,
          duration: 0,
          resultType,
        }),
      );
      expect(result.turn).toBe("completed");
      expect(result.stopReason).toBe("end_turn");
      expect(updateKinds(result)).toEqual(["notice"]);
      expect(result.updates[0]!.update).toMatchObject({
        sessionUpdate: "notice",
        severity: "error",
        title: resultType,
      });
    }
  });

  it("turn.failed -> turn failed + notice，errorText 取 error.message", () => {
    const result = reduceSessionEvent(
      state(),
      event("turn.failed", {
        error: { type: "model", message: "model unavailable" },
        turnPhase: "model",
      }),
    );
    expect(result.turn).toBe("failed");
    expect(result.errorText).toBe("model unavailable");
    expect(updateKinds(result)).toEqual(["notice"]);
    expect(result.updates[0]!.update).toMatchObject({
      sessionUpdate: "notice",
      severity: "error",
      description: "model unavailable",
    });
  });

  it("turn.failed 的 error 缺 message 时序列化，errorText 兜底", () => {
    const result = reduceSessionEvent(
      state(),
      event("turn.failed", { error: "weird", turnPhase: "x" }),
    );
    expect(result.turn).toBe("failed");
    expect(result.errorText).toBe(JSON.stringify("weird"));
    const empty = reduceSessionEvent(state(), event("turn.failed", { turnPhase: "x" }));
    // error 缺失时 errorText 兜底为 unknown error，notice 描述兜底为固定文案。
    expect(empty.errorText).toBe("unknown error");
    expect(empty.updates[0]!.update).toMatchObject({ description: "zcode turn failed" });
  });
});

describe("reduceSessionEvent: 回合归属（R3）", () => {
  /** 带信封 turnId 的事件。 */
  function turnEvent(type: string, turnId: string | undefined, payload: unknown) {
    return { sessionId: "sess_1", type, payload, ...(turnId ? { turnId } : {}) };
  }

  /** 构造「已落占位」的 state（promptSettle 有值即视为在途 prompt）。 */
  function pendingState(): BridgeSessionState {
    const s = createBridgeSessionState();
    s.promptSettle = () => {};
    return s;
  }

  it("turn.started 绑定 promptTurnId，且不产出任何 update", () => {
    const s = pendingState();
    const result = reduceSessionEvent(s, turnEvent("turn.started", "t1", { turnId: "t1" }));
    expect(result.updates).toEqual([]);
    expect(result.turn).toBeUndefined();
    expect(s.turnId).toBe("t1");
    expect(s.promptTurnId).toBe("t1");
  });

  it("没有在途占位时 turn.started 只记 turnId、不绑定 promptTurnId", () => {
    const s = createBridgeSessionState();
    reduceSessionEvent(s, turnEvent("turn.started", "t1", { turnId: "t1" }));
    expect(s.turnId).toBe("t1");
    expect(s.promptTurnId).toBeUndefined();
  });

  it("旧回合迟到的 turn.completed（turnId 不符）：整条忽略、不清缓存、占位仍在", () => {
    const s = pendingState();
    s.toolNames.set("tc-new", "Bash");
    reduceSessionEvent(s, turnEvent("turn.started", "t-new", { turnId: "t-new" }));
    const result = reduceSessionEvent(
      s,
      turnEvent("turn.completed", "t-old", { resultType: "cancelled" }),
    );
    expect(result).toEqual({ updates: [] });
    expect(result.turn).toBeUndefined();
    // 新回合的工具缓存不得被旧终态清掉（否则后续 tool_call_update 丢工具名/diff）。
    expect(s.toolNames.size).toBe(1);
    // 占位仍在（客户端的新 prompt 仍由它结算）。
    expect(s.promptSettle).toBeDefined();
    expect(s.promptTurnId).toBe("t-new");
  });

  it("同一回合的 turn.completed 正常结算（turnId 相符）", () => {
    const s = pendingState();
    reduceSessionEvent(s, turnEvent("turn.started", "t1", { turnId: "t1" }));
    const result = reduceSessionEvent(
      s,
      turnEvent("turn.completed", "t1", { resultType: "cancelled" }),
    );
    expect(result.turn).toBe("cancelled");
  });

  it("turn.failed 同样受归属约束", () => {
    const s = pendingState();
    s.toolNames.set("tc-new", "Bash");
    reduceSessionEvent(s, turnEvent("turn.started", "t-new", { turnId: "t-new" }));
    const stale = reduceSessionEvent(
      s,
      turnEvent("turn.failed", "t-old", { error: { message: "old failure" } }),
    );
    expect(stale).toEqual({ updates: [] });
    expect(s.toolNames.size).toBe(1);
    const fresh = reduceSessionEvent(s, turnEvent("turn.failed", "t-new", {}));
    expect(fresh.turn).toBe("failed");
  });

  it("不带 turnId 的终态维持旧行为（即使占位已绑定）", () => {
    const s = pendingState();
    reduceSessionEvent(s, turnEvent("turn.started", "t-new", { turnId: "t-new" }));
    const result = reduceSessionEvent(s, event("turn.completed", { resultType: "success" }));
    expect(result.turn).toBe("completed");
  });

  it("占位未绑定时终态维持旧行为（事件流没有 turn.started）", () => {
    const s = pendingState();
    const result = reduceSessionEvent(s, turnEvent("turn.completed", "t-whatever", {}));
    expect(result.turn).toBe("completed");
  });

  it("占位未绑定 + 终态 turnId 等于 state.turnId：旧回合迟到的终态整条忽略", () => {
    // 时序：旧回合 turn.started（state.turnId=t-old）→ 兜底超时 → 客户端重试
    // （新占位落下，promptTurnId=undefined）→ 旧终态先到、新回合的 turn.started 未到。
    const s = pendingState();
    s.turnId = "t-old";
    s.toolNames.set("tc-prev", "Bash");
    const result = reduceSessionEvent(
      s,
      turnEvent("turn.completed", "t-old", { resultType: "cancelled" }),
    );
    expect(result).toEqual({ updates: [] });
    expect(result.turn).toBeUndefined();
    // 缓存不得被旧终态清掉、占位仍在（客户端的新 prompt 仍由它结算）。
    expect(s.toolNames.size).toBe(1);
    expect(s.promptSettle).toBeDefined();
    expect(s.promptTurnId).toBeUndefined();
  });

  it("占位未绑定 + state.turnId 与终态 turnId 不等（或缺失）：仍是旧行为（结算）", () => {
    // 事件流里没有 turn.started 时 state.turnId 恒为 undefined（不等于任何
    // turnId），无从判断归属，不得凭空丢弃终态。
    const s = pendingState();
    const unmatched = reduceSessionEvent(s, turnEvent("turn.completed", "t-unknown", {}));
    expect(unmatched.turn).toBe("completed");
    const other = pendingState();
    other.turnId = "t-other";
    expect(reduceSessionEvent(other, turnEvent("turn.completed", "t-unknown", {})).turn).toBe(
      "completed",
    );
  });

  it("没有在途占位时带 turnId 的终态不是陈旧终态（缓存照清、updates 照常产出）", () => {
    // 时序：回合 turn.started（state.turnId=t-old）→ 兜底超时清掉占位（客户端**没有**
    // 重试）→ app-server 迟到的 turn.completed{cancelled}。没有在途占位就没有可被
    // 误结算的 prompt，这条终态只剩「清缓存 + 产出 usage」的作用，不得被吞掉。
    const s = createBridgeSessionState();
    reduceSessionEvent(s, turnEvent("turn.started", "t-old", { turnId: "t-old" }));
    s.toolNames.set("tc-x", "Bash");
    const completed = reduceSessionEvent(
      s,
      turnEvent("turn.completed", "t-old", { resultType: "cancelled", tokenCount: 12 }),
    );
    expect(completed.turn).toBe("cancelled");
    expect(completed.usage?.used).toBe(12);
    expect(s.toolNames.size).toBe(0);
    // turn.failed 同理：app-server 自发回合的失败要照常变成 notice 发给客户端。
    const failed = reduceSessionEvent(
      s,
      turnEvent("turn.failed", "t-old", { error: { message: "spontaneous failure" } }),
    );
    expect(failed.turn).toBe("failed");
    expect(failed.updates[0]!.update).toMatchObject({
      sessionUpdate: "notice",
      description: "spontaneous failure",
    });
  });
});

describe("reduceSessionEvent: turn 终态清空工具调用缓存", () => {
  /** 桥按 toolCallId 的四个缓存大小（turn 结束后必须全为 0）。 */
  function cacheSizes(s: BridgeSessionState): Record<string, number> {
    return {
      toolInputs: s.toolInputs.size,
      toolNames: s.toolNames.size,
      toolDiffs: s.toolDiffs.size,
      lastProgressAt: s.lastProgressAt.size,
    };
  }

  const turnTerminal = (type: "turn.completed" | "turn.failed", resultType = "success") =>
    type === "turn.completed"
      ? event(type, { response: "", tokenCount: 0, toolCallCount: 0, duration: 0, resultType })
      : event(type, { error: { type: "model", message: "boom" }, turnPhase: "model" });

  const emptyCaches = {
    toolInputs: 0,
    toolNames: 0,
    toolDiffs: 0,
    lastProgressAt: 0,
  };

  // Edit 的 input 用绝对路径：不依赖会话 cwd 也能产出 diff 缓存。
  const EDIT_INPUT = { file_path: "/p/src/a.ts", old_string: "before", new_string: "after" };

  it("result → model.streaming → scheduled：中间态有残留，turn 结束后四个缓存全清", () => {
    const s = state();
    reduceSessionEvent(
      s,
      event("tool.updated", { kind: "result", toolCallId: "tc1", result: { output: "early" } }),
    );
    // result 的终态分支删不掉「还没写入」的条目：此时缓存为空。
    expect(cacheSizes(s)).toEqual(emptyCaches);
    reduceSessionEvent(
      s,
      event("model.streaming", {
        kind: "tool_call",
        toolCallId: "tc1",
        toolName: "Edit",
        input: EDIT_INPUT,
      }),
    );
    reduceSessionEvent(
      s,
      event("tool.updated", {
        kind: "scheduled",
        toolCallId: "tc1",
        toolName: "Edit",
        input: EDIT_INPUT,
      }),
    );
    // 中间态（turn 未结束）：晚到的创建分支重新写入了三条缓存，允许存在——
    // 它们会在 turn 终态一起清掉。
    expect(cacheSizes(s)).toEqual({
      toolInputs: 1,
      toolNames: 1,
      toolDiffs: 1,
      lastProgressAt: 0,
    });
    reduceSessionEvent(s, turnTerminal("turn.completed"));
    expect(cacheSizes(s)).toEqual(emptyCaches);
  });

  it("result → scheduled（自带 input）：turn 结束后四个缓存全清", () => {
    const s = state();
    reduceSessionEvent(
      s,
      event("tool.updated", { kind: "result", toolCallId: "tc2", result: { output: "early" } }),
    );
    reduceSessionEvent(
      s,
      event("tool.updated", {
        kind: "scheduled",
        toolCallId: "tc2",
        toolName: "Edit",
        input: EDIT_INPUT,
      }),
    );
    // 后到的 scheduled 只写 toolNames / toolDiffs（input 走 wire，不进 toolInputs）。
    expect(cacheSizes(s)).toEqual({
      toolInputs: 0,
      toolNames: 1,
      toolDiffs: 1,
      lastProgressAt: 0,
    });
    reduceSessionEvent(s, turnTerminal("turn.completed"));
    expect(cacheSizes(s)).toEqual(emptyCaches);
  });

  it("started → result → scheduled：turn 结束后四个缓存全清", () => {
    const s = state();
    reduceSessionEvent(
      s,
      event("tool.updated", { kind: "started", toolCallId: "tc3", toolName: "Bash" }),
    );
    reduceSessionEvent(
      s,
      event("tool.updated", { kind: "result", toolCallId: "tc3", result: { output: "ok" } }),
    );
    reduceSessionEvent(
      s,
      event("tool.updated", { kind: "scheduled", toolCallId: "tc3", toolName: "Bash" }),
    );
    // Bash 没有路径输入：scheduled 只重新写了工具名。
    expect(cacheSizes(s)).toEqual({
      toolInputs: 0,
      toolNames: 1,
      toolDiffs: 0,
      lastProgressAt: 0,
    });
    reduceSessionEvent(s, turnTerminal("turn.completed"));
    expect(cacheSizes(s)).toEqual(emptyCaches);
  });

  it("正常序列（含 progress 的 lastProgressAt）与 cancelled / turn.failed 终态都清空", () => {
    // success：progress 留下 lastProgressAt，result 清掉其余三条，turn 终态兜底清最后一条。
    const success = state();
    reduceSessionEvent(
      success,
      event("model.streaming", {
        kind: "tool_call",
        toolCallId: "tc4",
        toolName: "Edit",
        input: EDIT_INPUT,
      }),
    );
    reduceSessionEvent(
      success,
      event("tool.updated", { kind: "scheduled", toolCallId: "tc4", toolName: "Edit" }),
    );
    reduceSessionEvent(
      success,
      event("tool.updated", { kind: "started", toolCallId: "tc4", toolName: "Edit" }),
    );
    reduceSessionEvent(
      success,
      event("tool.updated", { kind: "progress", toolCallId: "tc4", stdoutTail: "half\n" }),
    );
    reduceSessionEvent(
      success,
      event("tool.updated", { kind: "result", toolCallId: "tc4", result: { output: "ok" } }),
    );
    expect(cacheSizes(success)).toEqual({
      toolInputs: 0,
      toolNames: 0,
      toolDiffs: 0,
      lastProgressAt: 1,
    });
    reduceSessionEvent(success, turnTerminal("turn.completed"));
    expect(cacheSizes(success)).toEqual(emptyCaches);

    // cancelled（turn.completed + resultType cancelled）：被取消的工具调用没有终态，
    // 三个缓存都还在，只能由 turn 终态清掉。
    const cancelled = state();
    reduceSessionEvent(
      cancelled,
      event("model.streaming", {
        kind: "tool_call",
        toolCallId: "tc5",
        toolName: "Edit",
        input: EDIT_INPUT,
      }),
    );
    reduceSessionEvent(
      cancelled,
      event("tool.updated", { kind: "scheduled", toolCallId: "tc5", toolName: "Edit" }),
    );
    reduceSessionEvent(
      cancelled,
      event("tool.updated", { kind: "progress", toolCallId: "tc5", stdoutTail: "x\n" }),
    );
    expect(cacheSizes(cancelled)).toEqual({
      toolInputs: 1,
      toolNames: 1,
      toolDiffs: 1,
      lastProgressAt: 1,
    });
    const cancelledTurn = reduceSessionEvent(
      cancelled,
      turnTerminal("turn.completed", "cancelled"),
    );
    expect(cancelledTurn.turn).toBe("cancelled");
    expect(cacheSizes(cancelled)).toEqual(emptyCaches);

    // turn.failed 同样是 turn 终态。
    const failed = state();
    reduceSessionEvent(
      failed,
      event("model.streaming", {
        kind: "tool_call",
        toolCallId: "tc6",
        toolName: "Edit",
        input: EDIT_INPUT,
      }),
    );
    reduceSessionEvent(
      failed,
      event("tool.updated", { kind: "scheduled", toolCallId: "tc6", toolName: "Edit" }),
    );
    expect(cacheSizes(failed)).toEqual({
      toolInputs: 1,
      toolNames: 1,
      toolDiffs: 1,
      lastProgressAt: 0,
    });
    expect(reduceSessionEvent(failed, turnTerminal("turn.failed")).turn).toBe("failed");
    expect(cacheSizes(failed)).toEqual(emptyCaches);
  });

  it("清空不改变对外产出：turn 终态的 updates 与 notice 不受影响", () => {
    const s = state();
    reduceSessionEvent(
      s,
      event("model.streaming", {
        kind: "tool_call",
        toolCallId: "tc7",
        toolName: "Edit",
        input: EDIT_INPUT,
      }),
    );
    const result = reduceSessionEvent(
      s,
      event("turn.completed", {
        response: "",
        tokenCount: 3,
        toolCallCount: 0,
        duration: 0,
        resultType: "error_max_budget",
      }),
    );
    // 清缓存是纯副作用：notice / turn / stopReason / usage 全部照旧。
    expect(updateKinds(result)).toEqual(["notice"]);
    expect(result.updates[0]!.update).toMatchObject({ title: "error_max_budget" });
    expect(result.turn).toBe("completed");
    expect(result.stopReason).toBe("end_turn");
  });
});

describe("reduceSessionEvent: 其它", () => {
  it("session.titleUpdated -> session_info_update（title 缺省不发）", () => {
    const result = reduceSessionEvent(
      state(),
      event("session.titleUpdated", { title: "New title", previousTitle: "", source: "generated" }),
    );
    expect(result.updates[0]).toEqual({
      sessionId: "sess_1",
      update: { sessionUpdate: "session_info_update", title: "New title" },
    });
    expect(reduceSessionEvent(state(), event("session.titleUpdated", {})).updates).toHaveLength(0);
  });

  it("未知 type / 缺 type 忽略，payload 非 record 安全", () => {
    expect(reduceSessionEvent(state(), event("checkpoint.created", {})).updates).toHaveLength(0);
    expect(reduceSessionEvent(state(), event(undefined, undefined)).updates).toHaveLength(0);
    expect(
      reduceSessionEvent(state(), { sessionId: "sess_1", type: "turn.started", payload: 42 })
        .updates,
    ).toHaveLength(0);
    expect(
      reduceSessionEvent(state(), { type: "tool.updated", payload: null }).updates,
    ).toHaveLength(0);
  });
});

describe("acpToolKind", () => {
  it("常见工具名投影", () => {
    expect(acpToolKind("Bash")).toBe("execute");
    expect(acpToolKind("shell")).toBe("execute");
    expect(acpToolKind("read")).toBe("read");
    expect(acpToolKind("Edit")).toBe("edit");
    expect(acpToolKind("write")).toBe("edit");
    expect(acpToolKind("grep")).toBe("search");
    expect(acpToolKind("glob")).toBe("search");
    expect(acpToolKind("webfetch")).toBe("fetch");
    expect(acpToolKind("websearch")).toBe("fetch");
    expect(acpToolKind("fetch")).toBe("fetch");
    expect(acpToolKind("todowrite")).toBe("think");
    expect(acpToolKind("todo_write")).toBe("think");
    expect(acpToolKind("task")).toBe("think");
    expect(acpToolKind("agent")).toBe("think");
  });

  it("未知工具落 other，缺省安全", () => {
    expect(acpToolKind("mystery_tool")).toBe("other");
    expect(acpToolKind(undefined)).toBe("other");
    expect(acpToolKind("")).toBe("other");
  });
});

// ===== A：斜杠命令目录 → available_commands_update（session-commands.ts） =====

describe("session-commands: buildAvailableCommandsUpdate", () => {
  it("条目映射：input 仅在有净化后非空的 inputHint 时出现；source 不透传", () => {
    expect(
      buildAvailableCommandsUpdate({
        slashCommands: [
          { name: "goal", description: "Set a goal", inputHint: "/goal <目标>", source: "builtin" },
          { name: "compact", description: "Compress", source: "builtin" },
        ],
      }),
    ).toEqual({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "goal", description: "Set a goal", input: { hint: "/goal <目标>" } },
        { name: "compact", description: "Compress" },
      ],
    });
  });

  it("空名 / 命中禁用字符（控制、格式、双向控制、空白）的 name 整条丢弃，其余保持顺序", () => {
    expect(
      buildAvailableCommandsUpdate({
        slashCommands: [
          { name: "", description: "empty" },
          { name: "  \u0007\t ", description: "controls and blanks" },
          // 剥离会造出上游不存在的名字（消费端同口径：整条丢弃，不剥除保留）。
          { name: "tab\tname", description: "tab in name" },
          { name: "com\u0007mand", description: "control in name" },
          { name: "com\u200bmand", description: "zero width in name" },
          { name: "my cmd", description: "space in name" },
          { name: "goal", description: "Set a goal" },
        ],
      }),
    ).toEqual({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "goal", description: "Set a goal" }],
    });
  });

  it("description/hint 净化为替换空格（保留 \\n \\t），非字符串字段按空处理", () => {
    expect(
      buildAvailableCommandsUpdate({
        slashCommands: [
          {
            name: "cmd",
            description: "a\u0000b\nc",
            inputHint: "/cmd\u001bx",
          },
          { name: 42, description: "no name" },
        ],
      }),
    ).toEqual({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "cmd", description: "a b\nc", input: { hint: "/cmd x" } }],
    });
  });

  it("截断：name 128 / description 512 / hint 256", () => {
    const update = buildAvailableCommandsUpdate({
      slashCommands: [
        {
          name: `n${"a".repeat(200)}`,
          description: `d${"b".repeat(600)}`,
          inputHint: `h${"c".repeat(300)}`,
        },
      ],
    });
    const commands = (update?.availableCommands ?? []) as Array<{
      name: string;
      description: string;
      input: { hint: string };
    }>;
    expect(commands).toHaveLength(1);
    const command = commands[0]!;
    expect(command.name).toBe(`n${"a".repeat(127)}`);
    expect(command.name).toHaveLength(128);
    expect(command.description).toHaveLength(512);
    expect(command.input.hint).toHaveLength(256);
  });

  it("超过 200 条截到 200 且保持顺序；非 record 条目跳过", () => {
    const entries = [
      ...Array.from({ length: 210 }, (_, index) => ({ name: `cmd${index}`, description: "x" })),
      "junk",
      42,
      null,
    ];
    const update = buildAvailableCommandsUpdate({ slashCommands: entries });
    const commands = update?.availableCommands as Array<{ name: string }>;
    expect(commands).toHaveLength(200);
    expect(commands[0]!.name).toBe("cmd0");
    expect(commands[199]!.name).toBe("cmd199");
  });

  it("slashCommands 缺失 / 非数组 → undefined（不发）；空数组 → 空目录", () => {
    expect(buildAvailableCommandsUpdate({})).toBeUndefined();
    expect(buildAvailableCommandsUpdate({ slashCommands: "nope" })).toBeUndefined();
    expect(buildAvailableCommandsUpdate(undefined)).toBeUndefined();
    expect(buildAvailableCommandsUpdate({ slashCommands: [] })).toEqual({
      sessionUpdate: "available_commands_update",
      availableCommands: [],
    });
  });
});

// ===== B：计划/待办（session-signals.ts） =====

describe("session-signals: isTodoWriteResultEvent", () => {
  it("tool.updated + kind result + toolName TodoWrite 命中", () => {
    expect(
      isTodoWriteResultEvent(
        event("tool.updated", { kind: "result", toolCallId: "t1", toolName: "TodoWrite" }),
      ),
    ).toBe(true);
  });

  it("kind / toolName / type 不符不命中（工具名大小写敏感）", () => {
    expect(
      isTodoWriteResultEvent(event("tool.updated", { kind: "scheduled", toolName: "TodoWrite" })),
    ).toBe(false);
    expect(
      isTodoWriteResultEvent(event("tool.updated", { kind: "result", toolName: "todowrite" })),
    ).toBe(false);
    expect(
      isTodoWriteResultEvent(event("tool.updated", { kind: "result", toolName: "Bash" })),
    ).toBe(false);
    expect(
      isTodoWriteResultEvent(event("model.streaming", { kind: "result", toolName: "TodoWrite" })),
    ).toBe(false);
    expect(isTodoWriteResultEvent(event("tool.updated", undefined))).toBe(false);
    expect(isTodoWriteResultEvent({ type: undefined, payload: undefined })).toBe(false);
  });
});

describe("session-signals: buildPlanUpdateFromSnapshot", () => {
  const todos = [
    { content: "a", status: "completed", priority: "high" },
    { content: "b", status: "in_progress", priority: "medium" },
    { content: "c", status: "pending", priority: "low" },
  ];

  it("todos → plan_update（items / zcode-todos / 条目按序）", () => {
    expect(buildPlanUpdateFromSnapshot({ todos })).toEqual({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: ZCODE_TODOS_PLAN_ID,
        entries: [
          { content: "a", priority: "high", status: "completed" },
          { content: "b", priority: "medium", status: "in_progress" },
          { content: "c", priority: "low", status: "pending" },
        ],
      },
    });
  });

  it("todos 空数组 → plan_removed", () => {
    expect(buildPlanUpdateFromSnapshot({ todos: [] })).toEqual({
      sessionUpdate: "plan_removed",
      planId: ZCODE_TODOS_PLAN_ID,
    });
  });

  it("todos 键缺失 / 非数组 → undefined（不发）", () => {
    expect(buildPlanUpdateFromSnapshot({})).toBeUndefined();
    expect(buildPlanUpdateFromSnapshot({ todos: "nope" })).toBeUndefined();
    expect(buildPlanUpdateFromSnapshot(undefined)).toBeUndefined();
  });

  it("脏条目（越界 status/priority、净化后空 content、非 record）过滤；todos 非空但全无效时不发", () => {
    expect(
      buildPlanUpdateFromSnapshot({
        todos: [
          { content: "ok", status: "completed", priority: "high" },
          { content: "bad status", status: "doing", priority: "high" },
          { content: "bad priority", status: "pending", priority: "urgent" },
          { content: "", status: "pending", priority: "low" },
          { content: " \u0007\t ", status: "pending", priority: "low" },
          { status: "pending", priority: "low" },
          "junk",
        ],
      }),
    ).toEqual({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: ZCODE_TODOS_PLAN_ID,
        entries: [{ content: "ok", priority: "high", status: "completed" }],
      },
    });
    // 全部无效 ≠ 用户清空计划：不发（消费端「全坏项不清空分组」同向守卫）。
    expect(
      buildPlanUpdateFromSnapshot({
        todos: [{ content: "x", status: "doing", priority: "low" }],
      }),
    ).toBeUndefined();
  });

  it("content 净化（除 \\n\\t 外控制/格式/双向控制替换为空格）并截断 500", () => {
    expect(
      buildPlanUpdateFromSnapshot({
        todos: [
          { content: "a\u0000b\nc", status: "pending", priority: "low" },
          // 零宽空格（\u200b）与软连字符（\u00ad）是 \p{Cf}：plan 与消费端
          // harnessPlan.ts 同口径剥除（命令目录的文本净化不含 \p{Cf}，两者不同）。
          { content: "zero\u200bwidth", status: "pending", priority: "low" },
          { content: "so\u00adft", status: "pending", priority: "low" },
        ],
      }),
    ).toEqual({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: ZCODE_TODOS_PLAN_ID,
        entries: [
          { content: "a b\nc", priority: "low", status: "pending" },
          { content: "zero width", priority: "low", status: "pending" },
          { content: "so ft", priority: "low", status: "pending" },
        ],
      },
    });
    const long = buildPlanUpdateFromSnapshot({
      todos: [{ content: "c".repeat(600), status: "pending", priority: "low" }],
    });
    const entries = ((long?.plan as { entries: Array<{ content: string }> } | undefined)?.entries ??
      []) as Array<{ content: string }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.content).toHaveLength(500);
  });
});

describe("session-signals: plan 同步控制器（尾沿去抖 / 单在途 / flush）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  interface ControllerHarness {
    reads: string[];
    sent: Array<{ sessionId: string; update: Record<string, unknown> }>;
    logs: string[];
    /** gateRead 场景释放挂起读取的句柄（未 gate 时为 undefined）。 */
    releaseRead: (() => void) | undefined;
    controller: ReturnType<typeof createPlanSyncController>;
  }

  function setupController(
    options: {
      snapshot?: unknown;
      readError?: Error;
      gateRead?: boolean;
      debounceMs?: number;
    } = {},
  ): ControllerHarness {
    const reads: string[] = [];
    const sent: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
    const logs: string[] = [];
    let releaseRead: (() => void) | undefined;
    let gated = false;
    const deps: PlanSyncControllerOptions = {
      readSnapshot: (sessionId) => {
        reads.push(sessionId);
        if (options.readError) return Promise.reject(options.readError);
        if (options.gateRead && !gated) {
          // 只 gate 首次读取；续期后的第二次读取直接返回，避免悬挂。
          gated = true;
          return new Promise((resolve) => {
            releaseRead = () => resolve(options.snapshot);
          });
        }
        return Promise.resolve(options.snapshot);
      },
      sendUpdate: (sessionId, update) => {
        sent.push({ sessionId, update });
      },
      log: (message) => {
        logs.push(message);
      },
      ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}),
    };
    return {
      reads,
      sent,
      logs,
      releaseRead: () => releaseRead?.(),
      controller: createPlanSyncController(deps),
    };
  }

  it("单次 schedule：去抖窗口后拉取一次并发送 plan_update", async () => {
    vi.useFakeTimers();
    const h = setupController({
      snapshot: {
        todos: [{ content: "a", status: "in_progress", priority: "high" }],
      },
    });
    h.controller.schedule("s1");
    expect(h.reads).toHaveLength(0);
    expect(h.controller.hasPendingWork("s1")).toBe(true);
    await vi.advanceTimersByTimeAsync(PLAN_SYNC_DEBOUNCE_MS);
    expect(h.reads).toEqual(["s1"]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.update).toMatchObject({ sessionUpdate: "plan_update" });
    expect(h.controller.hasPendingWork("s1")).toBe(false);
  });

  it("连续三次 schedule 合并为一次读取（尾沿去抖）", async () => {
    vi.useFakeTimers();
    const h = setupController({ snapshot: { todos: [] } });
    h.controller.schedule("s1");
    await vi.advanceTimersByTimeAsync(50);
    h.controller.schedule("s1");
    await vi.advanceTimersByTimeAsync(50);
    h.controller.schedule("s1");
    expect(h.reads).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(PLAN_SYNC_DEBOUNCE_MS);
    expect(h.reads).toEqual(["s1"]);
    expect(h.sent).toEqual([
      { sessionId: "s1", update: { sessionUpdate: "plan_removed", planId: ZCODE_TODOS_PLAN_ID } },
    ]);
  });

  it("在途读取期间的触发不并发拉取，读取完成后按去抖窗口续期一次", async () => {
    vi.useFakeTimers();
    const h = setupController({ snapshot: { todos: [] }, gateRead: true });
    h.controller.schedule("s1");
    await vi.advanceTimersByTimeAsync(PLAN_SYNC_DEBOUNCE_MS);
    expect(h.reads).toEqual(["s1"]);
    h.controller.schedule("s1");
    h.controller.schedule("s1");
    expect(h.reads).toHaveLength(1);
    expect(h.controller.hasPendingWork("s1")).toBe(true);
    // 释放在途读取 → 续期 timer 走完后再拉一次（requeued 只保留一个后续读取）。
    h.releaseRead();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(PLAN_SYNC_DEBOUNCE_MS);
    expect(h.reads).toEqual(["s1", "s1"]);
    expect(h.controller.hasPendingWork("s1")).toBe(false);
  });

  it("读取失败只记日志不抛出，后续触发可重试", async () => {
    vi.useFakeTimers();
    const h = setupController({ readError: new Error("read failed") });
    h.controller.schedule("s1");
    await vi.advanceTimersByTimeAsync(PLAN_SYNC_DEBOUNCE_MS);
    expect(h.reads).toEqual(["s1"]);
    expect(h.sent).toHaveLength(0);
    expect(h.controller.hasPendingWork("s1")).toBe(false);
    expect(h.logs[0]).toContain("plan sync read failed");
    h.controller.schedule("s1");
    await vi.advanceTimersByTimeAsync(PLAN_SYNC_DEBOUNCE_MS);
    expect(h.reads).toEqual(["s1", "s1"]);
  });

  it("flush 把挂起的去抖立即执行并等待完成（plan 通知不晚于终态）", async () => {
    vi.useFakeTimers();
    const h = setupController({ snapshot: { todos: [] } });
    h.controller.schedule("s1");
    await h.controller.flush("s1");
    expect(h.reads).toEqual(["s1"]);
    expect(h.sent).toHaveLength(1);
    expect(h.controller.hasPendingWork("s1")).toBe(false);
  });

  it("flush 无挂起时直接返回；forget 后不再拉取；未知会话无挂起", async () => {
    vi.useFakeTimers();
    const h = setupController({ snapshot: { todos: [] } });
    expect(h.controller.hasPendingWork("s2")).toBe(false);
    await h.controller.flush("s2");
    expect(h.reads).toEqual([]);
    h.controller.schedule("s1");
    h.controller.forget("s1");
    expect(h.controller.hasPendingWork("s1")).toBe(false);
    await vi.advanceTimersByTimeAsync(PLAN_SYNC_DEBOUNCE_MS + 100);
    expect(h.reads).toEqual([]);
    expect(h.sent).toHaveLength(0);
    h.controller.forgetAll();
  });
});

// ===== C / D：session.updated 的字段判别 =====

// 形状对齐 core/subagent/runner.ts 的 SubagentSpawned / SubagentStopped payload。
const SUBAGENT_SPAWN_PAYLOAD = {
  agentId: "agent-1",
  taskId: "agent-1",
  executionId: "exec-1",
  agentType: "explore",
  childSessionId: "sess_child_1",
  description: "Explore the repo",
  prompt: "find entrypoints",
  parentToolCallId: "tc-agent-1",
  status: "running",
  allowedTools: ["Read", "Grep"],
  model: "prov/m1",
};
const SUBAGENT_STOP_PAYLOAD = {
  agentId: "agent-1",
  executionId: "exec-1",
  agentType: "explore",
  childSessionId: "sess_child_1",
  parentToolCallId: "tc-agent-1",
  status: "completed",
  totalDurationMs: 1200,
  totalToolUseCount: 3,
  totalTokens: 400,
};
// 形状对齐 contracts/events/session.events.ts BackgroundTaskPayloadBase：同形反例
// （带 taskId/status/childSessionId/description，从不带 agentId / operationId）。
const BACKGROUND_TASK_PAYLOAD = {
  taskId: "bt-1",
  toolCallId: "tc-bt",
  toolName: "Bash",
  taskKind: "bash",
  childSessionId: "sess_bg_child",
  description: "long running",
  status: "running",
  command: "sleep 100",
};
// 形状对齐 contracts/compact compactTimelinePayloadInputSchema（strict）。
const COMPACT_STARTED_PAYLOAD = {
  operationId: "op-1",
  messageId: "m-1",
  status: "started",
  trigger: "manual",
  phase: "standalone_turn",
  display: "separator",
  preCompactTokenCount: 90000,
};
const COMPACT_COMPLETED_PAYLOAD = {
  operationId: "op-1",
  messageId: "m-2",
  status: "completed",
  trigger: "manual",
  display: "separator",
  boundaryId: "b1",
  replace: true,
  postCompactTokenCount: 42000,
};

describe("session-signals: matchSubagentSignal（C 判别与 state 映射）", () => {
  it("Spawned payload → sessionId + title/description + state running", () => {
    expect(matchSubagentSignal(SUBAGENT_SPAWN_PAYLOAD)).toEqual({
      sessionId: "sess_child_1",
      title: "Explore the repo",
      description: "Explore the repo",
      state: { state: "running" },
    });
  });

  it("Stopped(completed) → state idle/end_turn（无 title/description 字段）", () => {
    expect(matchSubagentSignal(SUBAGENT_STOP_PAYLOAD)).toEqual({
      sessionId: "sess_child_1",
      state: { state: "idle", stopReason: "end_turn" },
    });
  });

  it("failed 终态 → state idle/error，error.code 为 JSON-RPC 服务器错误段且带原始 status", () => {
    expect(
      matchSubagentSignal({ ...SUBAGENT_STOP_PAYLOAD, status: "failed", error: "boom" }),
    ).toEqual({
      sessionId: "sess_child_1",
      state: {
        state: "idle",
        stopReason: "error",
        error: { code: -32000, message: "boom", data: { status: "failed" } },
      },
    });
  });

  it("其它 status（被停止等防御分支）→ state idle/cancelled；最小合法 payload 也命中", () => {
    expect(matchSubagentSignal({ ...SUBAGENT_STOP_PAYLOAD, status: "stopped" })).toEqual({
      sessionId: "sess_child_1",
      state: { state: "idle", stopReason: "cancelled" },
    });
    expect(matchSubagentSignal({ agentId: "a", childSessionId: "c", status: "running" })).toEqual({
      sessionId: "c",
      state: { state: "running" },
    });
  });

  it("title/description 取自 description，净化截断（128 / 512）", () => {
    const signal = matchSubagentSignal({
      ...SUBAGENT_SPAWN_PAYLOAD,
      description: `d${"e".repeat(600)}`,
    });
    expect(signal?.title).toHaveLength(128);
    expect(signal?.description).toHaveLength(512);
    const sanitized = matchSubagentSignal({
      ...SUBAGENT_SPAWN_PAYLOAD,
      description: "a\u0000b\nc",
    });
    expect(sanitized?.title).toBe("a b\nc");
    expect(sanitized?.description).toBe("a b\nc");
  });

  it("BackgroundTask 同形事件（含 taskKind subagent）不命中", () => {
    expect(matchSubagentSignal(BACKGROUND_TASK_PAYLOAD)).toBeUndefined();
    expect(
      matchSubagentSignal({ ...BACKGROUND_TASK_PAYLOAD, taskKind: "subagent", status: "failed" }),
    ).toBeUndefined();
  });

  it("压缩 payload / 缺关键字段不命中", () => {
    expect(matchSubagentSignal(COMPACT_STARTED_PAYLOAD)).toBeUndefined();
    expect(matchSubagentSignal({ status: "running" })).toBeUndefined();
    expect(matchSubagentSignal({ agentId: "a", status: "running" })).toBeUndefined();
    expect(matchSubagentSignal({ agentId: "a", childSessionId: "c" })).toBeUndefined();
    expect(
      matchSubagentSignal({ agentId: "", childSessionId: "c", status: "running" }),
    ).toBeUndefined();
  });
});

describe("session-signals: matchCompactionSignal（D 判别与状态映射）", () => {
  it("started/retrying → in_progress；completed/failed 原值", () => {
    expect(matchCompactionSignal(COMPACT_STARTED_PAYLOAD)).toEqual({
      compactionId: "op-1",
      status: "in_progress",
    });
    expect(matchCompactionSignal(COMPACT_COMPLETED_PAYLOAD)).toEqual({
      compactionId: "op-1",
      status: "completed",
    });
    expect(
      matchCompactionSignal({ ...COMPACT_STARTED_PAYLOAD, messageId: "m-3", status: "retrying" }),
    ).toEqual({ compactionId: "op-1", status: "in_progress" });
    expect(
      matchCompactionSignal({ ...COMPACT_STARTED_PAYLOAD, messageId: "m-4", status: "failed" }),
    ).toEqual({ compactionId: "op-1", status: "failed" });
  });

  it("skipped/interrupted → cancelled（无产出的中止）", () => {
    expect(
      matchCompactionSignal({ ...COMPACT_STARTED_PAYLOAD, messageId: "m-5", status: "skipped" }),
    ).toEqual({ compactionId: "op-1", status: "cancelled" });
    expect(
      matchCompactionSignal({
        ...COMPACT_STARTED_PAYLOAD,
        messageId: "m-6",
        status: "interrupted",
      }),
    ).toEqual({ compactionId: "op-1", status: "cancelled" });
  });

  it("子智能体 payload 优先归 C（D 不命中）", () => {
    expect(matchCompactionSignal(SUBAGENT_SPAWN_PAYLOAD)).toBeUndefined();
    expect(matchCompactionSignal(SUBAGENT_STOP_PAYLOAD)).toBeUndefined();
  });

  it("BackgroundTask / 越界 status / 缺 operationId 不命中", () => {
    expect(matchCompactionSignal(BACKGROUND_TASK_PAYLOAD)).toBeUndefined();
    expect(
      matchCompactionSignal({ ...COMPACT_STARTED_PAYLOAD, status: "running" }),
    ).toBeUndefined();
    expect(matchCompactionSignal({ messageId: "m-1", status: "started" })).toBeUndefined();
    expect(matchCompactionSignal({ operationId: "op-1", status: 42 })).toBeUndefined();
  });
});

describe("reduceSessionEvent: session.updated（C/D 折叠）", () => {
  it("Spawned / Stopped → 两条 subagent_update（state 随生命周期投影）", () => {
    const s = state();
    const spawned = reduceSessionEvent(s, event("session.updated", SUBAGENT_SPAWN_PAYLOAD));
    expect(spawned.updates).toEqual([
      {
        sessionId: "sess_1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "sess_child_1",
          title: "Explore the repo",
          description: "Explore the repo",
          state: { state: "running" },
        },
      },
    ]);
    const stopped = reduceSessionEvent(s, event("session.updated", SUBAGENT_STOP_PAYLOAD));
    expect(stopped.updates).toEqual([
      {
        sessionId: "sess_1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "sess_child_1",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    ]);
  });

  it("压缩 started / completed → 两条 compaction_update（in_progress → completed）", () => {
    const s = state();
    expect(
      reduceSessionEvent(s, event("session.updated", COMPACT_STARTED_PAYLOAD)).updates,
    ).toEqual([
      {
        sessionId: "sess_1",
        update: { sessionUpdate: "compaction_update", compactionId: "op-1", status: "in_progress" },
      },
    ]);
    expect(
      reduceSessionEvent(s, event("session.updated", COMPACT_COMPLETED_PAYLOAD)).updates,
    ).toEqual([
      {
        sessionId: "sess_1",
        update: { sessionUpdate: "compaction_update", compactionId: "op-1", status: "completed" },
      },
    ]);
  });

  it("BackgroundTask 同形事件不产生任何更新", () => {
    const result = reduceSessionEvent(state(), event("session.updated", BACKGROUND_TASK_PAYLOAD));
    expect(result.updates).toHaveLength(0);
    expect(
      reduceSessionEvent(state(), event("session.updated", { status: "running", taskId: "x" }))
        .updates,
    ).toHaveLength(0);
  });

  it("payload 非 record 安全", () => {
    expect(
      reduceSessionEvent(state(), { sessionId: "sess_1", type: "session.updated", payload: 42 })
        .updates,
    ).toHaveLength(0);
  });
});
