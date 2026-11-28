import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_SCENARIOS_CAPABILITIES,
  connectBridge,
  sessionUpdateKinds,
  type Harness,
} from "./helpers/acp-bridge-harness.js";

// tool_call 信息量补全的桥集成测试（fake app-server 的 tool-enrichment /
// permission-edit 场景）：真实 live 序列是 model.streaming(tool_call)（完整 input）
// → tool.updated(scheduled)（不带 input）→ started → result（**不带 toolName**）。
// 桥要在首条 tool_call 上补 name / locations / content(diff)，终态 update 补 name；
// 权限请求的 toolCall 同样带这三项（客户端的授权弹窗据此显示改动）。
// 路径断言用 process.cwd() 作基准：夹具发的是相对路径，桥按会话 cwd 转成绝对路径。
vi.setConfig({ testTimeout: 15_000, retry: 2 });

const CWD = process.cwd();

function updatesOfKind(harness: Harness, kind: string): Array<Record<string, unknown>> {
  return harness.updates
    .filter((update) => (update.update as { sessionUpdate?: string })?.sessionUpdate === kind)
    .map((update) => update.update as Record<string, unknown>);
}

function toolCallById(harness: Harness, toolCallId: string): Record<string, unknown> {
  const call = updatesOfKind(harness, "tool_call").find(
    (update) => update.toolCallId === toolCallId,
  );
  if (!call) throw new Error(`no tool_call for ${toolCallId}`);
  return call;
}

function terminalUpdateById(harness: Harness, toolCallId: string): Record<string, unknown> {
  const updates = updatesOfKind(harness, "tool_call_update").filter(
    (update) => update.toolCallId === toolCallId,
  );
  const terminal = updates.find(
    (update) => update.status === "completed" || update.status === "failed",
  );
  if (!terminal) throw new Error(`no terminal tool_call_update for ${toolCallId}`);
  return terminal;
}

describe("acp bridge tool_call enrichment (fake app-server)", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("Edit / Write / ApplyPatch / Read / Bash 的首条 tool_call 带 name/locations/diff，终态带 name", async () => {
    harness = connectBridge({
      scenario: "tool-enrichment",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "edit stuff");
    expect(result).toEqual({ stopReason: "end_turn" });

    // 同一 toolCallId 的首条恒为 tool_call，其余为增量（既有顺序约定不变）：
    // 每个工具 = 1 条 tool_call + started/result 两条 tool_call_update。
    const kinds = sessionUpdateKinds(harness);
    expect(kinds.filter((kind) => kind === "tool_call")).toHaveLength(5);
    expect(kinds.filter((kind) => kind === "tool_call_update")).toHaveLength(10);

    // Edit：name 原样、locations 取 file_path、content 是 old/new 的 diff。
    const edit = toolCallById(harness, "tc-edit");
    expect(edit).toMatchObject({
      title: "Edit call",
      name: "Edit",
      kind: "edit",
      status: "pending",
      rawInput: { file_path: "src/a.ts", old_string: "before", new_string: "after" },
      locations: [{ path: `${CWD}/src/a.ts` }],
      content: [{ type: "diff", path: `${CWD}/src/a.ts`, oldText: "before", newText: "after" }],
    });

    // Write：diff 只有 newText（旧内容 input 里没有）。
    const write = toolCallById(harness, "tc-write");
    expect(write).toMatchObject({
      name: "Write",
      kind: "edit",
      locations: [{ path: `${CWD}/src/b.ts` }],
      content: [{ type: "diff", path: `${CWD}/src/b.ts`, newText: "fresh\n" }],
    });
    expect((write.content as Array<Record<string, unknown>>)[0]).not.toHaveProperty("oldText");

    // ApplyPatch：每段文件一条 diff（Move 用原路径 + _meta.zcode.moveTo），
    // locations 覆盖原路径、Move 目标与 Add/Delete 的文件。
    const patch = toolCallById(harness, "tc-patch");
    expect(patch.kind).toBe("edit");
    expect(patch.locations).toEqual([
      { path: `${CWD}/src/a.ts` },
      { path: `${CWD}/src/moved.ts` },
      { path: `${CWD}/src/new.ts` },
      { path: `${CWD}/src/gone.ts` },
    ]);
    expect(patch.content).toEqual([
      {
        type: "diff",
        path: `${CWD}/src/a.ts`,
        oldText: "keep\nold\n",
        newText: "keep\nnew\n",
        _meta: { zcode: { moveTo: `${CWD}/src/moved.ts`, patchKind: "update" } },
      },
      {
        type: "diff",
        path: `${CWD}/src/new.ts`,
        newText: "hello\n",
        _meta: { zcode: { patchKind: "add" } },
      },
      {
        type: "diff",
        path: `${CWD}/src/gone.ts`,
        oldText: "",
        newText: "",
        // Delete 的双空串 diff 靠 patchKind 才能被客户端识别为删除。
        _meta: { zcode: { patchKind: "delete" } },
      },
    ]);

    // Read：locations 带 line（offset 是 ≥1 的整数），不产出 diff。
    const read = toolCallById(harness, "tc-read");
    expect(read).toMatchObject({
      name: "Read",
      kind: "read",
      locations: [{ path: `${CWD}/src/a.ts`, line: 7 }],
    });
    expect(read).not.toHaveProperty("content");

    // Bash：没有已知文件路径，只有 name（不产出 locations / diff）。
    const bash = toolCallById(harness, "tc-bash");
    expect(bash).toMatchObject({ name: "Bash", kind: "execute" });
    expect(bash).not.toHaveProperty("locations");
    expect(bash).not.toHaveProperty("content");

    // 终态 tool_call_update 的 content 是「替换」语义（SDK ToolCallUpdate 注释）：
    // 文本 content 必须把首条的 diff 条目保留在前面，否则客户端看不到改动。
    const editTerminal = terminalUpdateById(harness, "tc-edit");
    expect(editTerminal.content).toEqual([
      { type: "diff", path: `${CWD}/src/a.ts`, oldText: "before", newText: "after" },
      { type: "content", content: { type: "text", text: "edited" } },
    ]);
    const patchTerminal = terminalUpdateById(harness, "tc-patch");
    expect(patchTerminal.content).toEqual([
      {
        type: "diff",
        path: `${CWD}/src/a.ts`,
        oldText: "keep\nold\n",
        newText: "keep\nnew\n",
        _meta: { zcode: { moveTo: `${CWD}/src/moved.ts`, patchKind: "update" } },
      },
      {
        type: "diff",
        path: `${CWD}/src/new.ts`,
        newText: "hello\n",
        _meta: { zcode: { patchKind: "add" } },
      },
      {
        type: "diff",
        path: `${CWD}/src/gone.ts`,
        oldText: "",
        newText: "",
        _meta: { zcode: { patchKind: "delete" } },
      },
      { type: "content", content: { type: "text", text: "patched" } },
    ]);
    // 没有 diff 的工具（Read / Bash）行为不变：终态 content 只有文本。
    expect(terminalUpdateById(harness, "tc-read").content).toEqual([
      { type: "content", content: { type: "text", text: "line 7" } },
    ]);
    expect(terminalUpdateById(harness, "tc-bash").content).toEqual([
      { type: "content", content: { type: "text", text: "a.ts" } },
    ]);

    // 终态 tool_call_update 带 name（result 事件本身没有 toolName，靠 id 回查）。
    for (const toolCallId of ["tc-edit", "tc-write", "tc-patch", "tc-read", "tc-bash"]) {
      expect(terminalUpdateById(harness, toolCallId)).toMatchObject({
        name:
          toolCallId === "tc-bash"
            ? "Bash"
            : toolCallId === "tc-read"
              ? "Read"
              : toolCallId === "tc-patch"
                ? "ApplyPatch"
                : toolCallId === "tc-write"
                  ? "Write"
                  : "Edit",
        status: "completed",
      });
    }
  });

  it("progress 的 content 也保留 diff（ToolCallUpdate.content 是替换语义）", async () => {
    harness = connectBridge({
      scenario: "tool-progress-diff",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "patch it");
    const progress = updatesOfKind(harness, "tool_call_update").find(
      (update) => update.status === undefined && update.content !== undefined,
    );
    expect(progress).toBeDefined();
    // diff 在前、进度文本在后：客户端整体替换 content 时 diff 不会丢。
    expect(progress!.content).toEqual([
      { type: "diff", path: `${CWD}/src/a.ts`, oldText: "before", newText: "after" },
      { type: "content", content: { type: "text", text: "half way\n" } },
    ]);
  });

  it("会话 cwd 以快照的 session.workspace.workspacePath 为准（请求 cwd 只兜底）", async () => {
    harness = connectBridge({
      scenario: "tool-snapshot-cwd",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "edit");
    const call = toolCallById(harness, "tc-cwd");
    // 夹具快照的 workspacePath 是 /tmp/fake-session-cwd（≠ 请求的 process.cwd()）：
    // bootstrap 的 resolveResumeWorkspaceRef 会回落到持久化目录，相对路径基准同理。
    expect(call.locations).toEqual([{ path: "/tmp/fake-session-cwd/src/a.ts" }]);
    expect(call.content).toEqual([
      {
        type: "diff",
        path: "/tmp/fake-session-cwd/src/a.ts",
        oldText: "before",
        newText: "after",
      },
    ]);
    // 终态同样按会话 cwd 保留 diff。
    expect(terminalUpdateById(harness, "tc-cwd").content).toEqual([
      {
        type: "diff",
        path: "/tmp/fake-session-cwd/src/a.ts",
        oldText: "before",
        newText: "after",
      },
      { type: "content", content: { type: "text", text: "ok" } },
    ]);
  });

  it("乱序（result 先到、scheduled 后到）：后到的创建分支建实体并从 model.streaming 回填 input", async () => {
    harness = connectBridge({
      scenario: "tool-out-of-order",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "go");
    const updates = updatesOfKind(harness, "tool_call_update");
    // 先到的 result 没有 toolName → 终态 update 不带 name（此时缓存里也还没有）。
    expect(updates[0]).toMatchObject({ toolCallId: "tc-ooo", status: "completed" });
    expect(updates[0]).not.toHaveProperty("name");
    // 后到的 scheduled 建实体：name 来自本事件，locations/diff/rawInput 与正常序列
    // 一致（rawInput 由 model.streaming 的缓存回填）。残留的缓存条目由 turn 终态
    // 统一清空，纯函数层的断言见 acp-bridge-events.test.ts。
    const call = toolCallById(harness, "tc-ooo");
    expect(call).toMatchObject({
      sessionUpdate: "tool_call",
      name: "Edit",
      status: "pending",
      rawInput: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
      locations: [{ path: `${CWD}/src/a.ts` }],
      content: [{ type: "diff", path: `${CWD}/src/a.ts`, oldText: "a", newText: "b" }],
    });
  });

  it("权限请求的 toolCall 带 name / locations / diff（Edit 的授权弹窗能看到改动）", async () => {
    harness = connectBridge({
      scenario: "permission-edit",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "edit a file");
    expect(result).toEqual({ stopReason: "end_turn" });

    const request = harness.permissionRequests[0] as {
      sessionId: string;
      toolCall: Record<string, unknown>;
      options: Array<{ optionId: string }>;
    };
    expect(request.sessionId).toBe(sessionId);
    expect(request.toolCall).toMatchObject({
      toolCallId: "tc-edit-perm",
      title: "Edit",
      name: "Edit",
      kind: "edit",
      status: "pending",
      rawInput: { file_path: "src/a.ts", old_string: "before", new_string: "after" },
      locations: [{ path: `${CWD}/src/a.ts` }],
      content: [{ type: "diff", path: `${CWD}/src/a.ts`, oldText: "before", newText: "after" }],
    });
    // 应答链路不受影响（allow_once 原样回传）。
    expect(request.options.map((option) => option.optionId)).toEqual(["allow_once", "deny"]);
  });
});
