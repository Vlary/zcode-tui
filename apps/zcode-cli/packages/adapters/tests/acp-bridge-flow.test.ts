import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_SCENARIOS_CAPABILITIES,
  answerFromChunks,
  chunkTexts,
  connectBridge,
  echoedRequests,
  sessionUpdateKinds,
  type Harness,
} from "./helpers/acp-bridge-harness.js";

// 桥端到端集成测试（flow 场景）：工装在 tests/helpers/acp-bridge-harness.ts（与
// config 测试共用），app-server 用 tests/fixtures/fake-app-server.mjs 回放。
vi.setConfig({ testTimeout: 15_000, retry: 2 });

describe("acp bridge flow (fake app-server)", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("text: 两条 agent_message_chunk，stopReason end_turn；窗口大小决定 usage_update", async () => {
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    harness = connectBridge({ scenario: "text", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "hi");
    expect(result).toEqual({ stopReason: "end_turn" });

    const kinds = sessionUpdateKinds(harness);
    expect(kinds).toEqual(["agent_message_chunk", "agent_message_chunk", "usage_update"]);
    expect(chunkTexts(harness)).toEqual(["Hello ", "world"]);
    const usage = harness.updates.find(
      (update) => (update.update as { sessionUpdate?: string })?.sessionUpdate === "usage_update",
    );
    // 客户端侧 zod parse 会补 _meta 等缺省键，断言只看语义字段。
    expect(usage!.update).toMatchObject({ used: 15, size: 200000 });
  });

  it("text: 未设置窗口大小且 wire 无窗口字段时不发 usage_update", async () => {
    delete process.env.ZCODE_ACP_CONTEXT_WINDOW_SIZE;
    harness = connectBridge({ scenario: "text", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "hi");
    expect(result).toEqual({ stopReason: "end_turn" });
    expect(sessionUpdateKinds(harness)).toEqual(["agent_message_chunk", "agent_message_chunk"]);
  });

  it("thought+tool: 单条 tool_call + 增量 tool_call_update，完成带 rawOutput 与文本 content", async () => {
    harness = connectBridge({
      scenario: "thought+tool",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "run ls");
    expect(result).toEqual({ stopReason: "end_turn" });

    const kinds = sessionUpdateKinds(harness);
    expect(kinds).toEqual([
      "agent_thought_chunk",
      "tool_call",
      "tool_call_update",
      "tool_call_update",
      "tool_call_update",
      "agent_message_chunk",
    ]);

    const thought = harness.updates[0]!.update as { content: { text: string } };
    expect(thought.content.text).toBe("thinking…");

    const created = harness.updates[1]!.update as Record<string, unknown>;
    // name 是 wire 的 toolName 原样（Bash）；Bash 没有已知文件路径，不带 locations。
    expect(created).toEqual({
      sessionUpdate: "tool_call",
      toolCallId: "tc1",
      title: "List files",
      name: "Bash",
      kind: "execute",
      status: "pending",
      rawInput: { command: "ls" },
    });

    const started = harness.updates[2]!.update as Record<string, unknown>;
    expect(started).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc1",
      status: "in_progress",
    });

    const progress = harness.updates[3]!.update as Record<string, unknown>;
    expect(progress).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc1",
      content: [{ type: "content", content: { type: "text", text: "a.txt\n" } }],
    });

    const completed = harness.updates[4]!.update as Record<string, unknown>;
    // result 事件不带 toolName：终态 name 来自按 toolCallId 缓存的工具名。
    expect(completed).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc1",
      name: "Bash",
      status: "completed",
      rawOutput: { output: "ok" },
      content: [{ type: "content", content: { type: "text", text: "ok" } }],
    });

    // reasoning 走 thought chunk，message chunk 只有收尾的 "done"。
    expect(chunkTexts(harness)).toEqual(["done"]);
    // 全程只上报一次 tool_call（创建），其余都是增量。
    expect(kinds.filter((kind) => kind === "tool_call")).toHaveLength(1);
  });

  it("permission: request_permission 带 toolCall 描述；allow_once 与 deny 应答原样回传", async () => {
    harness = connectBridge({
      scenario: "permission",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "run rm");
    expect(result).toEqual({ stopReason: "end_turn" });

    // 桥发来的 session/request_permission：必填 toolCall（SDK RequestPermissionRequest）。
    const request = harness.permissionRequests[0] as {
      sessionId: string;
      toolCall: Record<string, unknown>;
      options: Array<{ optionId: string; kind: string }>;
    };
    expect(request.sessionId).toBe(sessionId);
    // toolCall 带 name（wire 的 toolName）；Bash 没有文件路径输入，无 locations/diff。
    expect(request.toolCall).toEqual({
      toolCallId: "tc9",
      title: "Bash",
      name: "Bash",
      kind: "execute",
      status: "pending",
      rawInput: { command: "rm -rf /tmp/x" },
    });
    expect(request.options.map((option) => [option.optionId, option.kind])).toEqual([
      ["allow_once", "allow_once"],
      ["allow_project", "allow_always"],
      ["deny", "reject_once"],
    ]);

    // fixture 收到的应答（桥回选的 option.response）经 text_delta 带回。
    expect(answerFromChunks(harness)).toEqual({ decision: "allow" });
  });

  it("permission: 选 deny 时回传 deny 决定", async () => {
    harness = connectBridge({
      scenario: "permission",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    harness.setPermissionReply({ outcome: { outcome: "selected", optionId: "deny" } });
    const result = await harness.prompt(sessionId, "run rm");
    expect(result).toEqual({ stopReason: "end_turn" });
    expect(answerFromChunks(harness)).toEqual({ decision: "deny", reason: "rejected" });
  });

  it("fail: prompt 以 -32603 reject 且带原因；收到一条 notice；不等待兜底超时；不重复下发配置", async () => {
    harness = connectBridge({ scenario: "fail", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    const started = Date.now();
    const error = await harness.prompt(sessionId, "hi").catch((caught: unknown) => caught);
    expect(Date.now() - started).toBeLessThan(5_000);
    const requestError = error as { code: number; message: string };
    expect(requestError.code).toBe(-32603);
    expect(requestError.message).toContain("model unavailable");

    // prompt 的 reject 与紧随其后的 state.updated(prompt_failed) 可能分属不同 chunk：
    // 等一个宏任务让后续通知处理完再断言，否则断言会在通知到达前执行（恒真）。
    await new Promise((resolve) => setTimeout(resolve, 100));
    const notices = harness.updates.filter(
      (update) => (update.update as { sessionUpdate?: string })?.sessionUpdate === "notice",
    );
    expect(notices).toHaveLength(1);
    const notice = notices[0]!.update as { severity: string; title: string; description?: string };
    expect(notice.severity).toBe("error");
    expect(notice.description).toContain("model unavailable");
    // 真实链路 turn 失败后的 state.updated 带完整 settings 但值未变：不是配置变更。
    expect(sessionUpdateKinds(harness)).not.toContain("config_option_update");
  });

  it("cancel-on-stop: session/cancel 后以 cancelled resolve，且 app-server 收到带 id 的 session/stop 请求", async () => {
    harness = connectBridge({
      scenario: "cancel-on-stop",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      // 断言「app-server 实际收到了什么」：session/stop 的请求形式经 echo 观察。
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const promptPromise = harness.prompt(sessionId, "long task");
    const cancelAt = Date.now();
    await harness.cancel(sessionId);
    const result = await promptPromise;
    expect(result).toEqual({ stopReason: "cancelled" });
    // 真取消而不是 10s 取消兜底：夹具只处理带 id 的 session/stop，收到后立刻回报
    // cancelled 终态（桥若发的是通知，夹具与真实 app-server 一样忽略，只能等兜底）。
    expect(Date.now() - cancelAt).toBeLessThan(3_000);
    // fixture 收到 session/stop 后先发 "stopping" chunk 再回报 cancelled 终态。
    expect(chunkTexts(harness)).toContain("stopping");
    // app-server 对「有 method 无 id」的帧一律忽略（bootstrap zcode-protocol/server.ts
    // handleMessage）：桥发的必须是带 id 的请求，且没有通知形式的 stop。
    const stops = echoedRequests(harness).filter((record) => record.method === "session/stop");
    expect(stops.length).toBeGreaterThan(0);
    expect(stops.every((record) => typeof record.id === "number")).toBe(true);
  });

  it("ask: requestUserInput 转 elicitation/create；accept 折叠成 answers[question]=value；decline 原样", async () => {
    harness = connectBridge({ scenario: "ask", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "ask me");
    expect(result).toEqual({ stopReason: "end_turn" });

    const request = harness.elicitationRequests[0] as {
      mode: string;
      sessionId: string;
      message: string;
      requestedSchema: {
        type: string;
        properties: Record<string, { type: string; enum?: string[] }>;
        required: string[];
      };
    };
    expect(request.mode).toBe("form");
    expect(request.sessionId).toBe(sessionId);
    expect(request.message).toBe("Which color?");
    expect(request.requestedSchema.properties["q0"]!.enum).toEqual(["Red", "Blue"]);
    expect(request.requestedSchema.required).toEqual(["q0"]);

    // 键名依据 interaction-broker.ts normalizeAskUserQuestionAnswers（625-653 行）：
    // content.answers[question 文本] = 选定 option.value。
    expect(answerFromChunks(harness)).toEqual({
      action: "accept",
      content: { answers: { "Which color?": "Blue" } },
    });
  });

  it("ask: decline 应答原样回传", async () => {
    harness = connectBridge({ scenario: "ask", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    harness.setElicitationReply({ action: "decline" });
    const result = await harness.prompt(sessionId, "ask me");
    expect(result).toEqual({ stopReason: "end_turn" });
    expect(answerFromChunks(harness)).toEqual({ action: "decline" });
  });

  it("exit-mid-turn: app-server 退出后 prompt 以错误 reject", async () => {
    harness = connectBridge({
      scenario: "exit-mid-turn",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness.prompt(sessionId, "hi").catch((caught: unknown) => caught);
    expect((error as { message?: string }).message).toContain("app-server exited");
  });

  it("并发 prompt: 第二个立即 -32602，第一个正常结算", async () => {
    harness = connectBridge({ scenario: "text", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    const first = harness.prompt(sessionId, "first");
    const second = await harness.prompt(sessionId, "second").catch((caught: unknown) => caught);
    expect((second as { code?: number }).code).toBe(-32602);
    expect(await first).toEqual({ stopReason: "end_turn" });
  });

  it("未知会话的 session/prompt 报 -32602", async () => {
    harness = connectBridge({ scenario: "text", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    await harness.sessionIdPromise;
    const error = await harness.promptUnknown("sess_unknown").catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
  });

  it("session/send 被 app-server 拒绝：原因带进 -32603，随后同一会话可再次 prompt（F2）", async () => {
    harness = connectBridge({
      scenario: "send-rejected",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness.prompt(sessionId, "first").catch((caught: unknown) => caught);
    // 修复前这里是 SDK 序列化的 message "Internal error"（原因被吞）。
    expect((error as { code?: number }).code).toBe(-32603);
    expect((error as { message?: string }).message).toContain(
      "A prompt is already running for this session",
    );
    // 占位与兜底 timer 已撤：同一会话的第二次 prompt 正常跑完。
    expect(await harness.prompt(sessionId, "second")).toEqual({ stopReason: "end_turn" });
  });
});
