// harness 会话投影单测：ACP session/update → V4 delta 映射逐条断言。
// 每一步都对产出的 delta 做 conversationDeltaSchema 校验、对快照做
// conversationSnapshotSchema 校验（投影本身 commit 也校验——这里是双保险），并断言
// seq 单调、revision 只在状态变化时递增、rowId 单调不复用。
// 行必须挂在 turn 上（rowBaseFields.turnId 必填），所以涉及行的用例都先 beginTurn。
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { ConversationDelta, ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  conversationDeltaSchema,
  conversationSnapshotSchema,
} from "@zcode/shared/zcode-protocol-v4";
import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { createHarnessSessionStore } from "../../src/agent-harness/sessionStore.js";
import {
  createHarnessSessionProjection,
  type HarnessSessionProjection,
} from "../../src/agent-harness/sessionProjection.js";

function assertSnapshotValid(snapshot: ConversationSnapshot): void {
  const parsed = conversationSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) throw new Error(`snapshot invalid: ${parsed.error.message}`);
}

function assertDeltasValid(deltas: readonly ConversationDelta[]): void {
  for (const delta of deltas) {
    const parsed = conversationDeltaSchema.safeParse(delta);
    if (!parsed.success) throw new Error(`delta invalid: ${parsed.error.message}`);
  }
}

interface Fixture {
  projection: HarnessSessionProjection;
  committed: ConversationDelta[];
  step(fn: (projection: HarnessSessionProjection) => void): ConversationDelta[];
  lastSnapshot(): ConversationSnapshot;
}

let fixture: Fixture;

beforeEach(() => {
  let clock = 1_000_000;
  const committed: ConversationDelta[] = [];
  const projection = createHarnessSessionProjection({
    sessionId: "sess_test",
    logEpoch: "test-epoch",
    now: () => {
      clock += 1;
      return clock;
    },
    callbacks: { onCommit: (deltas) => committed.push(...deltas) },
  });
  fixture = {
    projection,
    committed,
    step(fn) {
      const seqBefore = projection.getSnapshot().seq;
      fn(projection);
      const deltas = projection.takeDeltas();
      const snapshot = projection.getSnapshot();
      assertDeltasValid(deltas);
      assertSnapshotValid(snapshot);
      // seq 每条 delta 恰好 +1（被忽略的 update 产生 0 条 delta，seq 不动）。
      expect(snapshot.seq).toBe(seqBefore + deltas.length);
      return deltas;
    },
    lastSnapshot: () => projection.getSnapshot(),
  };
});

function update(sessionUpdate: unknown): SessionUpdate {
  return sessionUpdate as SessionUpdate;
}

/** 借助一个一次性投影把 ACP update 折成 delta（迟到 chunk 用例用）。 */
function commitOf(updateValue: SessionUpdate): ConversationDelta[] {
  const out: ConversationDelta[] = [];
  const p = createHarnessSessionProjection({
    sessionId: "sess_helper",
    callbacks: { onCommit: (deltas) => out.push(...deltas) },
  });
  p.beginTurn({ text: "seed", commandId: "cmd_seed", clientId: "client_seed" });
  p.applyAcpUpdate(updateValue);
  // 只取 chunk 产生的 row.delta（beginTurn 的状态 delta 与 appended 都不进重放）。
  return p.takeDeltas().filter((delta) => delta.op === "row.delta");
}

function beginTurn(p: HarnessSessionProjection): void {
  p.beginTurn({ text: "hi", commandId: "cmd_1", clientId: "client_1" });
}

describe("factory snapshot", () => {
  it("快照 schema 通过且初值符合约定", () => {
    const snapshot = fixture.lastSnapshot();
    assertSnapshotValid(snapshot);
    expect(snapshot.protocolVersion).toBe(1);
    expect(snapshot.sessionId).toBe("sess_test");
    expect(snapshot.logEpoch).toBe("test-epoch");
    expect(snapshot.seq).toBe(0);
    expect(snapshot.revision).toBe(0);
    expect(snapshot.control.phase).toBe("draft");
    expect(snapshot.control.stopState).toBe("idle");
    expect(snapshot.control.stopTargetKind).toBe("unknown");
    expect(snapshot.inputRouting.mode).toBe("startNow");
    expect(snapshot.config.provider).toBe("harness");
    expect(snapshot.config.model).toBe("harness");
    expect(snapshot.config.thought).toBe("");
    expect(snapshot.config.followupMode).toBe("queue");
    expect(snapshot.config.mode).toBe("build");
    expect(snapshot.usage).toEqual({
      contextWindow: null,
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    expect(snapshot.queue).toEqual({ items: [], autoDrain: true });
    expect(snapshot.rows).toEqual({ window: [], totalCount: 0, firstRowId: null });
    expect(snapshot.pendingInteractions).toEqual([]);
    expect(snapshot.goal).toBeNull();
    expect(snapshot.plan).toBeNull();
    expect(snapshot.modelTransition).toBeNull();
  });
});

describe("text/thought chunk 投影", () => {
  it("首个 message chunk 开 assistantText streaming 行并 append；后续 chunk 只 delta", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "你" },
        }),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "好" },
        }),
      ),
    );
    const { rows } = fixture.lastSnapshot();
    expect(rows.window).toHaveLength(3);
    const row = rows.window[2];
    expect(row).toMatchObject({ kind: "assistantText", text: "你好", state: "streaming" });
    // beginTurn 3 条（turnHeader/userInput/control）+ chunk 3 条（appended/delta/delta）。
    const committed = fixture.committed;
    expect(committed).toHaveLength(6);
    expect(committed[0]?.op).toBe("row.appended");
    expect(committed[1]?.op).toBe("row.appended");
    expect(committed[2]?.op).toBe("state.updated");
    expect(committed[3]?.op).toBe("row.appended");
    expect(committed[4]?.op).toBe("row.delta");
    expect(committed[5]?.op).toBe("row.delta");
  });

  it("text → thought → text 交替：旧行关闭为 complete，产生多条行", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "a" },
        }),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "想" },
        }),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "b" },
        }),
      ),
    );
    const { window } = fixture.lastSnapshot().rows;
    expect(window.map((row) => row.kind)).toEqual([
      "turnHeader",
      "userInput",
      "assistantText",
      "reasoning",
      "assistantText",
    ]);
    expect(window[2]).toMatchObject({ kind: "assistantText", text: "a", state: "complete" });
    expect(window[3]).toMatchObject({ kind: "reasoning", text: "想", state: "complete" });
    expect(window[4]).toMatchObject({ kind: "assistantText", text: "b", state: "streaming" });
    // rowId 单调不复用。
    const rowIds = window.map((row) => row.rowId);
    expect(new Set(rowIds).size).toBe(rowIds.length);
    expect([...rowIds].sort((a, b) => a - b)).toEqual(rowIds);
  });

  it("turn 未开始时收到 chunk 忽略（不开行）", () => {
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "孤儿" },
        }),
      ),
    );
    expect(fixture.lastSnapshot().rows.window).toHaveLength(0);
  });
});

describe("beginTurn / endTurn", () => {
  it("beginTurn 产 turnHeader+userInput 行与 running 状态；availability 收紧；revision 递增", () => {
    const deltas = fixture.step((p) =>
      p.beginTurn({ text: "hi", commandId: "cmd_1", clientId: "client_1", inputOrigin: "desktop" }),
    );
    const snapshot = fixture.lastSnapshot();
    const kinds = snapshot.rows.window.map((row) => row.kind);
    expect(kinds).toEqual(["turnHeader", "userInput"]);
    const header = snapshot.rows.window[0];
    const input = snapshot.rows.window[1];
    expect(header).toMatchObject({
      kind: "turnHeader",
      origin: "userInput",
      executionKind: "agent",
      state: "running",
      sourceCommandId: "cmd_1",
    });
    expect(input).toMatchObject({
      kind: "userInput",
      text: "hi",
      origin: "realUser",
      sourceCommandId: "cmd_1",
      clientId: "client_1",
      inputOrigin: "desktop",
    });
    expect(snapshot.control).toMatchObject({
      phase: "running",
      canStop: true,
      stopState: "stoppable",
      stopTargetKind: "assistant",
    });
    expect(snapshot.control.activeWorks).toEqual([
      expect.objectContaining({ kind: "primaryTurn", sourceCommandId: "cmd_1" }),
    ]);
    expect(snapshot.availability.fork).toEqual({
      allowed: false,
      reasonCode: "fault.command.harnessUnsupported",
    });
    expect(snapshot.availability.setFollowupMode).toEqual({ allowed: true });
    // M3：running 期 inputRouting 用 reject（ConversationComposer.tsx:1459 只对 reject 禁用发送）。
    expect(snapshot.inputRouting).toEqual({
      mode: "reject",
      reasonCode: "fault.command.turnInProgress",
    });
    // revision 只在 state.updated 提交里递增（行追加不递增）。
    const revisionDeltas = deltas.filter(
      (delta) => delta.op === "state.updated" && delta.patch.revision !== undefined,
    );
    expect(revisionDeltas).toHaveLength(1);
    expect(snapshot.revision).toBe(1);
  });

  it("可用性不随相位变化：工厂（draft）快照与 running 期是同一份，文件撤销显式拒绝", () => {
    const before = fixture.lastSnapshot();
    expect(before.control.phase).toBe("draft");
    const unsupported = {
      fork: { allowed: false },
      compact: { allowed: false },
      switchModelConfig: { allowed: false },
      queueEdit: { allowed: false },
      sendQueuedNow: { allowed: false },
      pauseGoal: { allowed: false },
      resumeGoal: { allowed: false },
      rewindFiles: { allowed: false },
    };
    // 界面在 draft/idle 也会显示 fork、压缩、撤销入口：从未对话过的 harness 会话同样要禁用。
    expect(before.availability).toMatchObject(unsupported);
    expect(before.availability.setFollowupMode).toEqual({ allowed: true });
    fixture.step((p) =>
      p.beginTurn({ text: "hi", commandId: "cmd_1", clientId: "client_1", inputOrigin: "desktop" }),
    );
    expect(fixture.lastSnapshot().availability).toEqual(before.availability);
  });

  it("endTurn(end_turn)：行收尾 + phase completedSuccess + revision 递增", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "想" },
        }),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "List files",
          status: "pending",
          rawInput: { dir: "." },
        }),
      ),
    );
    const deltas = fixture.step((p) => p.endTurn({ stopReason: "end_turn" }));
    const snapshot = fixture.lastSnapshot();
    const rows = snapshot.rows.window;
    expect(rows.map((row) => row.kind)).toEqual([
      "turnHeader",
      "userInput",
      "reasoning",
      "toolCall",
    ]);
    expect(rows[0]).toMatchObject({ kind: "turnHeader", state: "completedSuccess" });
    expect(rows[2]).toMatchObject({ kind: "reasoning", state: "complete" });
    expect(rows[3]).toMatchObject({ kind: "toolCall", status: "success" });
    const toolRow = rows[3];
    expect(toolRow && toolRow.kind === "toolCall" ? toolRow.endedAt : undefined).toBeDefined();
    expect(snapshot.control.phase).toBe("completedSuccess");
    expect(snapshot.control.sessionEnded).toBe(true);
    expect(snapshot.control.canStop).toBe(false);
    expect(snapshot.control.stopState).toBe("idle");
    expect(snapshot.control.activeWorks).toEqual([]);
    expect(snapshot.control.lastError).toBeNull();
    expect(snapshot.revision).toBeGreaterThanOrEqual(2);
    // M3：turn 结束恢复 startNow（completed 后 composer 恢复可发送）。
    expect(snapshot.inputRouting).toEqual({ mode: "startNow" });
    expect(deltas.every((delta) => delta.op !== "row.delta")).toBe(true);
  });

  it("endTurn(cancelled)：phase completedInterrupted；running toolCall 置 cancelled", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "List files",
          status: "pending",
          rawInput: {},
        }),
      ),
    );
    fixture.step((p) => p.endTurn({ stopReason: "cancelled" }));
    const snapshot = fixture.lastSnapshot();
    expect(snapshot.control.phase).toBe("completedInterrupted");
    expect(snapshot.rows.window[2]).toMatchObject({ kind: "toolCall", status: "cancelled" });
    expect(snapshot.rows.window[0]).toMatchObject({ state: "completedInterrupted" });
    expect(snapshot.control.lastError).toBeNull();
  });

  it("endTurn(error)：phase error + lastError（sessionEnded=false）", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.endTurn({ error: { code: "fault.harness.exited", message: "harness exited" } }),
    );
    const snapshot = fixture.lastSnapshot();
    expect(snapshot.control.phase).toBe("error");
    expect(snapshot.control.sessionEnded).toBe(false);
    expect(snapshot.control.lastError).toMatchObject({
      code: "fault.harness.exited",
      message: "harness exited",
      recoverable: true,
      source: "runtime",
    });
    expect(snapshot.rows.window[0]).toMatchObject({ state: "failed" });
  });

  it("endTurn(max_tokens)：completedSuccess + 信息性 lastError", () => {
    fixture.step(beginTurn);
    fixture.step((p) => p.endTurn({ stopReason: "max_tokens" }));
    const snapshot = fixture.lastSnapshot();
    expect(snapshot.control.phase).toBe("completedSuccess");
    expect(snapshot.control.lastError).toMatchObject({
      code: "harness.maxTokens",
      recoverable: true,
    });
  });
});

describe("tool_call / tool_call_update 投影", () => {
  it("tool_call 开行；重复 tool_call 用 upserted；终态填 endedAt", () => {
    fixture.step(beginTurn);
    const first = fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "List files",
          kind: "execute",
          status: "pending",
          rawInput: { dir: "." },
        }),
      ),
    );
    expect(first.map((delta) => delta.op)).toEqual(["row.appended"]);
    const second = fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "List files",
          status: "in_progress",
        }),
      ),
    );
    expect(second.map((delta) => delta.op)).toEqual(["row.upserted"]);
    const snapshot = fixture.lastSnapshot();
    expect(snapshot.rows.window).toHaveLength(3);
    expect(snapshot.rows.window[2]).toMatchObject({
      kind: "toolCall",
      toolCallId: "tc1",
      toolName: "List files",
      status: "running",
      input: { dir: "." },
    });
  });

  it("tool_call_update：status 终态 + content 文本进 output.text", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "List files",
          status: "pending",
          rawInput: { dir: "." },
        }),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc1",
          status: "in_progress",
        }),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "a.txt\nb.txt" } }],
        }),
      ),
    );
    const row = fixture.lastSnapshot().rows.window[2];
    expect(row).toMatchObject({
      kind: "toolCall",
      status: "success",
      output: { text: "a.txt\nb.txt" },
      // tool_call_update 不带 title（真实 harness 的常态）：显示名保留首次 tool_call 的 title。
      toolName: "List files",
    });
  });

  it("tool_call_update rawOutput 落 output.text；failed 时 error 带内容文本", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc2",
          title: "Run",
          status: "pending",
          rawInput: {},
        }),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc2",
          status: "failed",
          rawOutput: { stderr: "boom" },
          content: [{ type: "content", content: { type: "text", text: "boom happened" } }],
        }),
      ),
    );
    const row = fixture.lastSnapshot().rows.window[2];
    expect(row).toMatchObject({
      kind: "toolCall",
      status: "error",
      error: { code: "tool_failed", message: "boom happened" },
    });
    const outputText = row && row.kind === "toolCall" ? row.output?.text : undefined;
    expect(outputText).toContain("stderr");
    expect(outputText).toContain("boom happened");
  });

  it("未知 toolCallId 的 update 忽略", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "ghost",
          status: "completed",
        }),
      ),
    );
    expect(fixture.lastSnapshot().rows.window).toHaveLength(2); // turnHeader + userInput
  });

  it("超大 rawInput 截断并加标记", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_big",
          title: "Big",
          status: "pending",
          rawInput: { blob: "x".repeat(20 * 1024) },
        }),
      ),
    );
    const row = fixture.lastSnapshot().rows.window[2];
    const inputText = row && row.kind === "toolCall" ? row.inputText : "";
    expect(inputText.length).toBeLessThan(17 * 1024);
    expect(inputText).toContain("[truncated");
  });
});

describe("状态类 update", () => {
  it("usage_update：contextWindow 更新、cumulative 保持、revision 递增", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "usage_update", used: 1200, size: 200000 })),
    );
    const snapshot = fixture.lastSnapshot();
    expect(snapshot.usage.contextWindow).toEqual({
      usedTokens: 1200,
      maxTokens: 200000,
      autoCompactThresholdTokens: null,
    });
    expect(snapshot.usage.cumulative).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(snapshot.revision).toBeGreaterThanOrEqual(2);
  });

  it("模型名进快照：setModelName 写 config.model；config_option_update 只同步模型类，之后的回复行带新模型", () => {
    fixture.step(beginTurn);
    expect(fixture.lastSnapshot().config.model).toBe("harness"); // 工厂占位
    fixture.step((p) => p.setModelName("echo-default"));
    expect(fixture.lastSnapshot().config.model).toBe("echo-default");
    // 真实 harness 在会话创建后会发配置变更通知：非模型类不改 config.model。
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "config_option_update",
          configOptions: [{ id: "mode", category: "mode", type: "select", currentValue: "plan" }],
        }),
      ),
    );
    expect(fixture.lastSnapshot().config.model).toBe("echo-default");
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "config_option_update",
          configOptions: [
            { id: "model", category: "model", type: "select", currentValue: "claude-2" },
          ],
        }),
      ),
    );
    expect(fixture.lastSnapshot().config.model).toBe("claude-2");
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }),
      ),
    );
    const row = fixture.lastSnapshot().rows.window.find((item) => item.kind === "assistantText");
    expect(row).toMatchObject({ model: "claude-2" });
  });

  it("session_info_update 非空 title → meta generated", () => {
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "session_info_update", title: "测试标题" })),
    );
    expect(fixture.lastSnapshot().meta).toEqual({ title: "测试标题", titleSource: "generated" });
    // 无 title 的 update 被忽略（0 delta，meta 不变）。
    fixture.step((p) => p.applyAcpUpdate(update({ sessionUpdate: "session_info_update" })));
    expect(fixture.lastSnapshot().meta.title).toBe("测试标题");
  });

  it("current_mode_update → config.mode 整键替换", () => {
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "current_mode_update", currentModeId: "plan" })),
    );
    const config = fixture.lastSnapshot().config;
    expect(config.mode).toBe("plan");
    expect(config.provider).toBe("harness");
    expect(config.followupMode).toBe("queue");
  });

  it("未知 sessionUpdate 忽略且不抛错", () => {
    fixture.step((p) => p.applyAcpUpdate(update({ sessionUpdate: "plan", entries: [] })));
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({ sessionUpdate: "notice", severity: "info", content: { type: "text", text: "x" } }),
      ),
    );
    fixture.step((p) => p.applyAcpUpdate(update({ sessionUpdate: "from_the_future" })));
    expect(fixture.lastSnapshot().rows.window).toHaveLength(0);
  });
});

describe("权限交互", () => {
  it("openPermissionInteraction：行 pendingApproval + pendingInteractions + closeInteraction 回 running", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_perm",
          title: "Dangerous tool",
          status: "pending",
          rawInput: { cmd: "rm" },
        }),
      ),
    );
    let anchor: number | null = null;
    fixture.step((p) => {
      anchor = p.openPermissionInteraction({
        interactionId: "ix_1",
        toolCall: { toolCallId: "tc_perm", title: "Dangerous tool", rawInput: { cmd: "rm" } },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      });
    });
    expect(anchor).toBe(fixture.lastSnapshot().rows.window[2]?.rowId);
    const snapshot = fixture.lastSnapshot();
    expect(snapshot.rows.window[2]).toMatchObject({
      status: "pendingApproval",
      approvalInteractionId: "ix_1",
    });
    expect(snapshot.pendingInteractions).toHaveLength(1);
    const interaction = snapshot.pendingInteractions[0];
    expect(interaction).toMatchObject({
      interactionId: "ix_1",
      kind: "permission",
      payload: {
        kind: "permission",
        toolCallId: "tc_perm",
        toolName: "Dangerous tool",
        detail: { cmd: "rm" },
      },
    });
    const options =
      interaction && interaction.kind === "permission" ? interaction.payload.options : [];
    expect(options).toEqual([
      { optionId: "allow_once", label: "Allow once", kind: "allowOnce" },
      { optionId: "reject_once", label: "Reject once", kind: "deny" },
    ]);
    fixture.step((p) => p.closeInteraction("ix_1"));
    const after = fixture.lastSnapshot();
    expect(after.pendingInteractions).toHaveLength(0);
    expect(after.rows.window[2]).toMatchObject({ status: "running" });
    const rowAfter = after.rows.window[2];
    expect(
      rowAfter && rowAfter.kind === "toolCall" ? rowAfter.approvalInteractionId : undefined,
    ).toBeUndefined();
  });

  it("closeInteraction 保留终态行状态", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_done",
          title: "Done",
          status: "completed",
          rawInput: {},
        }),
      ),
    );
    fixture.step((p) =>
      p.openPermissionInteraction({
        interactionId: "ix_2",
        toolCall: { toolCallId: "tc_done", title: "Done" },
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
      }),
    );
    fixture.step((p) => p.closeInteraction("ix_2"));
    expect(fixture.lastSnapshot().rows.window[2]).toMatchObject({ status: "success" });
  });
});

describe("用户输入交互", () => {
  it("openUserInputInteraction：enum 属性映射 options；answer 折回 content 键", () => {
    fixture.step((p) =>
      p.openUserInputInteraction({
        interactionId: "ix_ask",
        request: {
          message: "请选择一个颜色",
          requestedSchema: {
            type: "object",
            properties: {
              q0: { type: "string", description: "选一个颜色", enum: ["red", "green"] },
            },
            required: ["q0"],
          },
        },
      }),
    );
    const interaction = fixture.lastSnapshot().pendingInteractions[0];
    expect(interaction).toMatchObject({ interactionId: "ix_ask", kind: "userInput" });
    const payload =
      interaction && interaction.kind === "userInput" ? interaction.payload : undefined;
    expect(payload?.questions).toEqual([
      {
        question: "选一个颜色",
        header: "Question",
        options: [
          { value: "red", label: "red" },
          { value: "green", label: "green" },
        ],
      },
    ]);
    const response = fixture.projection.answerToAcpElicitation("ix_ask", {
      action: "accept",
      // H3：按 UI 的 buildElicitationResponseContent 形状提交（ElicitationDialog.tsx:272-303）。
      content: { answers: { 选一个颜色: "red" }, answer_0: "red", answer: "red" },
    });
    expect(response).toEqual({ action: "accept", content: { q0: "red" } });
    // 旧形状（直接按属性名）仍兼容。
    const legacy = fixture.projection.answerToAcpElicitation("ix_ask", {
      action: "accept",
      content: { q0: "green" },
    });
    expect(legacy).toEqual({ action: "accept", content: { q0: "green" } });
  });

  it("oneOf 属性映射 value/label；decline/cancel 原样返回", () => {
    fixture.step((p) =>
      p.openUserInputInteraction({
        interactionId: "ix_ask2",
        request: {
          message: "选择",
          requestedSchema: {
            type: "object",
            properties: {
              pick: {
                type: "string",
                title: "选择项",
                oneOf: [
                  { const: "a", title: "选项 A" },
                  { const: "b", title: "选项 B" },
                ],
              },
            },
            required: ["pick"],
          },
        },
      }),
    );
    const payload = fixture.lastSnapshot().pendingInteractions[0];
    const questions = payload && payload.kind === "userInput" ? payload.payload.questions : [];
    expect(questions).toEqual([
      {
        question: "选择项",
        header: "选择项",
        options: [
          { value: "a", label: "选项 A" },
          { value: "b", label: "选项 B" },
        ],
      },
    ]);
    expect(fixture.projection.answerToAcpElicitation("ix_ask2", { action: "decline" })).toEqual({
      action: "decline",
    });
    expect(
      fixture.projection.answerToAcpElicitation("ix_ask2", {
        action: "accept",
        content: { answers: { 选择项: "b" }, answer_0: "b" },
      }),
    ).toEqual({ action: "accept", content: { pick: "b" } });
  });

  it("无 enum 的 string 属性 → 空题（freeText）", () => {
    fixture.step((p) =>
      p.openUserInputInteraction({
        interactionId: "ix_free",
        request: {
          message: "填一下",
          requestedSchema: {
            type: "object",
            properties: { name: { type: "string", title: "名字" } },
            required: ["name"],
          },
        },
      }),
    );
    const payload = fixture.lastSnapshot().pendingInteractions[0];
    const questions = payload && payload.kind === "userInput" ? payload.payload.questions : [];
    expect(questions).toEqual([{ question: "名字", header: "名字", options: [] }]);
    expect(
      fixture.projection.answerToAcpElicitation("ix_free", {
        action: "accept",
        content: { answers: { 名字: "abc" }, answer_0: "abc", answer: "abc" },
      }),
    ).toEqual({ action: "accept", content: { name: "abc" } });
  });
});

describe("冷恢复重放（H1）", () => {
  it("row.upserted 驱动索引：完整一轮重放后 openTurn 清空、迟到 chunk 不落 complete 行", () => {
    const allDeltas: ConversationDelta[] = [];
    let clock = 1_000_000;
    const source = createHarnessSessionProjection({
      sessionId: "sess_test",
      logEpoch: "test-epoch",
      now: () => {
        clock += 1;
        return clock;
      },
      callbacks: { onCommit: (deltas) => allDeltas.push(...deltas) },
    });
    source.beginTurn({ text: "hi", commandId: "cmd_1", clientId: "client_1" });
    source.applyAcpUpdate(
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考" } }),
    );
    source.applyAcpUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "回复" } }),
    );
    source.endTurn({ stopReason: "end_turn" });
    expect(source.isTurnRunning()).toBe(false);

    const replayProjection = createHarnessSessionProjection({
      sessionId: "sess_test",
      logEpoch: "test-epoch",
      now: () => {
        clock += 1;
        return clock;
      },
    });
    replayProjection.importDeltas(allDeltas);
    // H1：重放完整一轮后 openTurn 必须清空（否则 sendText 被 turnInProgress 误拒）。
    expect(replayProjection.isTurnRunning()).toBe(false);
    const snapshot = replayProjection.getSnapshot();
    expect(snapshot.control.phase).toBe("completedSuccess");
    // 迟到 chunk 不得追加进 complete 行（row.delta 只作用于流式态行）。
    const textBefore = snapshot.rows.window.filter((row) => row.kind === "assistantText").length;
    replayProjection.importDeltas(
      commitOf(
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "迟到" },
        }),
      ),
    );
    const after = replayProjection.getSnapshot();
    expect(after.control.phase).toBe("completedSuccess");
    const texts = after.rows.window.filter((row) => row.kind === "assistantText");
    expect(texts).toHaveLength(textBefore);
    expect(texts.every((row) => row.kind === "assistantText" && row.text !== "迟到")).toBe(true);
  });

  it("turn 中重放：turnHeader 仍 running → isTurnRunning true，endTurn 可正常收尾", () => {
    const allDeltas: ConversationDelta[] = [];
    let clock = 1_000_000;
    const source = createHarnessSessionProjection({
      sessionId: "sess_test",
      logEpoch: "test-epoch",
      now: () => {
        clock += 1;
        return clock;
      },
      callbacks: { onCommit: (deltas) => allDeltas.push(...deltas) },
    });
    source.beginTurn({ text: "hi", commandId: "cmd_1", clientId: "client_1" });
    source.applyAcpUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "半" } }),
    );
    // 不 endTurn：模拟 turn 中断的持久化记录。

    const replayProjection = createHarnessSessionProjection({
      sessionId: "sess_test",
      logEpoch: "test-epoch",
      now: () => {
        clock += 1;
        return clock;
      },
    });
    replayProjection.importDeltas(allDeltas);
    expect(replayProjection.isTurnRunning()).toBe(true);
    const snapshot = replayProjection.getSnapshot();
    expect(snapshot.control.phase).toBe("running");
    // 收尾后回到可发送状态（loadPersisted 依赖此路径）。
    replayProjection.endTurn({
      error: { code: "fault.harness.interrupted", message: "harness interrupted the turn" },
    });
    const finished = replayProjection.getSnapshot();
    expect(finished.control.phase).toBe("error");
    expect(finished.control.canStop).toBe(false);
    expect(finished.inputRouting).toEqual({ mode: "startNow" });
    expect(replayProjection.isTurnRunning()).toBe(false);
  });

  it("损坏 delta 跳过继续重放（不再停在损坏点）", () => {
    const allDeltas: ConversationDelta[] = [];
    let clock = 1_000_000;
    const source = createHarnessSessionProjection({
      sessionId: "sess_test",
      logEpoch: "test-epoch",
      now: () => {
        clock += 1;
        return clock;
      },
      callbacks: { onCommit: (deltas) => allDeltas.push(...deltas) },
    });
    source.beginTurn({ text: "hi", commandId: "cmd_1", clientId: "client_1" });
    source.applyAcpUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }),
    );
    source.endTurn({ stopReason: "end_turn" });
    const broken: ConversationDelta[] = [
      allDeltas[1],
      { op: "row.appended", row: {} } as never,
      ...allDeltas.slice(2),
    ];
    const replayProjection = createHarnessSessionProjection({
      sessionId: "sess_test",
      logEpoch: "test-epoch",
      now: () => {
        clock += 1;
        return clock;
      },
    });
    replayProjection.importDeltas(broken);
    // 坏行被跳过，之后全部合法 delta 照常重放。
    expect(replayProjection.getSnapshot().control.phase).toBe("completedSuccess");
  });
});

describe("用户输入交互的边界与类型映射（H3/H4/M4）", () => {
  it("空 properties 的 form：payload 带 accept/decline 两个选项（不卡死全屏模态）", () => {
    fixture.step((p) =>
      p.openUserInputInteraction({
        interactionId: "ix_empty",
        request: { message: "继续吗？", requestedSchema: { type: "object", properties: {} } },
      }),
    );
    const payload = fixture.lastSnapshot().pendingInteractions[0];
    const options = payload && payload.kind === "userInput" ? payload.payload.options : [];
    expect(options).toEqual([
      { optionId: "accept", label: "Continue" },
      { optionId: "decline", label: "Decline" },
    ]);
    // 无 questions 字段（空表单）。
    const questions =
      payload && payload.kind === "userInput" ? payload.payload.questions : undefined;
    expect(questions).toBeUndefined();
  });

  it("mode:url / 无 requestedSchema：同样给 accept/decline 选项", () => {
    fixture.step((p) =>
      p.openUserInputInteraction({
        interactionId: "ix_url",
        request: { message: "去登录", requestedSchema: undefined },
      }),
    );
    const payload = fixture.lastSnapshot().pendingInteractions[0];
    const options = payload && payload.kind === "userInput" ? payload.payload.options : [];
    expect(options?.length).toBeGreaterThanOrEqual(1);
  });

  it("boolean 属性：true/false 两选项并回传布尔；number 回传数字（NaN 跳过）", () => {
    fixture.step((p) =>
      p.openUserInputInteraction({
        interactionId: "ix_types",
        request: {
          message: "确认",
          requestedSchema: {
            type: "object",
            properties: {
              flag: { type: "boolean", title: "开关" },
              ratio: { type: "number", title: "比例" },
              count: { type: "integer", title: "数量" },
            },
            required: ["flag", "ratio", "count"],
          },
        },
      }),
    );
    const payload = fixture.lastSnapshot().pendingInteractions[0];
    const questions = payload && payload.kind === "userInput" ? payload.payload.questions : [];
    expect(questions[0]?.options).toEqual([
      { value: "true", label: "True" },
      { value: "false", label: "False" },
    ]);
    const response = fixture.projection.answerToAcpElicitation("ix_types", {
      action: "accept",
      content: {
        answers: { 开关: "true", 比例: "2.5", 数量: "3" },
        answer_0: true,
        answer_1: "2.5",
        answer_2: 3,
      },
    });
    expect(response).toEqual({
      action: "accept",
      content: { flag: true, ratio: 2.5, count: 3 },
    });
    // NaN / 非整数：跳过该键而不是回传垃圾。
    const invalid = fixture.projection.answerToAcpElicitation("ix_types", {
      action: "accept",
      content: { answers: { 开关: "真", 比例: "abc", 数量: "3.5" } },
    });
    expect(invalid).toEqual({ action: "accept", content: {} });
  });

  it("多选 items.anyOf（titled）与 items.enum 都映射 options；answers 逗号串拆回数组", () => {
    fixture.step((p) =>
      p.openUserInputInteraction({
        interactionId: "ix_multi",
        request: {
          message: "多选",
          requestedSchema: {
            type: "object",
            properties: {
              tags: {
                type: "array",
                title: "标签",
                items: {
                  type: "string",
                  anyOf: [
                    { const: "a", title: "标签 A" },
                    { const: "b", title: "标签 B" },
                  ],
                },
              },
            },
            required: ["tags"],
          },
        },
      }),
    );
    const payload = fixture.lastSnapshot().pendingInteractions[0];
    const questions = payload && payload.kind === "userInput" ? payload.payload.questions : [];
    expect(questions[0]).toEqual({
      question: "标签",
      header: "标签",
      options: [
        { value: "a", label: "标签 A" },
        { value: "b", label: "标签 B" },
      ],
      multiSelect: true,
    });
    const response = fixture.projection.answerToAcpElicitation("ix_multi", {
      action: "accept",
      content: { answers: { 标签: "a, b" }, answer_0: ["a", "b"] },
    });
    expect(response).toEqual({ action: "accept", content: { tags: ["a", "b"] } });
  });

  it("非必填题带 Skip 选项；Skip 答案省略该键；default 值进选项首位", () => {
    fixture.step((p) =>
      p.openUserInputInteraction({
        interactionId: "ix_req",
        request: {
          message: "可选",
          requestedSchema: {
            type: "object",
            properties: {
              nickname: { type: "string", title: "昵称", default: "anon" },
              color: { type: "string", description: "颜色", enum: ["red", "green"] },
            },
            required: ["color"],
          },
        },
      }),
    );
    const payload = fixture.lastSnapshot().pendingInteractions[0];
    const questions = payload && payload.kind === "userInput" ? payload.payload.questions : [];
    // nickname 非必填：default("anon") 首位 + Skip 尾位；color 必填：无 Skip。
    expect(questions[0]?.options).toEqual([
      { value: "anon", label: "anon" },
      { value: "__skip__", label: "Skip" },
    ]);
    expect(questions[1]?.options).toEqual([
      { value: "red", label: "red" },
      { value: "green", label: "green" },
    ]);
    const skipped = fixture.projection.answerToAcpElicitation("ix_req", {
      action: "accept",
      content: { answers: { 昵称: "__skip__", 颜色: "green" } },
    });
    expect(skipped).toEqual({ action: "accept", content: { color: "green" } });
  });
});

describe("turn 收尾的交互清理（M2）", () => {
  it("error 结束：非终态工具行 cancelled、审批挂链清空、交互全部关闭并返回 closed 列表", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_perm",
          title: "Dangerous",
          status: "pending",
          rawInput: {},
        }),
      ),
    );
    fixture.step((p) =>
      p.openPermissionInteraction({
        interactionId: "ix_stale",
        toolCall: { toolCallId: "tc_perm", title: "Dangerous" },
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
      }),
    );
    expect(fixture.lastSnapshot().pendingInteractions).toHaveLength(1);
    let closed: Array<{ interactionId: string; kind: string }> = [];
    fixture.step((p) => {
      closed = p.endTurn({ error: { code: "fault.harness.exited", message: "died" } });
    });
    expect(closed).toEqual([{ interactionId: "ix_stale", kind: "permission" }]);
    const snapshot = fixture.lastSnapshot();
    expect(snapshot.pendingInteractions).toEqual([]);
    const row = snapshot.rows.window[2];
    expect(row).toMatchObject({ kind: "toolCall", status: "cancelled" });
    expect(row && row.kind === "toolCall" ? row.approvalInteractionId : undefined).toBeUndefined();
    // 之后关闭该交互不再把行改回 running（终态保持）。
    fixture.step((p) => p.closeInteraction("ix_stale"));
    expect(fixture.lastSnapshot().rows.window[2]).toMatchObject({ status: "cancelled" });
  });

  it("cancelled 结束：等待审批的工具行同样 cancelled", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_wait",
          title: "Wait",
          status: "pending",
          rawInput: {},
        }),
      ),
    );
    fixture.step((p) =>
      p.openPermissionInteraction({
        interactionId: "ix_wait",
        toolCall: { toolCallId: "tc_wait", title: "Wait" },
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
      }),
    );
    fixture.step((p) => p.endTurn({ stopReason: "cancelled" }));
    expect(fixture.lastSnapshot().pendingInteractions).toEqual([]);
    expect(fixture.lastSnapshot().rows.window[2]).toMatchObject({ status: "cancelled" });
  });
});

describe("tool_call 字段与首次产出（M6）", () => {
  it("toolName 以程序化 name 优先于 title；首次 tool_call 自带 content/rawOutput 落地", () => {
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_named",
          name: "bash_run",
          title: "Running a shell command",
          status: "in_progress",
          rawInput: { cmd: "ls" },
          rawOutput: { stdout: "a" },
          content: [{ type: "content", content: { type: "text", text: "listed" } }],
        }),
      ),
    );
    const row = fixture.lastSnapshot().rows.window[2];
    expect(row).toMatchObject({
      kind: "toolCall",
      toolCallId: "tc_named",
      toolName: "bash_run",
      status: "running",
    });
    expect(row && row.kind === "toolCall" ? row.output?.text : undefined).toContain("stdout");
    expect(row && row.kind === "toolCall" ? row.output?.text : undefined).toContain("listed");
    // 终态收尾同 update 语义。
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_named",
          name: "bash_run",
          title: "Running a shell command",
          status: "completed",
        }),
      ),
    );
    expect(fixture.lastSnapshot().rows.window[2]).toMatchObject({ status: "success" });
  });
});

describe("自动标题与 custom（M7）", () => {
  it("renameSession 后 session_info_update 不再覆盖 custom 标题", () => {
    fixture.step((p) => p.renameSession("我的标题"));
    expect(fixture.lastSnapshot().meta).toEqual({ title: "我的标题", titleSource: "custom" });
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "session_info_update", title: "自动标题" })),
    );
    expect(fixture.lastSnapshot().meta).toEqual({ title: "我的标题", titleSource: "custom" });
  });
});

describe("重放一致性", () => {
  it("importDeltas 重放后的快照与实时快照一致", () => {
    const allDeltas: ConversationDelta[] = [];
    let clock = 1_000_000;
    const source = createHarnessSessionProjection({
      sessionId: "sess_test",
      logEpoch: "test-epoch",
      now: () => {
        clock += 1;
        return clock;
      },
      callbacks: { onCommit: (deltas) => allDeltas.push(...deltas) },
    });
    source.setModelName("echo-alt");
    source.beginTurn({ text: "hi", commandId: "cmd_1", clientId: "client_1" });
    source.applyAcpUpdate(
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考" } }),
    );
    source.applyAcpUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "回复" } }),
    );
    source.applyAcpUpdate(update({ sessionUpdate: "usage_update", used: 100, size: 1000 }));
    source.endTurn({ stopReason: "end_turn" });
    const live = source.getSnapshot();
    assertSnapshotValid(live);
    expect(allDeltas.length).toBeGreaterThan(0);
    // setModelName 的 state.updated 也在重放集里（config.model 是重放可恢复的）。
    expect(live.config.model).toBe("echo-alt");

    const replayProjection = createHarnessSessionProjection({
      sessionId: "sess_test",
      logEpoch: "test-epoch",
      now: () => {
        clock += 1;
        return clock;
      },
    });
    replayProjection.importDeltas(allDeltas);
    const replayed = replayProjection.getSnapshot();
    assertSnapshotValid(replayed);
    // 重放快照与实时快照逐字段相等（含 seq/revision 与 config.model）。
    expect(replayed).toEqual(live);
    // 重放不进待取队列。
    expect(replayProjection.takeDeltas()).toEqual([]);
    // 重放后继续流式：新回复行带上回填的模型名（重放结束回填 ctx.modelName）。
    replayProjection.beginTurn({ text: "冷恢复后", commandId: "cmd_2", clientId: "client_2" });
    replayProjection.applyAcpUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "续" } }),
    );
    const continued = replayProjection.getSnapshot();
    expect(continued.rows.window.findLast((row) => row.kind === "assistantText")).toMatchObject({
      model: "echo-alt",
    });
    replayProjection.endTurn({ stopReason: "end_turn" });
  });
});

describe("available_commands_update → config.harness.commands", () => {
  /** echo-agent 的 ECHO_COMMANDS 目录 + 脏数据（空 name、重复、缺 description）。 */
  const rawCommands = [
    { name: "init", description: "初始化项目", input: { hint: "<模板>" } },
    { name: "plan", description: "计划模式" },
    { name: "/review" },
    { name: "   ", description: "丢弃" },
    { name: "init", description: "重复丢弃" },
  ];
  const normalized = [
    { name: "init", description: "初始化项目", inputHint: "<模板>" },
    { name: "plan", description: "计划模式" },
    { name: "review", description: "" },
  ];

  function pushCommands(p: HarnessSessionProjection, availableCommands: unknown): void {
    p.applyAcpUpdate(update({ sessionUpdate: "available_commands_update", availableCommands }));
  }

  it("① 归一化进快照 config.harness.commands（plan 不被过滤、去斜杠、去空去重、hint 进 inputHint）", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) => pushCommands(p, rawCommands));
    expect(fixture.lastSnapshot().config.harness).toEqual({
      id: "echo",
      name: "Echo",
      commands: normalized,
    });
  });

  it("② 重复推送不产生新 delta / revision / seq；③ 内容变化才整键替换", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) => pushCommands(p, rawCommands));
    const baseline = fixture.lastSnapshot();
    // 真实 harness 每个 prompt 前后都重发同一目录：必须去重，不提交。
    const deltas = fixture.step((p) => pushCommands(p, rawCommands));
    expect(deltas).toEqual([]);
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
    expect(fixture.lastSnapshot().seq).toBe(baseline.seq);
    // 内容变化（哪怕只有一条）→ 新 config 键整体替换。
    fixture.step((p) =>
      pushCommands(p, [{ name: "review", description: "复审", input: { hint: "<文件>" } }]),
    );
    expect(fixture.lastSnapshot().config.harness?.commands).toEqual([
      { name: "review", description: "复审", inputHint: "<文件>" },
    ]);
    // 清空目录（推空列表）也是一次合法替换。
    fixture.step((p) => pushCommands(p, []));
    expect(fixture.lastSnapshot().config.harness?.commands).toEqual([]);
    // 之后的重复空列表不再提交（[] 与 [] 相同）。
    expect(fixture.step((p) => pushCommands(p, []))).toEqual([]);
  });

  it("④ 异常输入不抛错：非数组忽略；超长截断；超量封顶 200；缺 description 兜 ''", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    // 非数组输入 → [] 与当前 [] 相同 → 不提交。
    expect(fixture.step((p) => pushCommands(p, "not-an-array"))).toEqual([]);
    expect(fixture.step((p) => pushCommands(p, undefined))).toEqual([]);
    // 超长截断（name 128 / description 512 / inputHint 256）。
    fixture.step((p) =>
      pushCommands(p, [
        {
          name: `x${"x".repeat(300)}`,
          description: "d".repeat(1000),
          input: { hint: "h".repeat(999) },
        },
      ]),
    );
    expect(fixture.lastSnapshot().config.harness?.commands?.[0]).toEqual({
      name: "x".repeat(128),
      description: "d".repeat(512),
      inputHint: "h".repeat(256),
    });
    // 超量封顶：201 条只保留前 200 条。
    fixture.step((p) =>
      pushCommands(
        p,
        Array.from({ length: 201 }, (_, index) => ({ name: `cmd_${index}` })),
      ),
    );
    const commands = fixture.lastSnapshot().config.harness?.commands;
    expect(commands?.length).toBe(200);
    expect(commands?.at(0)?.name).toBe("cmd_0");
    expect(commands?.at(-1)?.name).toBe("cmd_199");
  });

  it("⑤ 经 sessionStore 持久化再重放后 config.harness.commands 与实时快照一致", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const store = createHarnessSessionStore({
      dir: await mkdtemp(path.join(tmpdir(), "harness-cmd-replay-")),
      log: () => {},
    });
    const sessionId = "sess_cmd_replay";
    const source = createHarnessSessionProjection({
      sessionId,
      logEpoch: "test-epoch",
      callbacks: { onCommit: () => {} },
    });
    source.setHarness({ id: "echo", name: "Echo" });
    source.applyAcpUpdate(
      update({
        sessionUpdate: "available_commands_update",
        availableCommands: rawCommands,
      }),
    );
    const persisted = source.takeDeltas();
    expect(persisted.length).toBeGreaterThan(0);
    await store.create({
      type: "meta",
      sessionId,
      harnessId: "echo",
      harnessName: "Echo",
      cwd: process.cwd(),
      createdAt: Date.now(),
      title: "",
      titleSource: "default",
    });
    await store.append(sessionId, persisted);
    const replayProjection = createHarnessSessionProjection({ sessionId, logEpoch: "test-epoch" });
    await store.replay(sessionId, replayProjection);
    assertSnapshotValid(replayProjection.getSnapshot());
    expect(replayProjection.getSnapshot().config.harness).toEqual(
      source.getSnapshot().config.harness,
    );
    expect(replayProjection.getSnapshot().config.harness?.commands).toEqual(normalized);
  });
});

describe("harness 会话选项目录（options/modes）", () => {
  // echo-agent ECHO_OPTIONS 的目录（归一化后的形状）。
  const catalog = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "alt", name: "Alt" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "build",
      options: [
        { value: "build", name: "Build" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
  const modes = {
    currentModeId: "build",
    availableModes: [
      { id: "build", name: "Build" },
      { id: "plan", name: "Plan" },
    ],
  };

  it("① setHarness + setHarnessOptions 把 options/modes 写进快照（幂等：相同不提交）", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) => p.setHarnessOptions(catalog, modes));
    const harness = fixture.lastSnapshot().config.harness;
    expect(harness?.options).toEqual(catalog);
    expect(harness?.modes).toEqual(modes);
    // 相同目录/模式重发：不提交（0 delta，revision/seq 不动）。
    const baseline = fixture.lastSnapshot();
    const deltas = fixture.step((p) => p.setHarnessOptions(catalog, modes));
    expect(deltas).toEqual([]);
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
  });

  it("② config_option_update 归一化整目录替换：坏项丢弃、config.model 与回调同步、相同重发不提交", () => {
    const changedCalls: unknown[][] = [];
    const source = createHarnessSessionProjection({
      sessionId: "sess_opts",
      logEpoch: "test-epoch",
      callbacks: { onConfigOptionsChanged: (options) => changedCalls.push(options) },
    });
    source.setHarness({ id: "echo", name: "Echo" });
    source.takeDeltas();
    // harness 原始目录（含坏项与无值列表项）：归一化后进快照。
    source.applyAcpUpdate(
      update({
        sessionUpdate: "config_option_update",
        configOptions: [
          { id: "junk", name: "Junk", type: "radio" }, // type 非法 → 丢弃
          { id: "", name: "", type: "select" }, // 无 id → 丢弃
          ...structuredClone(catalog).map((entry, index) =>
            index === 0 ? { ...entry, currentValue: "alt" } : entry,
          ),
        ],
      }),
    );
    const harness = source.getSnapshot().config.harness;
    expect(harness?.options).toEqual(
      catalog.map((entry, index) => (index === 0 ? { ...entry, currentValue: "alt" } : entry)),
    );
    // category=model 的 currentValue 同步 config.model 与回调。
    expect(source.getSnapshot().config.model).toBe("alt");
    expect(changedCalls.length).toBe(1);
    expect(changedCalls[0]).toEqual(harness?.options);
    // 相同目录重发：不提交（去重）。
    const revision = source.getSnapshot().revision;
    source.applyAcpUpdate(
      update({
        sessionUpdate: "config_option_update",
        configOptions: structuredClone(harness?.options ?? []),
      }),
    );
    expect(source.getSnapshot().revision).toBe(revision);
    expect(changedCalls.length).toBe(1);
    // 畸形（非数组）与全坏项非空数组（归一化为空）：忽略不应用，不清空目录。
    source.applyAcpUpdate(update({ sessionUpdate: "config_option_update", configOptions: "x" }));
    source.applyAcpUpdate(
      update({
        sessionUpdate: "config_option_update",
        configOptions: [{ id: "junk", type: "radio" }],
      }),
    );
    expect(source.getSnapshot().config.harness?.options).toEqual(harness?.options);
    expect(changedCalls.length).toBe(1);
    // 显式空数组才清空。
    source.applyAcpUpdate(update({ sessionUpdate: "config_option_update", configOptions: [] }));
    expect(source.getSnapshot().config.harness?.options).toEqual([]);
  });

  it("④ current_mode_update 同步 config.mode、modes.currentModeId 与 mode 选项 currentValue", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) => p.setHarnessOptions(catalog, modes));
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "current_mode_update", currentModeId: "plan" })),
    );
    const config = fixture.lastSnapshot().config;
    expect(config.mode).toBe("plan");
    expect(config.harness?.modes?.currentModeId).toBe("plan");
    expect(config.harness?.options?.find((entry) => entry.id === "mode")?.currentValue).toBe(
      "plan",
    );
    // 同值重发：不提交。
    const baseline = fixture.lastSnapshot();
    const deltas = fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "current_mode_update", currentModeId: "plan" })),
    );
    expect(deltas).toEqual([]);
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
  });

  it("setHarnessOptions 空目录不动 options：modes 缺键补写时不清空重放出来的目录", () => {
    // 冷加载形态：快照已有目录（重放权威），meta.modes 存在而快照 modes 缺键——
    // setHarnessOptions([], meta.modes) 必须只写 modes，不得把 options 清空。
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) =>
      p.setHarnessOptions(
        catalog.map((entry, index) => (index === 0 ? { ...entry, currentValue: "alt" } : entry)),
        undefined,
      ),
    );
    fixture.step((p) => p.setHarnessOptions([], modes));
    const harness = fixture.lastSnapshot().config.harness;
    expect(harness?.options).toEqual(
      catalog.map((entry, index) => (index === 0 ? { ...entry, currentValue: "alt" } : entry)),
    );
    expect(harness?.modes).toEqual(modes);
  });

  it("⑤ 持久化再重放后 options/modes 与实时快照一致", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const store = createHarnessSessionStore({
      dir: await mkdtemp(path.join(tmpdir(), "harness-options-replay-")),
      log: () => {},
    });
    const sessionId = "sess_opts_replay";
    const source = createHarnessSessionProjection({
      sessionId,
      logEpoch: "test-epoch",
      callbacks: { onCommit: () => {} },
    });
    source.setHarness({ id: "echo", name: "Echo" });
    // modes 走 setHarnessOptions；options 的唯一来源是 config_option_update（落盘在途的
    // 通知/响应路径），让 ⑤ 真正守护「通知目录必须整目录提交」（只保留模型名的旧实现
    // 会让这里断言失败）。
    source.setHarnessOptions([], modes);
    source.applyAcpUpdate(
      update({
        sessionUpdate: "config_option_update",
        configOptions: catalog.map((entry, index) =>
          index === 0 ? { ...entry, currentValue: "alt" } : entry,
        ),
      }),
    );
    const persisted = source.takeDeltas();
    expect(source.getSnapshot().config.harness?.options?.length).toBeGreaterThan(0);
    await store.create({
      type: "meta",
      sessionId,
      harnessId: "echo",
      harnessName: "Echo",
      cwd: process.cwd(),
      createdAt: Date.now(),
      title: "",
      titleSource: "default",
    });
    await store.append(sessionId, persisted);
    const replayProjection = createHarnessSessionProjection({ sessionId, logEpoch: "test-epoch" });
    await store.replay(sessionId, replayProjection);
    assertSnapshotValid(replayProjection.getSnapshot());
    expect(replayProjection.getSnapshot().config.harness?.options).toEqual(
      source.getSnapshot().config.harness?.options,
    );
    expect(replayProjection.getSnapshot().config.harness?.modes).toEqual(modes);
    expect(replayProjection.getSnapshot().config.model).toBe("alt");
  });
});

describe("harness 推送的计划（plan / plan_update / plan_removed）", () => {
  it("① plan 整体：归一化进快照 plan.items 与状态映射", () => {
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "plan",
          entries: [
            { content: "任务一", status: "completed" },
            { content: "任务二", status: "in_progress" },
            { content: "任务三", status: "pending" },
            { content: "", status: "pending" }, // 空 content 丢弃
            { content: "任务四", status: "weird" }, // 未知 status → pending
          ],
        }),
      ),
    );
    expect(fixture.lastSnapshot().plan?.items).toEqual([
      { id: "default#0", content: "任务一", status: "completed" },
      { id: "default#1", content: "任务二", status: "inProgress" },
      { id: "default#2", content: "任务三", status: "pending" },
      { id: "default#3", content: "任务四", status: "pending" },
    ]);
  });

  it("② 两个 planId 并存：各自更新互不影响、原位替换保持组顺序", () => {
    fixture.step((p) => p.applyPlanUpdate(update({ sessionUpdate: "plan", entries: [] })));
    // default 空数组等价清空 → plan null（无条目）。
    expect(fixture.lastSnapshot().plan).toBeNull();
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "main",
            entries: [
              { content: "m1", status: "pending" },
              { content: "m2", status: "in_progress" },
            ],
          },
        } as never),
      ),
    );
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "notes",
            entries: [{ content: "n1", status: "pending" }],
          },
        } as never),
      ),
    );
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "main",
            entries: [{ content: "m1 已完成", status: "completed" }],
          },
        } as never),
      ),
    );
    const items = fixture.lastSnapshot().plan?.items ?? [];
    // main 原位替换（index 重排为 main#0），notes 组保持在后面。
    expect(items).toEqual([
      { id: "main#0", content: "m1 已完成", status: "completed" },
      { id: "notes#0", content: "n1", status: "pending" },
    ]);
  });

  it("③ plan_removed 只移除该组；全部移除后 plan === null", () => {
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "main",
            entries: [{ content: "m1", status: "pending" }],
          },
        } as never),
      ),
    );
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "notes",
            entries: [{ content: "n1", status: "pending" }],
          },
        } as never),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "plan_removed", planId: "notes" })),
    );
    const harness = fixture.lastSnapshot().plan?.items ?? [];
    expect(harness.map((item) => item.id)).toEqual(["main#0"]);
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "plan_removed", planId: "main" })),
    );
    expect(fixture.lastSnapshot().plan).toBeNull();
    // 移除不存在的组：幂等（不产生 delta）。
    const baseline = fixture.lastSnapshot();
    const deltas = fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "plan_removed", planId: "ghost" })),
    );
    expect(deltas).toEqual([]);
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
  });

  it("④ 相同内容重复推送不产生新 delta（updatedAt 不参与去重比较）", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    const entries = [{ content: "m1", status: "pending" }];
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "main", entries },
        } as never),
      ),
    );
    const baseline = fixture.lastSnapshot();
    const deltas = fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "main", entries: [...entries] },
        } as never),
      ),
    );
    expect(deltas).toEqual([]);
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
    expect(fixture.lastSnapshot().seq).toBe(baseline.seq);
  });

  it("⑤ file / markdown 形态不改快照（记 debug 日志）", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "main", entries: [{ content: "m1", status: "pending" }] },
        } as never),
      ),
    );
    const baseline = fixture.lastSnapshot();
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "file", planId: "file-plan", uri: "file:///tmp/plan.md" },
        } as never),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: "md-plan", content: "# 计划" },
        } as never),
      ),
    );
    expect(fixture.lastSnapshot().plan).toEqual(baseline.plan);
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
  });

  it("⑦ 条目超上限被截断、全坏项非空数组忽略（不清空既有分组）", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    const many = fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "big",
            entries: Array.from({ length: 300 }, (_, index) => ({
              content: `t${index}`,
              status: "pending",
            })),
          },
        } as never),
      ),
    );
    expect(many.length).toBeGreaterThan(0);
    expect(fixture.lastSnapshot().plan?.items.length).toBe(200);
    // 全坏项（content 净化后全空）的非空数组 → 与 config_option_update 同口径：
    // 忽略本次更新，不清空既有分组（去掉守卫时该 update 会把同 id 的 big 组清空）。
    const baseline = fixture.lastSnapshot();
    const deltas = fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "big",
            entries: [
              { content: "", status: "pending" },
              {
                content: `${String.fromCharCode(0)}${String.fromCharCode(0x202e)}`,
                status: "completed",
              },
            ],
          },
        } as never),
      ),
    );
    expect(deltas).toEqual([]);
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
    const harness = fixture.lastSnapshot().plan;
    expect(harness?.items.every((item) => item.id.startsWith("big#"))).toBe(true);
    expect(harness?.items.length).toBe(200);
  });

  it("⑧ 显式空数组才是清空语义（清对应组；plan 空数组只清 default 组）", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    // plan（default 组）建立后再推空数组：移除 default 组 → plan null。
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({ sessionUpdate: "plan", entries: [{ content: "d1", status: "pending" }] }),
      ),
    );
    expect(fixture.lastSnapshot().plan?.items.length).toBe(1);
    fixture.step((p) => p.applyAcpUpdate(update({ sessionUpdate: "plan", entries: [] })));
    expect(fixture.lastSnapshot().plan).toBeNull();
    // 多组：plan_update main 的显式 [] 只清 main 组，notes 组保留。
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "main", entries: [{ content: "m1", status: "pending" }] },
        } as never),
      ),
    );
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "notes", entries: [{ content: "n1", status: "pending" }] },
        } as never),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "main", entries: [] },
        } as never),
      ),
    );
    const items = fixture.lastSnapshot().plan?.items ?? [];
    expect(items.map((item) => item.id)).toEqual(["notes#0"]);
  });

  it("planId 畸形（lone surrogate / 超长）忽略且不清空该组既有条目", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "main", entries: [{ content: "m1", status: "pending" }] },
        } as never),
      ),
    );
    const baseline = fixture.lastSnapshot();
    // lone surrogate：encodeURIComponent 抛 URIError 的输入（isValidPlanId 拦下）。
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "\ud800",
            entries: [{ content: "坏", status: "pending" }],
          },
        } as never),
      ),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "plan_removed",
          planId: "p".repeat(257),
        }),
      ),
    );
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
    expect(fixture.lastSnapshot().plan?.items.map((item) => item.id)).toEqual(["main#0"]);
  });
});

describe("⑥ harness 计划持久化再重放一致、重放后 plan_update 仍可替换对应组", () => {
  it("plan 经 JSONL 落盘重放后与实时快照一致；重放后再来一次 plan_update 正确替换", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const store = createHarnessSessionStore({
      dir: await mkdtemp(path.join(tmpdir(), "harness-plan-replay-")),
      log: () => {},
    });
    const sessionId = "sess_plan_replay";
    const source = createHarnessSessionProjection({
      sessionId,
      logEpoch: "test-epoch",
      callbacks: { onCommit: () => {} },
    });
    source.setHarness({ id: "echo", name: "Echo" });
    source.applyAcpUpdate(
      update({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "main",
          entries: [
            { content: "m1", status: "completed" },
            { content: "m2", status: "in_progress" },
          ],
        },
      } as never),
    );
    source.applyAcpUpdate(
      update({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "notes",
          entries: [{ content: "n1", status: "pending" }],
        },
      } as never),
    );
    const persisted = source.takeDeltas();
    expect(persisted.length).toBeGreaterThan(0);
    await store.create({
      type: "meta",
      sessionId,
      harnessId: "echo",
      harnessName: "Echo",
      cwd: process.cwd(),
      createdAt: Date.now(),
      title: "",
      titleSource: "default",
    });
    await store.append(sessionId, persisted);
    const replayProjection = createHarnessSessionProjection({ sessionId, logEpoch: "test-epoch" });
    await store.replay(sessionId, replayProjection);
    assertSnapshotValid(replayProjection.getSnapshot());
    expect(replayProjection.getSnapshot().plan).toEqual(source.getSnapshot().plan);
    // 冷加载场景：重放后再来一次 plan_update（Items）→ 替换 main 组、notes 保持。
    replayProjection.applyPlanUpdate(
      update({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "main",
          entries: [{ content: "m1 v2", status: "completed" }],
        },
      } as never),
    );
    const after = replayProjection.getSnapshot().plan;
    expect(after?.items.map((item) => item.id)).toEqual(["main#0", "notes#0"]);
    expect(after?.items[0]).toEqual({ id: "main#0", content: "m1 v2", status: "completed" });
  });
});

describe("harness 畸形 update 防御（防线 3）", () => {
  it("各已映射 update 的畸形样本不抛错且 revision 不变", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "main", entries: [{ content: "m1", status: "pending" }] },
        } as never),
      ),
    );
    const baseline = fixture.lastSnapshot();
    const malformed: SessionUpdate[] = [
      // agent_message_chunk：content 非对象 / 缺 type / null
      update({ sessionUpdate: "agent_message_chunk", content: "text" }) as SessionUpdate,
      update({ sessionUpdate: "agent_message_chunk", content: { type: 42 } }) as SessionUpdate,
      update({ sessionUpdate: "agent_message_chunk" }) as SessionUpdate,
      update({ sessionUpdate: "agent_thought_chunk", content: null }) as SessionUpdate,
      // tool_call / tool_call_update：toolCallId 非字符串 / 缺失
      update({ sessionUpdate: "tool_call", toolCallId: 42, status: "pending" }) as SessionUpdate,
      update({ sessionUpdate: "tool_call" }) as SessionUpdate,
      update({ sessionUpdate: "tool_call_update", toolCallId: null }) as SessionUpdate,
      // usage_update：used/size 非数字
      update({ sessionUpdate: "usage_update", used: "x", size: 100 }) as SessionUpdate,
      update({ sessionUpdate: "usage_update", used: NaN, size: 100 }) as SessionUpdate,
      // current_mode_update：currentModeId 非字符串
      update({ sessionUpdate: "current_mode_update", currentModeId: 42 }) as SessionUpdate,
      // session_info_update：title 非字符串
      update({ sessionUpdate: "session_info_update", title: 42 }) as SessionUpdate,
    ];
    for (const bad of malformed) {
      const deltas = fixture.step((p) => p.applyAcpUpdate(bad));
      expect(deltas).toEqual([]);
    }
    expect(fixture.lastSnapshot().revision).toBe(baseline.revision);
  });

  it("畸形不污染既有快照内容（plan 组保持、回复行不产生）", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step((p) =>
      p.applyPlanUpdate(
        update({
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "main",
            entries: [{ content: "m1", status: "in_progress" }],
          },
        } as never),
      ),
    );
    // 畸形 chunk 不会产出回复/思考行。
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "x" } }),
      ),
    );
    const kinds = fixture.lastSnapshot().rows.window.map((row) => row.kind);
    expect(kinds).not.toContain("assistantText");
    expect(fixture.lastSnapshot().plan?.items).toEqual([
      { id: "main#0", content: "m1", status: "inProgress" },
    ]);
  });
});

describe("防线3：agent_message_chunk 的 content 防御（畸形样本）", () => {
  it("content 非对象/type 非字符串时忽略（不产生回复行、revision 不变）", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step(beginTurn);
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "agent_message_chunk", content: "text" })),
    );
    fixture.step((p) =>
      p.applyAcpUpdate(update({ sessionUpdate: "agent_message_chunk", content: { type: 42 } })),
    );
    const kinds = fixture.lastSnapshot().rows.window.map((row) => row.kind);
    expect(kinds).not.toContain("assistantText");
    // 正常 content 仍被处理。
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello" },
        }),
      ),
    );
    expect(
      fixture.lastSnapshot().rows.window.find((row) => row.kind === "assistantText"),
    ).toMatchObject({ text: "hello" });
  });

  it("type=text 但 text 非字符串：忽略（无流式行、无 delta），正常 chunk 续流不受影响", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step(beginTurn);
    const deltas = fixture.step((p) =>
      p.applyAcpUpdate(
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: 42 } }),
      ),
    );
    expect(deltas).toEqual([]);
    expect(fixture.lastSnapshot().rows.window.some((row) => row.kind === "assistantText")).toBe(
      false,
    );
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }),
      ),
    );
    expect(
      fixture.lastSnapshot().rows.window.find((row) => row.kind === "assistantText"),
    ).toMatchObject({ text: "ok" });
  });
});

describe("防线3 补充：tool_call 系字段净化（turn 内）", () => {
  it("name/title 非字符串、content 非数组：不抛错，行建立且显示名回落 toolCallId", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step(beginTurn);
    const deltas = fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_bad_fields",
          name: 42,
          title: {},
          content: "not-array",
          status: "in_progress",
          rawInput: { cmd: "x" },
        }),
      ),
    );
    // append 一条（content 净化为 [] → 无首次收尾 upsert、无 content 文本）。
    expect(deltas.map((delta) => delta.op)).toEqual(["row.appended"]);
    expect(fixture.lastSnapshot().rows.window.find((row) => row.kind === "toolCall")).toMatchObject(
      {
        toolCallId: "tc_bad_fields",
        toolName: "tc_bad_fields",
        status: "running",
      },
    );
    // 后续 tool_call_update 带畸形 name/content：不再抛错、状态正常迁移。
    fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_bad_fields",
          status: "completed",
          name: [],
          content: {},
        }),
      ),
    );
    expect(fixture.lastSnapshot().rows.window.find((row) => row.kind === "toolCall")).toMatchObject(
      {
        toolCallId: "tc_bad_fields",
        toolName: "tc_bad_fields",
        status: "success",
      },
    );
  });

  it("content 数组含非对象元素（[null]）：跳过不抛错，行建立且无 output", () => {
    fixture.step((p) => p.setHarness({ id: "echo", name: "Echo" }));
    fixture.step(beginTurn);
    const deltas = fixture.step((p) =>
      p.applyAcpUpdate(
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_null_content",
          status: "completed",
          content: [null, "raw", 42],
        }),
      ),
    );
    // append + 收尾 upsert（completed）；坏元素跳过 → 无 output 文本 delta。
    expect(deltas.map((delta) => delta.op)).toEqual(["row.appended", "row.upserted"]);
    const row = fixture.lastSnapshot().rows.window.find((row) => row.kind === "toolCall");
    expect(row).toMatchObject({ toolCallId: "tc_null_content", status: "success" });
    expect((row as { output?: unknown }).output).toBeUndefined();
  });
});
