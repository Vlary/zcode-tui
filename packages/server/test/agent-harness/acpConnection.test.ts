// acpConnection 单测：真实 spawn echo-agent 走完整 ACP 握手与场景；纯函数分支覆盖。
// 子进程 + NDJSON wire，超时放宽（echo-agent 冷启动 ~300ms、ECHO:SLOW 10 秒级）。
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAcpHarnessConnection,
  parseSessionDeleteCapability,
  parseSessionNotification,
  type AcpHarnessConnection,
} from "../../src/agent-harness/acpConnection.js";
import { acpPermissionOptionsToV4, redactSecrets } from "../../src/agent-harness/mapping.js";

vi.setConfig({ testTimeout: 20_000 });

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

interface ConnectionHarness {
  connection: AcpHarnessConnection;
  updates: Array<Record<string, unknown>>;
  permissionRequests: Array<{
    sessionId: string;
    toolCall: Record<string, unknown>;
    respond(payload: unknown): void;
  }>;
  elicitationRequests: Array<{
    sessionId: string;
    request: Record<string, unknown>;
    respond(payload: unknown): void;
  }>;
  exitPromise: Promise<{ code: number | null; signal: string | null }>;
}

function connectEchoAgent(env: Record<string, string> = {}): ConnectionHarness {
  const updates: Array<Record<string, unknown>> = [];
  const permissionRequests: Array<{
    sessionId: string;
    toolCall: Record<string, unknown>;
    respond(payload: unknown): void;
  }> = [];
  const elicitationRequests: Array<{
    sessionId: string;
    request: Record<string, unknown>;
    respond(payload: unknown): void;
  }> = [];
  let exitResolve: ((info: { code: number | null; signal: string | null }) => void) | undefined;
  const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    exitResolve = resolve;
  });
  const connection = createAcpHarnessConnection({
    command: process.execPath,
    args: [echoAgentPath],
    env,
    onSessionUpdate: (sessionId, raw) => {
      updates.push({ sessionId, update: raw as unknown as Record<string, unknown> });
    },
    onPermissionRequest: ({ sessionId, toolCall, respond }) => {
      permissionRequests.push({
        sessionId,
        toolCall: toolCall as unknown as Record<string, unknown>,
        respond,
      });
    },
    onElicitationRequest: ({ sessionId, request, respond }) => {
      elicitationRequests.push({
        sessionId,
        request: request as unknown as Record<string, unknown>,
        respond,
      });
    },
    onExit: (info) => {
      exitResolve({ code: info.code, signal: info.signal === null ? null : String(info.signal) });
    },
    log: () => {},
  });
  return { connection, updates, permissionRequests, elicitationRequests, exitPromise };
}

async function initializeAndCreateSession(connection: AcpHarnessConnection): Promise<string> {
  const initialized = await connection.initialize();
  expect(initialized.protocolVersion).toBe(1);
  expect(initialized.agentCapabilities?.loadSession).toBe(true);
  const created = await connection.requestSessionNew(process.cwd());
  return created.sessionId;
}

// 防线 1：session/update 的自定义 parse（SDK 路由器对其余通知是第一道门——顶层畸形
// 会先被它丢弃；本校验防御其它连接形态与直调路径）。
describe("parseSessionNotification（session/update 顶层宽松校验，防线 1）", () => {
  const validParams = {
    sessionId: "sess_echo_1",
    update: { sessionUpdate: "plan_update" },
  };

  it("合法顶层放行；嵌套字段（含未知键）passthrough 原样保留", () => {
    const parsed = parseSessionNotification({
      ...validParams,
      update: {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "main",
          entries: [{ content: "m1", status: "pending" }],
          _meta: { arbitrary: { nested: true } },
        },
      },
    });
    expect(parsed).toEqual({
      sessionId: "sess_echo_1",
      update: {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "main",
          entries: [{ content: "m1", status: "pending" }],
          _meta: { arbitrary: { nested: true } },
        },
      },
    });
  });

  it("sessionId 缺失 / 空串 / 非字符串 → 抛错", () => {
    for (const bad of [
      { update: validParams.update },
      { sessionId: "", update: validParams.update },
      { sessionId: 42, update: validParams.update },
      { sessionId: null, update: validParams.update },
    ]) {
      expect(() => parseSessionNotification(bad)).toThrow();
    }
  });

  it("update 缺失 / 无 sessionUpdate / sessionUpdate 空串 / update 非对象 → 抛错", () => {
    for (const bad of [
      { sessionId: validParams.sessionId },
      { sessionId: validParams.sessionId, update: {} },
      { sessionId: validParams.sessionId, update: { sessionUpdate: "" } },
      { sessionId: validParams.sessionId, update: { sessionUpdate: 42 } },
      { sessionId: validParams.sessionId, update: "plan_update" },
      { sessionId: validParams.sessionId, update: null },
    ]) {
      expect(() => parseSessionNotification(bad)).toThrow();
    }
  });
});

// A 连接层前置：agentCapabilities.sessionCapabilities.delete 的保守解析（声明了才调用）。
describe("parseSessionDeleteCapability（握手声明的保守解析）", () => {
  it("声明了 delete（{} 或带 _meta 的对象）→ true", () => {
    expect(parseSessionDeleteCapability({ delete: {} })).toBe(true);
    expect(parseSessionDeleteCapability({ delete: { _meta: { x: 1 } } })).toBe(true);
  });

  it("缺少 / null / 形状不对 / 非对象值 → false", () => {
    expect(parseSessionDeleteCapability(undefined)).toBe(false);
    expect(parseSessionDeleteCapability(null)).toBe(false);
    expect(parseSessionDeleteCapability({ close: {} })).toBe(false);
    expect(parseSessionDeleteCapability("sessionCapabilities")).toBe(false);
    // 值不是对象（布尔/字符串）视为未声明——形状不对一律 false。
    expect(parseSessionDeleteCapability({ delete: true })).toBe(false);
    expect(parseSessionDeleteCapability({ delete: null })).toBe(false);
  });
});

describe("acpPermissionOptionsToV4", () => {
  it("四种 ACP kind → V4 kind 映射；optionId 原样保留；label=name", () => {
    expect(
      acpPermissionOptionsToV4([
        { optionId: "opt-a", name: "允许一次", kind: "allow_once" },
        { optionId: "opt-b", name: "总是允许", kind: "allow_always" },
        { optionId: "opt-c", name: "拒绝一次", kind: "reject_once" },
        { optionId: "opt-d", name: "总是拒绝", kind: "reject_always" },
      ]),
    ).toEqual([
      { optionId: "opt-a", label: "允许一次", kind: "allowOnce" },
      { optionId: "opt-b", label: "总是允许", kind: "allowAlways" },
      { optionId: "opt-c", label: "拒绝一次", kind: "deny" },
      { optionId: "opt-d", label: "总是拒绝", kind: "deny" },
    ]);
  });

  it("未知 kind 兜底 custom", () => {
    expect(
      acpPermissionOptionsToV4([
        { optionId: "opt-x", name: "X", kind: "from_the_future" as never },
      ]),
    ).toEqual([{ optionId: "opt-x", label: "X", kind: "custom" }]);
  });
});

describe("redactSecrets（M1：审查实测泄露清单逐例覆盖）", () => {
  it('JSON 值带引号："api_key":"…" 被打码', () => {
    const redacted = redactSecrets('{"api_key":"sk-live-123"}');
    expect(redacted).not.toContain("sk-live-123");
    expect(redacted).toContain("***");
  });

  it('JSON 值带空格："apiKey": "…" 被打码', () => {
    const redacted = redactSecrets('{ "apiKey": "AKIA1234567890" }');
    expect(redacted).not.toContain("AKIA1234567890");
    expect(redacted).toContain("***");
  });

  it('环境变量导出：API_KEY="..." 被打码', () => {
    const redacted = redactSecrets('export API_KEY="top-secret"');
    expect(redacted).not.toContain("top-secret");
    expect(redacted).toContain("***");
  });

  it("单引号赋值：password='…' 被打码", () => {
    const redacted = redactSecrets("password='hunter2'");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("***");
  });

  it("冒号加单引号：token: '…' 被打码", () => {
    const redacted = redactSecrets("token: 'abc.def.ghi'");
    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).toContain("***");
  });

  it("Set-Cookie 整行打码", () => {
    const redacted = redactSecrets("Set-Cookie: sid=0123abcd; Path=/; HttpOnly");
    expect(redacted).not.toContain("0123abcd");
    expect(redacted).toContain("set-cookie: ***");
  });

  it("短键 pwd= 被打码", () => {
    const redacted = redactSecrets("pwd=hunter2");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("***");
  });

  it("Bearer 片段替换为 ***", () => {
    const redacted = redactSecrets("Authorization: Bearer eyJhbGciOi...");
    expect(redacted).not.toContain("eyJ");
    expect(redacted).toContain("***");
  });

  it("URL query 的 key=/token=/sig= 值打码", () => {
    const redacted = redactSecrets(
      "GET https://example.com/v1?key=xyz123&token=tok456&sig=sign789&page=2",
    );
    expect(redacted).not.toContain("xyz123");
    expect(redacted).not.toContain("tok456");
    expect(redacted).not.toContain("sign789");
    expect(redacted).toContain("page=2");
  });

  it("普通文本不受影响", () => {
    expect(redactSecrets("harness exited normally")).toBe("harness exited normally");
  });
});

describe("acpConnection over echo-agent", () => {
  let harness: ConnectionHarness | undefined;

  afterEach(async () => {
    if (harness === undefined) return;
    await harness.connection.close();
    harness = undefined;
  });

  it("initialize → session/new → 默认 prompt 全链路（thought/message/usage → end_turn）", async () => {
    harness = connectEchoAgent();
    const sessionId = await initializeAndCreateSession(harness.connection);
    expect(sessionId).toMatch(/^sess_echo_\d+$/u);
    const promptPromise = harness.connection.requestSessionPrompt(sessionId, "你好");
    const response = await promptPromise;
    expect(response.stopReason).toBe("end_turn");
    const kinds = harness.updates.map(
      (entry) => (entry.update as { sessionUpdate?: string }).sessionUpdate,
    );
    expect(kinds).toEqual([
      "agent_thought_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "agent_message_chunk",
      "agent_message_chunk",
      "usage_update",
    ]);
    const texts = harness.updates
      .filter(
        (entry) =>
          (entry.update as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk",
      )
      .map((entry) => (entry.update as { content?: { text?: string } }).content?.text ?? "");
    expect(texts.join("")).toBe("你好");
    const usage = harness.updates.find(
      (entry) => (entry.update as { sessionUpdate?: string }).sessionUpdate === "usage_update",
    );
    expect(usage?.update).toMatchObject({ used: 1200, size: 200000 });
  });

  it("session/set_mode 回 current_mode_update；未知 mode → invalidParams 错误", async () => {
    harness = connectEchoAgent();
    const sessionId = await initializeAndCreateSession(harness.connection);
    await harness.connection.requestSessionSetMode(sessionId, "plan");
    const modeUpdate = harness.updates.find(
      (entry) =>
        (entry.update as { sessionUpdate?: string }).sessionUpdate === "current_mode_update",
    );
    expect(modeUpdate?.update).toMatchObject({
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
    });
    await expect(harness.connection.requestSessionSetMode(sessionId, "nope")).rejects.toThrow();
  });

  it("session/set_config_option：model 可选；其它 configId → invalidParams", async () => {
    harness = connectEchoAgent();
    const sessionId = await initializeAndCreateSession(harness.connection);
    await harness.connection.requestSessionSetConfigOption(sessionId, "model", "echo-default");
    await expect(
      harness.connection.requestSessionSetConfigOption(sessionId, "thought", "high"),
    ).rejects.toThrow();
  });

  it("ECHO:PERMISSION：反向权限请求到达，respond 后 agent 继续到 end_turn", async () => {
    harness = connectEchoAgent();
    const sessionId = await initializeAndCreateSession(harness.connection);
    const promptPromise = harness.connection.requestSessionPrompt(sessionId, "ECHO:PERMISSION");
    // 等待反向请求到达。
    await vi.waitFor(() => {
      expect(harness?.permissionRequests).toHaveLength(1);
    });
    const request = harness.permissionRequests[0];
    expect(request.toolCall).toMatchObject({ toolCallId: "tc_perm" });
    request.respond({ outcome: { outcome: "selected", optionId: "allow_once" } });
    const response = await promptPromise;
    expect(response.stopReason).toBe("end_turn");
    // agent 把选中的 optionId 写进 tool_call_update 的 content 文本（不是 message chunk）。
    const texts = harness.updates
      .filter(
        (entry) =>
          (entry.update as { sessionUpdate?: string }).sessionUpdate === "tool_call_update",
      )
      .map((entry) => {
        const update = entry.update as {
          content?: Array<{ type: string; content?: { type: string; text?: string } }>;
        };
        return (
          update.content
            ?.map((part) => (part.type === "content" ? (part.content?.text ?? "") : ""))
            .join("") ?? ""
        );
      });
    expect(texts.join("")).toContain("selected:allow_once");
  });

  it("ECHO:ASK：elicitation 反向请求；respond accept 带 content", async () => {
    harness = connectEchoAgent();
    const sessionId = await initializeAndCreateSession(harness.connection);
    const promptPromise = harness.connection.requestSessionPrompt(sessionId, "ECHO:ASK");
    await vi.waitFor(() => {
      expect(harness?.elicitationRequests).toHaveLength(1);
    });
    harness.elicitationRequests[0].respond({ action: "accept", content: { q0: "red" } });
    const response = await promptPromise;
    expect(response.stopReason).toBe("end_turn");
    const texts = harness.updates
      .filter(
        (entry) =>
          (entry.update as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk",
      )
      .map((entry) => (entry.update as { content?: { text?: string } }).content?.text ?? "");
    const answer = JSON.parse(texts[0] ?? "{}") as {
      action?: string;
      content?: Record<string, string>;
    };
    expect(answer.action).toBe("accept");
    expect(answer.content).toEqual({ q0: "red" });
  });

  it("ECHO:EXIT：在途 prompt reject，onExit 带 code=7，close 正常收尾", async () => {
    harness = connectEchoAgent();
    const sessionId = await initializeAndCreateSession(harness.connection);
    // 先制造一个挂起的反向请求（agent 停在 request_permission 等待），再用 EXIT 杀进程。
    const promptPromise = harness.connection.requestSessionPrompt(sessionId, "ECHO:PERMISSION");
    await vi.waitFor(() => {
      expect(harness?.permissionRequests).toHaveLength(1);
    });
    const exitPromise = harness.connection.requestSessionPrompt(sessionId, "ECHO:EXIT");
    // rejects 断言必须在等待 exit 之前就挂上 handler：进程退出会立刻 reject 两个在途
    // prompt，若先 await exitInfo 再挂 handler，reject 与 attach 之间的窗口会被 vitest
    // 记为 unhandled rejection。
    const exitAssertion = expect(exitPromise).rejects.toThrow();
    const promptAssertion = expect(promptPromise).rejects.toThrow();
    const exitInfo = await harness.exitPromise;
    expect(exitInfo.code).toBe(7);
    // 两个在途 prompt 都被 reject（不是悬挂）：SDK 的流关闭与我们的 exit 收尾都会
    // reject，谁先到用哪条 message（SDK 为 "ACP connection closed"），这里只断言 reject。
    await exitAssertion;
    await promptAssertion;
    // close() 在进程已退出后正常完成。
    await harness.connection.close();
  });

  it("session/load 对已知会话返回 modes；未知会话 reject", async () => {
    harness = connectEchoAgent();
    const sessionId = await initializeAndCreateSession(harness.connection);
    const loaded = await harness.connection.requestSessionLoad(process.cwd(), sessionId);
    expect(loaded.modes?.currentModeId).toBe("build");
    await expect(
      harness.connection.requestSessionLoad(process.cwd(), "sess_missing"),
    ).rejects.toThrow();
  });

  it("握手记录 sessionDeleteCapability（initialize 前恒 false）；session/delete 请求到达 echo-agent", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "echo-lifecycle-"));
    const stateFile = path.join(dir, "state.txt");
    harness = connectEchoAgent({ ECHO_STATE_FILE: stateFile });
    // 未 initialize 前保守 false（未声明的方法绝不调用）。
    expect(harness.connection.sessionDeleteCapability).toBe(false);
    const sessionId = await initializeAndCreateSession(harness.connection);
    // echo-agent 握手声明了 delete。
    expect(harness.connection.sessionDeleteCapability).toBe(true);
    await harness.connection.requestSessionDelete(sessionId);
    const state = await readFile(stateFile, "utf8");
    expect(state).toContain(`deleted\t${sessionId}`);
    // 连接层没有 session/close 请求方法：关闭路径不发 close（守护在 commandHandler 测试）。
    await harness.connection.close();
    harness = undefined;
  });

  it("ECHO_NO_DELETE=1：未声明 delete → capability=false", async () => {
    harness = connectEchoAgent({ ECHO_NO_DELETE: "1" });
    await initializeAndCreateSession(harness.connection);
    expect(harness.connection.sessionDeleteCapability).toBe(false);
  });

  it("复审 S5：进程已退出且 stdio 全关后，close 的 grace 补杀不再对进程组发信号", async () => {
    harness = connectEchoAgent();
    const sessionId = await initializeAndCreateSession(harness.connection);
    // EXIT 让进程退出：在途 prompt 会被 reject——断言 handler 必须在等待 exit 之前
    // 挂上（同 ECHO:EXIT 用例的纪律，避免 unhandled rejection）。
    const exitPrompt = harness.connection.requestSessionPrompt(sessionId, "ECHO:EXIT");
    const exitAssertion = expect(exitPrompt).rejects.toThrow();
    await harness.exitPromise;
    await exitAssertion;
    // mock 全局 process.kill（组信号经它发送；child.kill 不走它）：记录调用再恢复，
    // 窗口内只关心负 pid（进程组）的调用。
    const groupKills: Array<number> = [];
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((
      pid: number,
      _signal?: string | number,
    ) => {
      if (pid < 0) groupKills.push(pid);
      return true;
    }) as never);
    try {
      // close()：exitWaiter 已 resolve，立即返回；grace 定时器（约 3 秒）触发时
      // stdio 已全部关闭（进程退出后管道关闭）→ 门控生效，不得再按旧 pid 杀组
      // （PID 复用后会误杀无关进程）。
      await harness.connection.close();
      await new Promise((resolve) => setTimeout(resolve, 3_600));
      expect(groupKills).toEqual([]);
    } finally {
      killSpy.mockRestore();
    }
  }, 20_000);
});
