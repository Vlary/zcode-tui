import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActiveSessionMessage } from "@agentclientprotocol/sdk";
import {
  ALL_SCENARIOS_CAPABILITIES,
  connectActiveSession,
  connectBridge,
  type ActiveSessionHarness,
  type Harness,
} from "./helpers/acp-bridge-harness.js";
import {
  buildSessionReplayPlan,
  REPLAY_MAX_UPDATES,
  REPLAY_TEXT_MAX_CHARS,
  REPLAY_TRUNCATED_NOTICE,
} from "../src/acp/session-replay.js";

// session/load 历史回放测试：纯函数 buildSessionReplayPlan（快照 → 回放 update
// 列表）+ 集成（fake app-server replay 场景）。时序契约：
// - 回放通知必须先于 load 响应到达客户端（ACP 规范 + Zed 预登记 sessionId 的消费
//   模型），响应之后才发 available_commands_update；
// - load 窗口（read/resume 的 await 期间）到达的实时增量在回放之后、响应之前按序
//   补发（缓冲窗口，session-lifecycle loadReplayBuffers）；
// - session/resume 同路径但不回放。
vi.setConfig({ testTimeout: 15_000, retry: 2 });

// ============================================================
// 纯函数：buildSessionReplayPlan
// ============================================================

/** 逐字段构造 wire 形状的 MessageWithParts（只给 schema 必填项之外的回放相关键）。 */
function userMessage(messageId: string, parts: unknown[]): Record<string, unknown> {
  return {
    info: { messageId, sessionId: "s", role: "user", time: { created: 1 }, agent: "main" },
    parts,
  };
}

function assistantMessage(messageId: string, parts: unknown[]): Record<string, unknown> {
  return {
    info: {
      messageId,
      sessionId: "s",
      role: "assistant",
      time: { created: 2, completed: 3 },
      parentMessageId: "u1",
      agent: "main",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
  };
}

function textPart(messageId: string, text: string, extra: Record<string, unknown> = {}) {
  return { partId: `${messageId}-p`, messageId, sessionId: "s", type: "text", text, ...extra };
}

function toolPart(
  messageId: string,
  callId: string,
  status: string,
  stateExtra: Record<string, unknown> = {},
) {
  return {
    partId: `${messageId}-p`,
    messageId,
    sessionId: "s",
    type: "tool",
    callId,
    tool: "Bash",
    state: { status, input: { command: "ls" }, ...stateExtra },
  };
}

function planOf(messages: unknown[], extra: Record<string, unknown> = {}) {
  return buildSessionReplayPlan({ messages, ...extra });
}

function kindList(result: { updates: Array<Record<string, unknown>> }): string[] {
  return result.updates.map((update) => String(update.sessionUpdate));
}

describe("buildSessionReplayPlan", () => {
  it("两轮对话：用户文本 → 助手 reasoning+text → tool completed → 助手 text，逐条按序折叠", () => {
    const plan = planOf([
      userMessage("u1", [textPart("u1", "first question")]),
      assistantMessage("a1", [
        { partId: "p", messageId: "a1", sessionId: "s", type: "reasoning", text: "think" },
        textPart("a1", "answer"),
      ]),
      assistantMessage("a2", [
        toolPart("a2", "tc1", "completed", {
          output: "a.txt",
          title: "List files",
          metadata: {},
          startedAt: 1,
          completedAt: 2,
        }),
      ]),
      assistantMessage("a3", [textPart("a3", "done")]),
    ]);
    expect(kindList(plan)).toEqual([
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
    ]);
    expect(plan.truncated).toBe(false);
    const [userChunk, thought, answer, call, callUpdate, done] = plan.updates;
    // chunk 带 messageId（info.messageId，客户端按 id 归组，避免与实时流误合并）。
    expect(userChunk).toEqual({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "first question" },
      messageId: "u1",
    });
    expect(thought).toEqual({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "think" },
      messageId: "a1",
    });
    expect(answer).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "answer" },
      messageId: "a1",
    });
    // completed 的首条 tool_call 直接落终态，带 rawInput 与 rawOutput；name 取自
    // part.tool（工具程序名），终态 update 同样带 name（客户端按名更新展示）。
    expect(call).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "tc1",
      title: "List files",
      name: "Bash",
      kind: "execute",
      status: "completed",
      rawInput: { command: "ls" },
      rawOutput: "a.txt",
    });
    expect(callUpdate).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc1",
      name: "Bash",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "a.txt" } }],
    });
    expect(done).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "done" },
      messageId: "a3",
    });
  });

  it("终态 tool_call_update 的 content 保留首条 diff（替换语义）", () => {
    const plan = planOf([
      assistantMessage("a1", [
        {
          partId: "p1",
          messageId: "a1",
          sessionId: "s",
          type: "tool",
          callId: "tc-d",
          tool: "Edit",
          state: {
            status: "completed",
            input: { file_path: "a.ts", old_string: "before", new_string: "after" },
            output: "ok",
            title: "Edit a",
            metadata: {},
            startedAt: 1,
            completedAt: 2,
          },
        },
      ]),
    ]);
    const [call, update] = plan.updates;
    expect(call!.content).toEqual([
      { type: "diff", path: "/tmp/a.ts", oldText: "before", newText: "after" },
    ]);
    // ToolCallUpdate.content = 「Replace the content collection.」：文本必须跟着 diff
    // 一起重发，否则客户端整体替换后看不到改动。
    expect(update!.content).toEqual([
      { type: "diff", path: "/tmp/a.ts", oldText: "before", newText: "after" },
      { type: "content", content: { type: "text", text: "ok" } },
    ]);
  });

  it("用户图片附件：data URL → image chunk（带 messageId）；artifact 引用 / 非 data / 非图片 mime 跳过", () => {
    const plan = planOf([
      userMessage("u1", [
        {
          partId: "p1",
          messageId: "u1",
          sessionId: "s",
          type: "file",
          mime: "image/png",
          url: "data:image/png;base64,AAAA",
        },
        {
          partId: "p2",
          messageId: "u1",
          sessionId: "s",
          type: "file",
          mime: "image/jpeg",
          url: "zcode-artifact://shot",
        },
        {
          partId: "p3",
          messageId: "u1",
          sessionId: "s",
          type: "file",
          mime: "text/plain",
          url: "data:text/plain;base64,AAAA",
        },
      ]),
    ]);
    expect(plan.updates).toEqual([
      {
        sessionUpdate: "user_message_chunk",
        content: { type: "image", mimeType: "image/png", data: "AAAA" },
        messageId: "u1",
      },
    ]);
  });

  it("tool 四种 status：pending/running 只发 in_progress 的 tool_call，completed/error 补终态 update", () => {
    const plan = planOf([
      assistantMessage("a1", [toolPart("a1", "tc-p", "pending", { raw: "" })]),
      assistantMessage("a2", [
        toolPart("a2", "tc-r", "running", { title: "Running", startedAt: 1 }),
      ]),
      assistantMessage("a3", [
        toolPart("a3", "tc-c", "completed", {
          output: "ok",
          title: "Done",
          metadata: {},
          startedAt: 1,
          completedAt: 2,
        }),
      ]),
      assistantMessage("a4", [
        toolPart("a4", "tc-e", "error", { error: "boom", startedAt: 1, completedAt: 2 }),
      ]),
    ]);
    expect(kindList(plan)).toEqual([
      "tool_call",
      "tool_call",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
    ]);
    const [pending, running, completedCall, completedUpdate, errorCall, errorUpdate] = plan.updates;
    // title 回落链：state.title ?? tool ?? toolCallId——pending/running 无 title 时
    // 落到 toolName（与实时路径 toolCallTitle 的 toolName 回落一致）。
    expect(pending).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "tc-p",
      status: "in_progress",
      title: "Bash",
    });
    // pending/running 无 rawOutput、不产 tool_call_update。
    expect(pending).not.toHaveProperty("rawOutput");
    expect(running).toMatchObject({ toolCallId: "tc-r", status: "in_progress", title: "Running" });
    expect(completedCall).toMatchObject({
      toolCallId: "tc-c",
      status: "completed",
      title: "Done",
    });
    // 首条 tool_call 与终态 update 都带 name（取自 part.tool）。
    expect(completedCall).toMatchObject({ name: "Bash" });
    expect(completedUpdate).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-c",
      name: "Bash",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "ok" } }],
    });
    // error：rawOutput 取 state.error，update 落 failed 并带错误文本 content。
    expect(errorCall).toMatchObject({ toolCallId: "tc-e", status: "failed", rawOutput: "boom" });
    expect(errorUpdate).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-e",
      name: "Bash",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "boom" } }],
    });
  });

  it("空消息与无表达 part 跳过：step-start/patch/compaction 不产生输出", () => {
    const plan = planOf([
      userMessage("u1", []),
      assistantMessage("a1", [
        { partId: "p", messageId: "a1", sessionId: "s", type: "step-start" },
        { partId: "p", messageId: "a1", sessionId: "s", type: "patch", hash: "h", files: [] },
        {
          partId: "p",
          messageId: "a1",
          sessionId: "s",
          type: "compaction",
          auto: true,
        },
      ]),
      { info: { sessionId: "s", role: "system" }, parts: [textPart("x", "nope")] },
      { parts: [textPart("x", "nope")] },
      "not-an-object",
      assistantMessage("a2", [textPart("a2", "kept")]),
    ]);
    expect(plan.updates).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "kept" },
        messageId: "a2",
      },
    ]);
  });

  it("synthetic 用户消息按 semantics.origin 收紧：origin=real_user 的工作流启动轮回放，其余跳过", () => {
    // 工作流启动轮（control-only-turn.ts persistWorkflowLaunchUserMessage）：
    // synthetic:true + origin:"real_user"，text part 也是 synthetic:true——整条回放。
    const workflowLaunch = userMessage("u1", [
      textPart("u1", "launch the workflow", { synthetic: true }),
    ]);
    (workflowLaunch.info as Record<string, unknown>).synthetic = true;
    (workflowLaunch.info as Record<string, unknown>).semantics = {
      origin: "real_user",
      kind: "user_prompt",
      uiVisibility: "visible",
      providerVisibility: "visible",
      transcriptVisibility: "visible",
    };
    // 工具结果注入等合成输入：synthetic 但 origin 非 real_user → 整条跳过。
    const injected = userMessage("u2", [textPart("u2", "injected")]);
    (injected.info as Record<string, unknown>).synthetic = true;
    (injected.info as Record<string, unknown>).semantics = {
      origin: "agent_runtime",
      kind: "system_reminder",
      uiVisibility: "hidden",
      providerVisibility: "visible",
      transcriptVisibility: "hidden",
    };
    // synthetic 但缺 semantics（宽松读取安全）→ 跳过。
    const noSemantics = userMessage("u3", [textPart("u3", "no semantics")]);
    (noSemantics.info as Record<string, unknown>).synthetic = true;
    const plan = planOf([workflowLaunch, injected, noSemantics]);
    expect(plan.updates).toEqual([
      {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "launch the workflow" },
        messageId: "u1",
      },
    ]);
  });

  it("非 synthetic 的用户消息里 synthetic/ignored text part 仍跳过", () => {
    const plan = planOf([
      userMessage("u1", [
        textPart("u1", "hidden", { ignored: true }),
        textPart("u1", "auto", { synthetic: true }),
        textPart("u1", "real"),
      ]),
      assistantMessage("a1", [
        textPart("a1", "ignored-assistant", { ignored: true }),
        textPart("a1", "real"),
      ]),
    ]);
    expect(plan.updates).toEqual([
      {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "real" },
        messageId: "u1",
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "real" },
        messageId: "a1",
      },
    ]);
  });

  it("超长文本截断到上限并加标记", () => {
    const long = "a".repeat(REPLAY_TEXT_MAX_CHARS + 100);
    const plan = planOf([assistantMessage("a1", [textPart("a1", long)])]);
    const text = (plan.updates[0] as { content: { text: string } }).content.text;
    expect(text.length).toBe(REPLAY_TEXT_MAX_CHARS + "…[zcode acp: replay truncated]".length);
    expect(text.startsWith("a".repeat(10))).toBe(true);
    expect(text.endsWith("…[zcode acp: replay truncated]")).toBe(true);
    // 上限之内不加标记。
    const exact = planOf([assistantMessage("a1", [textPart("a1", "a".repeat(50))])]);
    expect((exact.updates[0] as { content: { text: string } }).content.text).toHaveLength(50);
  });

  it("rawInput 超限截断为可解析占位对象；小 input 原样保留", () => {
    const big = { command: "write", body: "x".repeat(REPLAY_TEXT_MAX_CHARS + 500) };
    const plan = planOf([
      assistantMessage("a1", [
        toolPart("a1", "tc-big", "completed", {
          output: "ok",
          title: "T",
          metadata: {},
          input: big,
        }),
      ]),
      assistantMessage("a2", [toolPart("a2", "tc-small", "pending")]),
    ]);
    const bigCall = plan.updates[0] as { rawInput?: unknown };
    expect(bigCall.rawInput).toEqual({
      truncated: true,
      originalChars: JSON.stringify(big).length,
    });
    const smallCall = plan.updates[2] as { rawInput?: unknown };
    expect(smallCall.rawInput).toEqual({ command: "ls" });
  });

  it("重复与空的 toolCallId 退化为 messageId:partIndex，唯一且稳定", () => {
    const plan = planOf([
      assistantMessage("a1", [
        toolPart("a1", "tc-dup", "completed", { output: "1", title: "T", metadata: {} }),
      ]),
      assistantMessage("a2", [
        toolPart("a2", "tc-dup", "completed", { output: "2", title: "T", metadata: {} }),
      ]),
      assistantMessage("a3", [toolPart("a3", "", "pending")]),
      assistantMessage("a4", [toolPart("a4", "", "pending", { raw: "" })]),
    ]);
    expect(
      plan.updates
        .filter((update) => update.sessionUpdate === "tool_call")
        .map((update) => update.toolCallId),
    ).toEqual(["tc-dup", "a2:0", "a3:0", "a4:0"]);
  });

  it("超限截断保留最近 N 条：notice 插在第一条之前，最早的历史被丢弃", () => {
    const messages: unknown[] = [];
    for (let index = 0; index < REPLAY_MAX_UPDATES + 10; index += 1) {
      messages.push(assistantMessage(`a${index}`, [textPart(`a${index}`, `m${index}`)]));
    }
    const plan = planOf(messages);
    expect(plan.truncated).toBe(true);
    expect(plan.updates).toHaveLength(REPLAY_MAX_UPDATES + 1);
    expect(plan.updates[0]).toEqual(REPLAY_TRUNCATED_NOTICE);
    // 保留的是最近的 MAX 条：第一条正文是丢头后剩下的最早一条（m10）。
    expect((plan.updates[1] as { content: { text: string } }).content.text).toBe("m10");
    expect(
      (plan.updates[plan.updates.length - 1] as { content: { text: string } }).content.text,
    ).toBe(`m${REPLAY_MAX_UPDATES + 9}`);
  });

  it("超限截断不切开 tool 配对：保留段首条是孤儿 tool_call_update 时连带丢掉", () => {
    // produced = [tool_call, tool_call_update, chunk × (MAX-1)] = MAX+1 条；
    // slice(-MAX) 恰好把 tool_call 截掉、保留段以孤儿 update 开头。
    const messages: unknown[] = [
      assistantMessage("a-tool", [
        toolPart("a-tool", "tc-orphan", "completed", {
          output: "orphan",
          title: "T",
          metadata: {},
        }),
      ]),
    ];
    for (let index = 0; index < REPLAY_MAX_UPDATES - 1; index += 1) {
      messages.push(assistantMessage(`a${index}`, [textPart(`a${index}`, `m${index}`)]));
    }
    const plan = planOf(messages);
    expect(plan.truncated).toBe(true);
    // notice + (MAX-1) 条正文：孤儿 update 连同被截掉的 tool_call 一并消失。
    expect(plan.updates).toHaveLength(REPLAY_MAX_UPDATES);
    expect(plan.updates[0]).toEqual(REPLAY_TRUNCATED_NOTICE);
    expect(plan.updates.filter((update) => update.sessionUpdate === "tool_call")).toHaveLength(0);
    expect(
      plan.updates.filter((update) => update.sessionUpdate === "tool_call_update"),
    ).toHaveLength(0);
    expect((plan.updates[1] as { content: { text: string } }).content.text).toBe("m0");
  });

  it("tool_call 补 name/locations/diff：快照字段名（part.tool / state.input）转成同一套纯函数输入", () => {
    const editPart = {
      partId: "p1",
      messageId: "a1",
      sessionId: "s",
      type: "tool",
      callId: "tc-edit",
      tool: "Edit",
      state: {
        status: "running",
        input: { file_path: "src/a.ts", old_string: "before", new_string: "after" },
        title: "Edit a.ts",
        startedAt: 1,
      },
    };
    // 无 cwd：relative path 无法转绝对路径，locations/diff 都不产出（不报错）。
    // 注意 assistantMessage 的 info.path.cwd 是 /tmp（逐消息 cwd），要构造「完全
    // 没有 cwd」的快照才能覆盖缺省分支。
    const noCwdPart = { ...editPart };
    const noCwdMessage = {
      // info 不带 path：schema 上 assistant 必填，但桥是宽松读取（只看有没有 cwd）。
      info: { messageId: "a1", sessionId: "s", role: "assistant" },
      parts: [noCwdPart],
    };
    const withoutCwd = planOf([noCwdMessage]);
    expect(withoutCwd.updates[0]).toMatchObject({ name: "Edit", kind: "edit" });
    expect(withoutCwd.updates[0]).not.toHaveProperty("locations");
    expect(withoutCwd.updates[0]).not.toHaveProperty("content");
    // 会话级 cwd 回退：消息没有 info.path 时用 options.cwd。
    const withCwd = buildSessionReplayPlan({ messages: [noCwdMessage] }, { cwd: "/workspace/p" });
    expect(withCwd.updates[0]).toMatchObject({
      name: "Edit",
      locations: [{ path: "/workspace/p/src/a.ts" }],
      content: [
        { type: "diff", path: "/workspace/p/src/a.ts", oldText: "before", newText: "after" },
      ],
    });
  });

  it("逐消息 cwd 优先于会话级 cwd：两条消息各按自己的 info.path.cwd 解析相对路径", () => {
    // 会话级 cwd 与两条 assistant 消息的 cwd 都不同：优先级一旦调换（会话级优先），
    // 这里的断言就会全部落到 /session 下。
    const editPart = (callId: string): Record<string, unknown> => ({
      partId: `${callId}-p`,
      messageId: `m-${callId}`,
      sessionId: "s",
      type: "tool",
      callId,
      tool: "Edit",
      state: {
        status: "completed",
        input: { file_path: "src/a.ts", old_string: "before", new_string: "after" },
        output: "edited",
        title: "Edit a.ts",
        metadata: {},
        startedAt: 1,
        completedAt: 2,
      },
    });
    const withPath = (messageId: string, cwd: string, callId: string) => ({
      info: {
        messageId,
        sessionId: "s",
        role: "assistant",
        time: { created: 2, completed: 3 },
        parentMessageId: "u1",
        agent: "main",
        path: { cwd, root: cwd },
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [editPart(callId)],
    });
    const plan = buildSessionReplayPlan(
      {
        messages: [
          withPath("m-outer", "/proj", "tc-outer"),
          withPath("m-inner", "/proj/sub", "tc-inner"),
        ],
      },
      { cwd: "/session" },
    );
    const calls = plan.updates.filter((update) => update.sessionUpdate === "tool_call");
    expect(calls.map((call) => call.toolCallId)).toEqual(["tc-outer", "tc-inner"]);
    // 各自按所属消息的 cwd 解析（不是会话级 /session，也不是彼此的值）。
    expect(calls[0]!.locations).toEqual([{ path: "/proj/src/a.ts" }]);
    expect(calls[0]!.content).toEqual([
      { type: "diff", path: "/proj/src/a.ts", oldText: "before", newText: "after" },
    ]);
    expect(calls[1]!.locations).toEqual([{ path: "/proj/sub/src/a.ts" }]);
    expect(calls[1]!.content).toEqual([
      { type: "diff", path: "/proj/sub/src/a.ts", oldText: "before", newText: "after" },
    ]);
    // 终态 update 的 diff 用同一基准（替换语义下必须与首条一致）。
    const updates = plan.updates.filter((update) => update.sessionUpdate === "tool_call_update");
    expect(updates.map((update) => (update.content as Array<{ path: string }>)[0]!.path)).toEqual([
      "/proj/src/a.ts",
      "/proj/sub/src/a.ts",
    ]);
  });

  it("计划补回：todos 非空末尾补 plan_update，空数组补 plan_removed，键缺失不发", () => {
    const todos = [
      { content: "Inspect", status: "completed", priority: "high" },
      { content: "Wire", status: "in_progress", priority: "medium" },
    ];
    const withTodos = planOf([assistantMessage("a1", [textPart("a1", "hi")])], { todos });
    expect(kindList(withTodos)).toEqual(["agent_message_chunk", "plan_update"]);
    expect(withTodos.updates[1]).toMatchObject({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "zcode-todos",
        entries: [
          { content: "Inspect", priority: "high", status: "completed" },
          { content: "Wire", priority: "medium", status: "in_progress" },
        ],
      },
    });
    const cleared = planOf([], { todos: [] });
    expect(cleared.updates).toEqual([{ sessionUpdate: "plan_removed", planId: "zcode-todos" }]);
    const noKey = buildSessionReplayPlan({ messages: [] });
    expect(noKey.updates).toEqual([]);
    expect(noKey.truncated).toBe(false);
  });
});

// ============================================================
// 集成：fake app-server replay 场景（session/read 与 session/resume 返回同一份
// 带 messages[]/todos 的快照；read 期间还推送一条实时增量供缓冲窗口用例消费；
// 回放序列见 fixtures/fake-app-server.mjs replayMessages）
// ============================================================

function kindOf(update: Record<string, unknown>): string {
  const inner = update.update as { sessionUpdate?: string } | undefined;
  return inner?.sessionUpdate ?? "";
}

function updatesOfKind(harness: Harness, kind: string): Array<Record<string, unknown>> {
  return harness.updates
    .filter((update) => kindOf(update) === kind)
    .map((update) => update.update as Record<string, unknown>);
}

/** fixture 回放场景在客户端侧应看到的回放 update 序列（种类序，末尾为计划补回）。 */
const REPLAY_KIND_SEQUENCE = [
  "user_message_chunk",
  "user_message_chunk",
  "agent_thought_chunk",
  "agent_message_chunk",
  "tool_call",
  "tool_call_update",
  "user_message_chunk",
  "tool_call",
  "tool_call_update",
  "agent_message_chunk",
  "plan_update",
];

describe("acp bridge session replay (fake app-server)", () => {
  let harness: Harness | undefined;
  let active: ActiveSessionHarness | undefined;

  afterEach(() => {
    active?.bridge.dispose();
    active?.finish();
    active = undefined;
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("冷会话 session/load：回放通知全部先于 load 响应，available_commands_update 晚于响应", async () => {
    // 时间线：onUpdate 与 RESPONSE 标记同列——回放通知必须全部落在 RESPONSE 之前。
    // 冷路径无 read（无 live 增量）；resume echo 挂 sess_fake_1 名下直发（buffer
    // 只挂 sess_cold_1），load 的 subscribe echo 入 sess_cold_1 的缓冲、flush 在
    // 回放之后。
    const timeline: string[] = [];
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      onUpdate: (update) => timeline.push(kindOf(update)),
    });
    await harness.sessionIdPromise;
    // session/new 激活后置的 available_commands_update（setImmediate）先落地，
    // 时间线里只保留 load 阶段的通知。
    await new Promise((resolve) => setTimeout(resolve, 50));
    timeline.length = 0;
    const loadPromise = harness.request("session/load", {
      sessionId: "sess_cold_1",
      cwd: process.cwd(),
      mcpServers: [],
    });
    void loadPromise.then(
      () => timeline.push("RESPONSE"),
      () => timeline.push("RESPONSE"),
    );
    const loaded = (await loadPromise) as { modes?: { currentModeId?: string } };
    expect(loaded.modes?.currentModeId).toBe("build");
    // setImmediate 的 available_commands_update 需要一个宏任务间隔。
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(timeline).toEqual([
      "agent_message_chunk", // resume echo（挂 sess_fake_1 名下，直发）
      ...REPLAY_KIND_SEQUENCE,
      "agent_message_chunk", // load 的 subscribe echo（回放窗口缓冲，flush 补发）
      "RESPONSE",
      "available_commands_update",
    ]);

    // 回放内容逐条断言（外层参数带 sessionId；echo JSON 剔除）。
    const sessionId = "sess_cold_1";
    const outer = (update: Record<string, unknown>) => ({ sessionId, update });
    const userChunks = updatesOfKind(harness, "user_message_chunk");
    expect(userChunks.map((update) => update.content)).toEqual([
      { type: "text", text: "load me" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
      { type: "text", text: "second question" },
    ]);
    // messageId 与 content 平级（SDK ContentChunk），按消息归组。
    expect(userChunks.map((update) => update.messageId)).toEqual(["mu1", "mu1", "mu2"]);
    // 外层参数带 sessionId（updates 里 session/new 阶段的 echo 在前，按种类定位）。
    expect(harness.updates.find((update) => kindOf(update) === "user_message_chunk")).toEqual(
      outer(userChunks[0]!),
    );
    expect(updatesOfKind(harness, "agent_thought_chunk")).toEqual([
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking" },
        messageId: "ma1",
      },
    ]);
    const agentTexts = updatesOfKind(harness, "agent_message_chunk")
      .map((update) => (update.content as { text?: string }).text ?? "")
      .filter((text) => !text.includes(`"tag":"requests"`));
    expect(agentTexts).toEqual(["answer one", "failed to run"]);
    // 计划补回：快照 todos 非空 → 回放末尾一条 plan_update。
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

    // tool_call 与 tool_call_update 的 id 一致、顺序正确，终态内容逐字段核对。
    const toolCalls = updatesOfKind(harness, "tool_call");
    expect(toolCalls.map((update) => update.toolCallId)).toEqual(["tc-r1", "tc-r2"]);
    expect(toolCalls[0]).toMatchObject({
      toolCallId: "tc-r1",
      title: "List files",
      kind: "execute",
      status: "completed",
      rawInput: { command: "ls" },
      rawOutput: "a.txt",
    });
    expect(toolCalls[1]).toMatchObject({
      toolCallId: "tc-r2",
      status: "failed",
      rawOutput: "boom",
    });
    const toolUpdates = updatesOfKind(harness, "tool_call_update");
    expect(toolUpdates.map((update) => update.toolCallId)).toEqual(["tc-r1", "tc-r2"]);
    expect(toolUpdates[0]).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-r1",
      name: "Bash",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "a.txt" } }],
    });
    expect(toolUpdates[1]).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-r2",
      name: "Bash",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "boom" } }],
    });
  });

  it("同一会话第二次 session/load（已在本地表）：仍收到完整回放，且不再 resume", async () => {
    active = await connectActiveSession({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = active.session.sessionId;
    // SDK 客户端在 session/new 响应时已把 sessionId attach 到 SessionUpdateRouter：
    // 第二次 load 的回放通知（先于响应到达）不会被路由层丢弃，可从 nextUpdate()
    // 依次读出——这正是「已在本地表也要回放」的可路由性证据。先把 session/new
    // 激活后置的 available_commands_update 排出队列（带超时保护，队列空即快速失败）。
    const queued = await Promise.race([
      active.session.nextUpdate(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("no session/new update queued")), 5000),
      ),
    ]);
    expect(kindOf({ update: (queued as ActiveSessionMessage).update })).toBe(
      "available_commands_update",
    );
    const loadPromise = active.request("session/load", {
      sessionId,
      cwd: process.cwd(),
      mcpServers: [],
    });
    const raced = await Promise.race([
      loadPromise.then(() => "response" as const),
      active.session.nextUpdate().then((message: ActiveSessionMessage) => ({ message })),
    ]);
    // 第一条回放必须先于响应到达；退化成「已在本地表直接返回缓存」的实现会让
    // race 直接落到 response 分支。
    expect(raced).not.toBe("response");
    const messages: ActiveSessionMessage[] = [(raced as { message: ActiveSessionMessage }).message];
    for (;;) {
      if (messages.length >= REPLAY_KIND_SEQUENCE.length) break;
      const message = await Promise.race([
        loadPromise.then(
          () => "response" as const,
          () => "response" as const,
        ),
        active.session.nextUpdate().then((message: ActiveSessionMessage) => ({ message })),
      ]);
      if (message === "response") break;
      messages.push(message.message);
    }
    expect(messages.map((message) => kindOf({ update: message.update }))).toEqual(
      REPLAY_KIND_SEQUENCE,
    );
    const loaded = (await loadPromise) as { modes?: { currentModeId?: string } };
    expect(loaded.modes?.currentModeId).toBe("build");

    // 内容抽查：tool 序列与冷路径一致（同快照）。
    const toolCallIds = messages
      .filter(
        (message) => (message.update as { sessionUpdate?: string }).sessionUpdate === "tool_call",
      )
      .map((message) => (message.update as { toolCallId?: string }).toolCallId);
    expect(toolCallIds).toEqual(["tc-r1", "tc-r2"]);
  });

  it("已在本地表的 load：走 session/read（非 resume）、回放、不重发 available_commands_update", async () => {
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const commandsBefore = updatesOfKind(harness, "available_commands_update").length;
    // session/new 建立的会话已在本地表：两次 load 都不发 session/resume，各自发
    // session/read 并回放当前消息。
    await harness.request("session/load", { sessionId, cwd: process.cwd(), mcpServers: [] });
    await harness.request("session/load", { sessionId, cwd: process.cwd(), mcpServers: [] });
    // 最后一条 echo 携带累计请求表（echo 先于 read 响应写出，await 后已到达；
    // 轮询兜底 wire 抖动）。
    let requests: Array<{ method: string }> = [];
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const chunks = updatesOfKind(harness, "agent_message_chunk")
        .map((update) => (update.content as { text?: string }).text ?? "")
        .filter((text) => text.includes(`"tag":"requests"`));
      const lastEcho = chunks[chunks.length - 1] ?? "";
      if (lastEcho) {
        requests = (JSON.parse(lastEcho) as { requests: Array<{ method: string }> }).requests;
        if (requests.filter((request) => request.method === "session/read").length >= 2) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const methods = requests.map((request) => request.method);
    expect(methods.filter((method) => method === "session/resume")).toHaveLength(0);
    expect(methods.filter((method) => method === "session/read")).toHaveLength(2);
    // 回放重新发出（快照带 messages）：两次 load × 3 条用户 chunk（文本 + 图片 +
    // 第二条用户文本）。
    expect(updatesOfKind(harness, "user_message_chunk")).toHaveLength(6);
    // 已激活路径不重发 available_commands_update（维持旧短路行为的通知边界）。
    expect(updatesOfKind(harness, "available_commands_update")).toHaveLength(commandsBefore);
  });

  it("已激活会话 load：read 期间的实时增量排在回放之后、响应之前（缓冲窗口）", async () => {
    const timeline: string[] = [];
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      onUpdate: (update) => timeline.push(kindOf(update)),
    });
    const sessionId = await harness.sessionIdPromise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    timeline.length = 0;
    // fixture 的 session/read 处理中、应答前推一条实时增量（live during read），
    // read echo 与该增量都落在回放窗口内：无缓冲的实现在 await 期间直发，二者会
    // 排到历史之前。
    const loadPromise = harness.request("session/load", {
      sessionId,
      cwd: process.cwd(),
      mcpServers: [],
    });
    void loadPromise.then(
      () => timeline.push("RESPONSE"),
      () => timeline.push("RESPONSE"),
    );
    await loadPromise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(timeline).toEqual([
      ...REPLAY_KIND_SEQUENCE,
      "agent_message_chunk", // read echo（回放窗口缓冲）
      "agent_message_chunk", // live during read（回放窗口缓冲）
      // 已激活路径不重发 available_commands_update（session/new 时已发）。
      "RESPONSE",
    ]);
    // live 增量的内容确实到达（排在历史之后）。
    const liveTexts = updatesOfKind(harness, "agent_message_chunk")
      .map((update) => (update.content as { text?: string }).text ?? "")
      .filter((text) => text === "live during read");
    expect(liveTexts).toHaveLength(1);
  });

  it("read 失败回退冷路径：第二次 load 的 session/read 报错后 resume 重激活并回放", async () => {
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    // 第一次 load sess_read_fail：冷路径 resume 成功、进本地表、回放。
    await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 第二次 load：走 session/read → fixture 报 sessionUnavailable → 桥回退冷路径
    // （resume 重激活）→ 成功并回放；不向客户端报 -32602。
    const loaded = (await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    })) as { modes?: { currentModeId?: string } };
    expect(loaded.modes?.currentModeId).toBe("build");
    let requests: Array<{ method: string }> = [];
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const chunks = updatesOfKind(harness, "agent_message_chunk")
        .map((update) => (update.content as { text?: string }).text ?? "")
        .filter((text) => text.includes(`"tag":"requests"`));
      const lastEcho = chunks[chunks.length - 1] ?? "";
      if (lastEcho) {
        requests = (JSON.parse(lastEcho) as { requests: Array<{ method: string }> }).requests;
        if (requests.filter((request) => request.method === "session/read").length >= 1) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const methods = requests.map((request) => request.method);
    // read 恰一次（失败的这次）；resume 两次（首次冷路径 + 回退）。
    expect(methods.filter((method) => method === "session/read")).toHaveLength(1);
    expect(methods.filter((method) => method === "session/resume")).toHaveLength(2);
    // 两次回放（冷路径 + 回退）× 3 条用户 chunk。
    expect(updatesOfKind(harness, "user_message_chunk")).toHaveLength(6);
  });

  it("回合运行中 read 回退冷路径：prompt 句柄迁到新 state，回合结束后正常结算", async () => {
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      extraArgs: ["--pending-turn"],
    });
    await harness.sessionIdPromise;
    // 1) 冷 load sess_read_fail 进本地表。
    await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 2) 回合挂起（fixture --pending-turn：400ms 后才 turn.completed）。
    const promptPromise = harness.prompt("sess_read_fail", "run");
    // 等 session/send 已到达（回合确定在运行中）再发起 load。
    let sendSeen = false;
    for (let attempt = 0; attempt < 50 && !sendSeen; attempt += 1) {
      const chunks = updatesOfKind(harness, "agent_message_chunk")
        .map((update) => (update.content as { text?: string }).text ?? "")
        .filter((text) => text.includes(`"tag":"requests"`));
      sendSeen = (chunks[chunks.length - 1] ?? "").includes(`"method":"session/send"`);
      if (!sendSeen) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(sendSeen).toBe(true);
    // 3) 回合运行中第二次 load：read 报错 → 回退冷路径激活（旧 state 被新 state
    // 覆盖）→ prompt 句柄必须迁到新 state。
    await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 4) fixture 的 400ms 定时器发 turn.completed：迁移后的句柄必须结算 prompt
    // （无迁移的实现只能等 10 分钟兜底，用例 15s 超时失败）。
    const result = await promptPromise;
    expect(result).toEqual({ stopReason: "end_turn" });
    // 回合正文也经（迁移后的）会话表转发到客户端。
    const texts = updatesOfKind(harness, "agent_message_chunk")
      .map((update) => (update.content as { text?: string }).text ?? "")
      .filter((text) => text === "late answer");
    expect(texts).toHaveLength(1);
  });

  it("load 失败（read 与回退 resume 都失败）：报错后窗口已清理，实时更新恢复直发", async () => {
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    // 冷 load sess_both_fail（fixture：resume 第一次成功、进本地表）。
    await harness.request("session/load", {
      sessionId: "sess_both_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 第二次 load：read 报错 → 回退 resume 也报错 → load 报 -32602。
    const error = await harness
      .request("session/load", {
        sessionId: "sess_both_fail",
        cwd: process.cwd(),
        mcpServers: [],
      })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    // 失败路径必须清理回放窗口（变异：去掉失败路径 flush → 实时更新永久入队不发，
    // 下面的 chunk 断言拿不到「live answer」）。
    const promptResult = await harness.prompt("sess_both_fail", "hi");
    expect(promptResult).toEqual({ stopReason: "end_turn" });
    const texts = updatesOfKind(harness, "agent_message_chunk")
      .map((update) => (update.content as { text?: string }).text ?? "")
      .filter((text) => text === "live answer");
    expect(texts).toHaveLength(1);
  });

  it("模型绑定慢于窗口 flush：命令目录重排到 load 响应之后（不插到历史之前）", async () => {
    const timeline: string[] = [];
    harness = connectBridge({
      scenario: "replay",
      settings: "unbound", // M0：current 缺失 → activate 内 bindSessionModelIfUnbound
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      extraArgs: ["--slow-bind"], // fixture 的 setModel 延迟 80ms 应答
      onUpdate: (update) => timeline.push(kindOf(update)),
    });
    await harness.sessionIdPromise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    timeline.length = 0;
    const loadPromise = harness.request("session/load", {
      sessionId: "sess_cold_1",
      cwd: process.cwd(),
      mcpServers: [],
    });
    void loadPromise.then(
      () => timeline.push("RESPONSE"),
      () => timeline.push("RESPONSE"),
    );
    await loadPromise;
    // setModel 80ms + 重排的命令目录需要一个宏任务间隔。
    await new Promise((resolve) => setTimeout(resolve, 200));
    // 绑定慢时 activate 的 setImmediate 落在窗口关闭前：必须重排，命令目录不得
    // 插到回放之前（变异：维持直发 → timeline 以 available_commands_update 开头）。
    expect(timeline).toEqual([
      "agent_message_chunk", // resume echo（挂 sess_fake_1 名下，直发）
      ...REPLAY_KIND_SEQUENCE,
      "agent_message_chunk", // subscribe echo（窗口缓冲，flush 补发）
      "agent_message_chunk", // setModel echo（窗口缓冲，flush 补发）
      "RESPONSE",
      "available_commands_update", // 窗口关闭后重排直发（响应之后）
    ]);
  });

  it("session/resume：不回放任何历史，响应之后才发 available_commands_update", async () => {
    const timeline: string[] = [];
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      onUpdate: (update) => timeline.push(kindOf(update)),
    });
    await harness.sessionIdPromise;
    // session/new 激活后置的 available_commands_update 先落地，时间线里只保留
    // resume 阶段的通知。
    await new Promise((resolve) => setTimeout(resolve, 50));
    timeline.length = 0;
    const resumePromise = harness.request("session/resume", {
      sessionId: "sess_resumed_1",
      cwd: process.cwd(),
      mcpServers: [],
    });
    void resumePromise.then(
      () => timeline.push("RESPONSE"),
      () => timeline.push("RESPONSE"),
    );
    const resumed = (await resumePromise) as { modes?: { currentModeId?: string } };
    expect(resumed.modes?.currentModeId).toBe("build");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 快照带 messages/todos（replay 场景）但 resume 不回放：RESPONSE 之前不得有
    // 任何 session/update；之后只有激活后置的 available_commands_update。
    expect(timeline).toEqual(["RESPONSE", "available_commands_update"]);
    expect(updatesOfKind(harness, "user_message_chunk")).toEqual([]);
    expect(updatesOfKind(harness, "tool_call")).toEqual([]);
    expect(updatesOfKind(harness, "plan_update")).toEqual([]);
  });
});

describe("acp bridge session replay: 单条通知体积（replay-oversize 场景）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("历史里 200KB Write + 三文件 ApplyPatch：回放 diff 按回放上限截断，单条通知不膨胀", async () => {
    harness = connectBridge({
      scenario: "replay-oversize",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    await harness.sessionIdPromise;
    await harness.request("session/load", {
      sessionId: "sess_replay_oversize",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 单条 session/update 的明确上限：每条 diff 的 newText 不超过回放文本上限
    // （20000 字节），一条通知最多携带该调用的文件数条 diff（样本里 ApplyPatch 3 个
    // 文件 → ≤ 60KB），连同结构与 rawInput/rawOutput 余量，取 64KiB 为硬上限。
    // 不截断时：单次 200KB Write 就有 65KB+，三文件 ApplyPatch 会到 ~390KB。
    const MAX_NOTIFICATION_BYTES = 64 * 1024;
    const oversize = harness.updates.filter(
      (update) => Buffer.byteLength(JSON.stringify(update), "utf8") > MAX_NOTIFICATION_BYTES,
    );
    expect(oversize.map((update) => (update.update as { toolCallId?: string }).toolCallId)).toEqual(
      [],
    );
    // diff 确实被截断（带 truncated 标记），且内容不是原文 200KB。
    const write = updatesOfKind(harness, "tool_call").find(
      (update) => update.toolCallId === "tc-big-write",
    )!;
    const writeDiff = (write.content as Array<Record<string, unknown>>)[0]!;
    // Write 的 diff 不带 patchKind（只有 ApplyPatch 段才标），只带截断标记。
    expect((writeDiff._meta as { zcode?: Record<string, unknown> }).zcode).toEqual({
      truncated: true,
    });
    expect(Buffer.byteLength(String(writeDiff.newText), "utf8")).toBeLessThanOrEqual(20000);
    // 三文件 ApplyPatch：每条 diff 各自截断，整条通知仍在预算内。
    const patch = updatesOfKind(harness, "tool_call").find(
      (update) => update.toolCallId === "tc-big-patch",
    )!;
    const patchDiffs = patch.content as Array<Record<string, unknown>>;
    expect(patchDiffs).toHaveLength(3);
    for (const entry of patchDiffs) {
      expect(Buffer.byteLength(String(entry.newText), "utf8")).toBeLessThanOrEqual(20000);
      expect((entry._meta as { zcode?: Record<string, unknown> }).zcode).toMatchObject({
        truncated: true,
        patchKind: "add",
      });
    }
  });
});

describe("acp bridge session replay: tool_call 信息量（replay-tools 场景）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("回放补 name/locations/diff：快照 tool part 的字段名与 wire 不同，按 cwd 转绝对路径", async () => {
    harness = connectBridge({
      scenario: "replay-tools",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    await harness.sessionIdPromise;
    // 冷会话 load：resume 快照带 replayToolMessages 的历史，回放在响应前逐条发出。
    await harness.request("session/load", {
      sessionId: "sess_replay_tools",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 基准是**所属消息**的 info.path.cwd（replay-tools 的 ta1 消息记的是
    // /tmp/fake/sub——Bash cd 之后的当轮执行目录），不是会话级 /tmp/fake，也不是
    // 请求里的 process.cwd()：core 的 Bash 成功后会改会话 cwd，逐消息记录更准。
    const cwd = "/tmp/fake/sub";
    expect(process.cwd()).not.toBe(cwd);
    const calls = updatesOfKind(harness, "tool_call");
    expect(calls.map((update) => update.toolCallId)).toEqual([
      "tc-h-edit",
      "tc-h-write",
      "tc-h-patch",
      "tc-h-read",
    ]);
    // name 取 part.tool；locations / diff 与实时路径共用同一套纯函数。
    expect(calls[0]).toMatchObject({
      name: "Edit",
      kind: "edit",
      locations: [{ path: `${cwd}/src/a.ts` }],
      content: [{ type: "diff", path: `${cwd}/src/a.ts`, oldText: "before", newText: "after" }],
    });
    expect(calls[1]).toMatchObject({
      name: "Write",
      locations: [{ path: `${cwd}/src/b.ts` }],
      content: [{ type: "diff", path: `${cwd}/src/b.ts`, newText: "fresh\n" }],
    });
    // Write 的 diff 只有 newText（旧内容在 input 里没有）。
    expect((calls[1]!.content as Array<Record<string, unknown>>)[0]).not.toHaveProperty("oldText");
    expect(calls[2]).toMatchObject({
      name: "ApplyPatch",
      kind: "edit",
      // Move 目标也算一条 location。
      locations: [{ path: `${cwd}/src/a.ts` }, { path: `${cwd}/src/moved.ts` }],
    });
    expect(calls[2]!.content).toEqual([
      {
        type: "diff",
        path: `${cwd}/src/a.ts`,
        oldText: "keep\nold\n",
        newText: "keep\nnew\n",
        _meta: { zcode: { moveTo: `${cwd}/src/moved.ts`, patchKind: "update" } },
      },
    ]);
    // Read：line 取 input.offset。
    expect(calls[3]).toMatchObject({
      name: "Read",
      kind: "read",
      locations: [{ path: `${cwd}/src/a.ts`, line: 3 }],
    });
    expect(calls[3]).not.toHaveProperty("content");
    // 终态 update 同样带 name（回放直接从 part 取值，不依赖缓存）。
    const updates = updatesOfKind(harness, "tool_call_update");
    expect(updates.map((update) => [update.toolCallId, update.name])).toEqual([
      ["tc-h-edit", "Edit"],
      ["tc-h-write", "Write"],
      ["tc-h-patch", "ApplyPatch"],
      ["tc-h-read", "Read"],
    ]);
    // 终态 content 是替换语义：回放的文本 content 必须把首条 diff 保留在前面。
    const editUpdate = updates.find((update) => update.toolCallId === "tc-h-edit")!;
    expect(editUpdate.content).toEqual([
      { type: "diff", path: `${cwd}/src/a.ts`, oldText: "before", newText: "after" },
      { type: "content", content: { type: "text", text: "edited" } },
    ]);
    const patchUpdate = updates.find((update) => update.toolCallId === "tc-h-patch")!;
    expect(patchUpdate.content).toEqual([
      {
        type: "diff",
        path: `${cwd}/src/a.ts`,
        oldText: "keep\nold\n",
        newText: "keep\nnew\n",
        _meta: { zcode: { moveTo: `${cwd}/src/moved.ts`, patchKind: "update" } },
      },
      { type: "content", content: { type: "text", text: "patched" } },
    ]);
    // 无 diff 的工具（Read）终态 content 保持纯文本。
    const readUpdate = updates.find((update) => update.toolCallId === "tc-h-read")!;
    expect(readUpdate.content).toEqual([
      { type: "content", content: { type: "text", text: "line 3" } },
    ]);
  });
});
