import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_SCENARIOS_CAPABILITIES,
  connectBridge,
  type Harness,
} from "./helpers/acp-bridge-harness.js";
import { createWireShapeRecorder, formatViolations } from "./helpers/acp-wire-shape-recorder.js";

// ACP 桥「出站形状契约」集成测试。
//
// 背景：fake-app-server 按自己的理解编造数据，既有用例全绿并不代表桥发给客户端的
// 消息符合 ACP 规范。本文件把工装录制器（tests/helpers/acp-wire-shape-recorder.ts，
// 由 acp-bridge-harness 缺省挂在每条连接上）收集到的违例清零，并用覆盖矩阵证明
// 「不是零消息 → 零违例」：15 种 sessionUpdate、两类反向请求、10 个方法的成功响应
// 与至少一条 JSON-RPC 错误响应都必须被 schema 校验过。
//
// 每个场景用 ALL_SCENARIOS_CAPABILITIES 打开能力门禁（notice / compaction_update
// 只有客户端声明后才会下发），并按场景跑一遍典型流程。
//
// 已守范围与已知盲区：本契约守护「顶层形状 + 顶层键集」（含 session/update 体内
// 一层）。SDK 的 zod schema 对嵌套字段宽进——`tool_call.status` / `kind` 的非法枚举、
// `locations[].path` 的类型违例都抓不到，这类输出由桥的 TS 类型与单元测试保证，
// 不在此处重复校验（给录制器加嵌套严格校验等于重写 schema，放弃）。
vi.setConfig({ testTimeout: 20_000, retry: 2 });

/** 断言该 harness 上没有任何出站形状违例（失败时完整打印）。 */
function expectNoViolations(harness: Harness, label: string): void {
  const { violations, checkedCount } = harness.wireShape();
  const detail = formatViolations(violations);
  expect(violations, `${label} (checked ${checkedCount} frames)\n${detail}`).toEqual([]);
}

/** 空转等待：让 setImmediate / 去抖（plan 同步 300ms）里的通知落地。 */
async function settle(ms = 400): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** 触发并吞掉的错误（-32602 场景；错误本身也是被校验的帧）。 */
async function requestExpectFailure(
  harness: Harness,
  method: string,
  params: unknown,
): Promise<number> {
  const error = await harness.request(method, params).catch((caught: unknown) => caught);
  const code = (error as { code?: number }).code;
  expect(typeof code).toBe("number");
  return code as number;
}

describe("acp bridge wire shape: 每个场景的出站帧都过 SDK schema", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("text：initialize → new → prompt，无违例", async () => {
    harness = connectBridge({ scenario: "text", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "hi")).toEqual({ stopReason: "end_turn" });
    expectNoViolations(harness, "text");
  });

  it("thought+tool：tool_call / tool_call_update / agent_thought_chunk，无违例", async () => {
    harness = connectBridge({
      scenario: "thought+tool",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "run ls")).toEqual({ stopReason: "end_turn" });
    expectNoViolations(harness, "thought+tool");
  });

  it("tool-enrichment：五种工具的 locations/diff 与终态更新，无违例", async () => {
    harness = connectBridge({
      scenario: "tool-enrichment",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "edit things")).toEqual({ stopReason: "end_turn" });
    expectNoViolations(harness, "tool-enrichment");
  });

  it("tool-out-of-order / tool-progress-diff / tool-snapshot-cwd：无违例", async () => {
    for (const scenario of ["tool-out-of-order", "tool-progress-diff", "tool-snapshot-cwd"]) {
      harness = connectBridge({ scenario, clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
      const sessionId = await harness.sessionIdPromise;
      await harness.prompt(sessionId, "go");
      expectNoViolations(harness, scenario);
      harness.bridge.dispose();
      harness = undefined;
    }
  });

  it("permission + permission-edit：session/request_permission 的 toolCall 形状，无违例", async () => {
    for (const scenario of ["permission", "permission-edit"]) {
      harness = connectBridge({ scenario, clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
      const sessionId = await harness.sessionIdPromise;
      expect(await harness.prompt(sessionId, "rm -rf /tmp/x")).toEqual({ stopReason: "end_turn" });
      expect(harness.permissionRequests.length).toBe(1);
      expectNoViolations(harness, scenario);
      harness.bridge.dispose();
      harness = undefined;
    }
  });

  it("permission-reannounce：重宣告窗口只转发一次请求，无违例", async () => {
    harness = connectBridge({
      scenario: "permission-reannounce",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    harness.setPermissionReplyDelay(1200);
    expect(await harness.prompt(sessionId, "run ls")).toEqual({ stopReason: "end_turn" });
    expect(harness.permissionRequests.length).toBe(1);
    expectNoViolations(harness, "permission-reannounce");
  });

  it("ask：elicitation/create 的 form 形状，无违例", async () => {
    harness = connectBridge({ scenario: "ask", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "which color?")).toEqual({ stopReason: "end_turn" });
    expect(harness.elicitationRequests.length).toBe(1);
    expectNoViolations(harness, "ask");
  });

  it("fail：turn.failed 的 notice（客户端声明 notices 后下发），无违例", async () => {
    harness = connectBridge({ scenario: "fail", clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness.prompt(sessionId, "hi").catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    expectNoViolations(harness, "fail");
  });

  it("title-updated：session.titleUpdated → session_info_update，无违例", async () => {
    harness = connectBridge({
      scenario: "title-updated",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "rename me")).toEqual({ stopReason: "end_turn" });
    expectNoViolations(harness, "title-updated");
  });

  it("subagent：子智能体 session.updated 折叠为 subagent_update，无违例", async () => {
    harness = connectBridge({
      scenario: "subagent",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "explore")).toEqual({ stopReason: "end_turn" });
    expectNoViolations(harness, "subagent");
  });

  it("compact：压缩 session.updated 折叠为 compaction_update，无违例", async () => {
    harness = connectBridge({
      scenario: "compact",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "compact")).toEqual({ stopReason: "end_turn" });
    expectNoViolations(harness, "compact");
  });

  it("plan-sync / plan-cleared：plan_update 与 plan_removed，无违例", async () => {
    harness = connectBridge({
      scenario: "plan-sync",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    let sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "plan")).toEqual({ stopReason: "end_turn" });
    await settle(500); // plan 同步去抖 300ms + 往返
    expectNoViolations(harness, "plan-sync");
    harness.bridge.dispose();
    harness = undefined;

    harness = connectBridge({
      scenario: "plan-cleared",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "clear plan")).toEqual({ stopReason: "end_turn" });
    await settle(500);
    expectNoViolations(harness, "plan-cleared");
  });

  it("usage-detail + ZCODE_ACP_CONTEXT_WINDOW_SIZE：usage_update，无违例", async () => {
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    harness = connectBridge({
      scenario: "usage-detail",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "usage")).toEqual({ stopReason: "end_turn" });
    expectNoViolations(harness, "usage-detail");
  });

  it("commands + replay：available_commands_update、load 回放、错误响应，无违例", async () => {
    harness = connectBridge({
      scenario: "replay",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    await harness.sessionIdPromise;
    await settle(80); // session/new 的激活后置命令目录
    await harness.request("session/load", {
      sessionId: "sess_loaded_wire",
      cwd: process.cwd(),
      mcpServers: [],
    });
    await harness.request("session/resume", {
      sessionId: "sess_resumed_wire",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 不存在的会话 → -32602 错误响应（错误码统计里必须出现）。
    expect(
      await requestExpectFailure(harness, "session/load", {
        sessionId: "sess_resume_fail",
        cwd: process.cwd(),
        mcpServers: [],
      }),
    ).toBe(-32602);
    expectNoViolations(harness, "replay");

    const { errorResponses } = harness.wireShape();
    expect([...errorResponses.keys()].some((key) => key.startsWith("-32602 "))).toBe(true);
  });

  it("session-mgmt：list / fork / delete / set_mode / set_config_option / close 的成功响应，无违例", async () => {
    harness = connectBridge({
      scenario: "session-mgmt",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    await settle(80);
    await harness.request("session/list", { cwd: process.cwd() });
    await harness.prompt(sessionId, "before fork");
    const forked = (await harness.request("session/fork", {
      sessionId,
      cwd: process.cwd(),
    })) as { sessionId?: string };
    expect(typeof forked.sessionId).toBe("string");
    await settle(80);
    await harness.request("session/set_mode", { sessionId: forked.sessionId, modeId: "plan" });
    await harness.request("session/set_config_option", {
      sessionId: forked.sessionId,
      configId: "model",
      value: "prov/m2",
    });
    await harness.request("session/close", { sessionId: forked.sessionId });
    await harness.request("session/delete", { sessionId });
    expectNoViolations(harness, "session-mgmt");
  });

  it("session-delete-ack-failed / session-fork-busy：失败路径的 JSON-RPC 错误响应，无违例", async () => {
    harness = connectBridge({
      scenario: "session-delete-ack-failed",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    let sessionId = await harness.sessionIdPromise;
    expect(await requestExpectFailure(harness, "session/delete", { sessionId })).toBe(-32603);
    expectNoViolations(harness, "session-delete-ack-failed");
    harness.bridge.dispose();
    harness = undefined;

    harness = connectBridge({
      scenario: "session-fork-busy",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    sessionId = await harness.sessionIdPromise;
    expect(
      await requestExpectFailure(harness, "session/fork", { sessionId, cwd: process.cwd() }),
    ).toBe(-32603);
    expectNoViolations(harness, "session-fork-busy");
  });

  it("-32602 场景：非法 set_mode / set_config_option / mcpServers，无违例", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    expect(
      await requestExpectFailure(harness, "session/set_mode", { sessionId, modeId: "bogus" }),
    ).toBe(-32602);
    expect(
      await requestExpectFailure(harness, "session/set_config_option", {
        sessionId,
        configId: "verbosity",
        value: "low",
      }),
    ).toBe(-32602);
    expect(
      await requestExpectFailure(harness, "session/new", {
        cwd: process.cwd(),
        mcpServers: [{ name: "x", type: "acp", serverId: "s1" }],
      }),
    ).toBe(-32602);
    expectNoViolations(harness, "text error paths");
    // 至少一条 -32602 被校验过（错误码统计，防「零消息 → 零违例」）。
    const { errorResponses } = harness.wireShape();
    expect([...errorResponses.keys()].some((key) => key.startsWith("-32602 "))).toBe(true);
  });
});

/**
 * 夹具 tests/fixtures/fake-app-server.mjs 支持的全部 --scenario 取值（runScenario
 * 分支 + 启动期分支 + 快照/session 分支里的场景名，去重后按字母序）。
 * 新增夹具场景必须同步加到这里。
 */
const ALL_FIXTURE_SCENARIOS = [
  "ask",
  "background-task",
  "cancel-on-stop",
  "commands",
  "compact",
  "delayed-turn-start",
  "exit-during-prepare",
  "exit-mid-turn",
  "fail",
  "hang-then-retry",
  "ignore-sigterm",
  "late-terminal-after-timeout",
  "late-terminal-before-retry-start",
  "malformed-event",
  "permission",
  "permission-edit",
  "permission-reannounce",
  "plan-cleared",
  "plan-close-race",
  "plan-close-reopen",
  "plan-read-hang",
  "plan-read-hang-once",
  "plan-reload-race",
  "plan-sync",
  "replay",
  "replay-oversize",
  "replay-subscribe-window",
  "replay-timeout-no-terminal",
  "replay-tools",
  "rollback-with-pending-prompt",
  "runtime-headers",
  "send-rejected",
  "session-delete-ack-failed",
  "session-delete-ack-query-unavailable",
  "session-delete-ack-query-unavailable-malformed",
  "session-delete-ack-query-unavailable-still-exists",
  "session-delete-ack-rejected",
  "session-fork-busy",
  "session-fork-unloaded",
  "session-mgmt",
  "session-mgmt-no-assistant",
  "session-mgmt-read-fail",
  "session-mgmt-worktree",
  "subagent",
  "subscribe-rejected",
  "text",
  "thought+tool",
  "title-updated",
  "tool-enrichment",
  "tool-out-of-order",
  "tool-progress-diff",
  "tool-snapshot-cwd",
  "usage-detail",
] as const;

/** 每个场景的典型流程：把该场景能产出的出站消息都跑出来（失败路径吞掉错误）。 */
async function runScenarioFlow(scenario: string, current: Harness): Promise<void> {
  // exit-during-prepare：app-server 启动 80ms 后退出、不回应任何请求 —— 会话请求
  // 全部失败，能观察到的只有错误响应。
  if (scenario === "exit-during-prepare") {
    await current.initializePromise.catch(() => {});
    await settle(250);
    return;
  }
  // subscribe-rejected：session/subscribe 报错 → session/new 失败（无会话可再操作），
  // 能观察到的只有错误响应。
  if (scenario === "subscribe-rejected") {
    await current.newSessionPromise.catch(() => {});
    await settle(80);
    return;
  }
  // ignore-sigterm：子进程忽略 SIGTERM 并挂住（F8d），不发回合事件；只跑一次 prompt
  // 的上限等待，出站帧限于会话级响应。
  const sessionId = await current.sessionIdPromise;
  await settle(80); // session/new 的激活后置（available_commands_update）
  // 夹具里部分场景（replay-tools / replay-oversize / session-fork-*）在 runScenario
  // 里没有回合分支，session/send 之后不产生任何终态，prompt / load 回放期间的实时
  // 事件也不会路由（这些场景的 read 分支不改 activeSessionId）。这些场景只关心会话
  // 级响应与回放，给请求加 3s 上限即可（超时不影响已发出的出站帧）。
  const withCap = async (promise: Promise<unknown>): Promise<void> => {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ]);
  };
  const prompt = (text = "go"): Promise<void> => withCap(current.prompt(sessionId, text));
  switch (scenario) {
    case "commands":
      // 命令目录在 session/new 之后自动下发；runScenario 没有该场景的分支。
      return;
    case "cancel-on-stop": {
      const running = current.prompt(sessionId, "stop me").catch(() => {});
      await settle(120);
      await current.cancel(sessionId);
      await running;
      return;
    }
    case "replay":
    case "replay-subscribe-window":
    case "replay-tools":
    case "replay-oversize": {
      const loadedId =
        scenario === "replay-subscribe-window"
          ? "sess_read_fail"
          : `sess_${scenario.replace(/-/g, "_")}`;
      await withCap(
        current.request("session/load", {
          sessionId: loadedId,
          cwd: process.cwd(),
          mcpServers: [],
        }),
      );
      await prompt("after load");
      return;
    }
    case "session-mgmt":
    case "session-mgmt-worktree": {
      await prompt("before fork");
      await current.request("session/list", { cwd: process.cwd() });
      await current.request("session/fork", { sessionId, cwd: process.cwd() }).catch(() => {});
      await settle(100);
      return;
    }
    case "session-mgmt-no-assistant":
    case "session-mgmt-read-fail":
    case "session-fork-busy":
    case "session-fork-unloaded": {
      await current.request("session/fork", { sessionId, cwd: process.cwd() }).catch(() => {});
      await prompt("still works");
      return;
    }
    case "session-delete-ack-failed":
    case "session-delete-ack-query-unavailable":
    case "session-delete-ack-query-unavailable-malformed":
    case "session-delete-ack-query-unavailable-still-exists":
    case "session-delete-ack-rejected": {
      await current.request("session/delete", { sessionId }).catch(() => {});
      return;
    }
    default:
      await prompt();
  }
}

describe("acp bridge wire shape: 夹具全部场景遍历", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    harness?.bridge.dispose();
    harness = undefined;
  });

  it.each(ALL_FIXTURE_SCENARIOS)("%s：出站帧零违例", async (scenario) => {
    // usage_update 需要上下文窗口大小来源（fixture 的 usage 不带 contextWindowSize）。
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    harness = connectBridge({ scenario, clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
    await runScenarioFlow(scenario, harness);
    await settle(120);
    expectNoViolations(harness, scenario);
  });
});

/** 覆盖矩阵里必须出现的键（缺一项就说明该形状没被校验过）。 */
const REQUIRED_SESSION_UPDATE_KINDS = [
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan_update",
  "plan_removed",
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
  "notice",
  "compaction_update",
  "subagent_update",
];

const REQUIRED_RESPONSES = [
  "initialize",
  "session/new",
  "session/load",
  "session/resume",
  "session/set_mode",
  "session/set_config_option",
  "session/prompt",
  "session/list",
  "session/fork",
  "session/delete",
];

describe("acp bridge wire shape: 覆盖矩阵（不是零消息 → 零违例）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("15 种 sessionUpdate + 两类反向请求 + 10 个方法响应 + 错误响应，全部被 schema 校验过", async () => {
    // 用多个场景拼齐矩阵：单一场景无法同时产出全部形状（每种 update 有独立触发源）。
    const covered = new Set<string>();
    const errorCodes = new Map<string, number>();
    const unverified: Array<{ direction: string; method: string; kind?: string; reason: string }> =
      [];
    const collect = (current: Harness): void => {
      for (const key of current.wireShape().coverage.keys()) covered.add(key);
      for (const [code, count] of current.wireShape().errorResponses) {
        errorCodes.set(code, (errorCodes.get(code) ?? 0) + count);
      }
      for (const entry of current.wireShape().unverified) unverified.push(entry);
    };
    const run = async (
      scenario: string,
      flow: (current: Harness, sessionId: string) => Promise<void>,
      beforeDispose?: () => void,
    ): Promise<void> => {
      harness = connectBridge({ scenario, clientCapabilities: ALL_SCENARIOS_CAPABILITIES });
      const sessionId = await harness.sessionIdPromise;
      await settle(80);
      await flow(harness, sessionId);
      beforeDispose?.();
      await settle(80);
      collect(harness);
      harness.bridge.dispose();
      harness = undefined;
    };

    // replay：user_message_chunk / agent_message_chunk / agent_thought_chunk /
    // tool_call / plan_update / available_commands_update 全在 load 回放里。
    await run("replay", async (current) => {
      await current.request("session/load", {
        sessionId: "sess_loaded_matrix",
        cwd: process.cwd(),
        mcpServers: [],
      });
      await current.request("session/resume", {
        sessionId: "sess_resumed_matrix",
        cwd: process.cwd(),
        mcpServers: [],
      });
    });
    // thought+tool：tool_call_update（started/progress/result 增量）。
    await run("thought+tool", async (current, sessionId) => {
      await current.prompt(sessionId, "run ls");
    });
    // plan-cleared：plan_removed。
    await run("plan-cleared", async (current, sessionId) => {
      await current.prompt(sessionId, "clear");
      await settle(500);
    });
    // set_mode + set_config_option：current_mode_update + config_option_update。
    await run("text", async (current, sessionId) => {
      await current.request("session/set_mode", { sessionId, modeId: "plan" });
      await current.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "prov/m2",
      });
      await current.prompt(sessionId, "hi");
    });
    // title-updated：session_info_update。
    await run("title-updated", async (current, sessionId) => {
      await current.prompt(sessionId, "rename");
    });
    // usage-detail + 窗口大小：usage_update。
    vi.stubEnv("ZCODE_ACP_CONTEXT_WINDOW_SIZE", "200000");
    await run("usage-detail", async (current, sessionId) => {
      await current.prompt(sessionId, "usage");
    });
    vi.unstubAllEnvs();
    // fail：notice（错误终态）。
    await run("fail", async (current, sessionId) => {
      await current.prompt(sessionId, "fail").catch(() => {});
    });
    // compact：compaction_update。
    await run("compact", async (current, sessionId) => {
      await current.prompt(sessionId, "compact");
    });
    // subagent：subagent_update。
    await run("subagent", async (current, sessionId) => {
      await current.prompt(sessionId, "explore");
    });
    // permission / ask：两类反向请求。
    await run("permission", async (current, sessionId) => {
      await current.prompt(sessionId, "rm -rf /tmp/x");
    });
    await run("ask", async (current, sessionId) => {
      await current.prompt(sessionId, "which color?");
    });
    // session-mgmt：list / fork / delete / close 的成功响应 + -32602 错误响应。
    await run("session-mgmt", async (current, sessionId) => {
      await current.request("session/list", { cwd: process.cwd() });
      const forked = (await current.request("session/fork", {
        sessionId,
        cwd: process.cwd(),
      })) as { sessionId?: string };
      await settle(60);
      await current.request("session/delete", { sessionId });
      await current.request("session/close", { sessionId: forked.sessionId ?? "" });
      await current
        .request("session/load", {
          sessionId: "sess_resume_fail",
          cwd: process.cwd(),
          mcpServers: [],
        })
        .catch(() => {});
    });

    const missingKinds = REQUIRED_SESSION_UPDATE_KINDS.filter(
      (kind) => !covered.has(`session/update:${kind}`),
    );
    const missingResponses = REQUIRED_RESPONSES.filter((method) => !covered.has(method));
    const missingRequests = ["session/request_permission", "elicitation/create"].filter(
      (method) => !covered.has(method),
    );
    // 失败信息带完整覆盖键集，便于判断是哪个形状没产出（而不是笼统的「缺一项」）。
    const context = `covered=${[...covered].sort().join(",")} errors=${[...errorCodes.keys()].join(",")}`;
    expect(missingKinds, context).toEqual([]);
    expect(missingResponses, context).toEqual([]);
    expect(missingRequests, context).toEqual([]);
    // 至少一条 JSON-RPC 错误响应被校验过（错误码统计，防「零消息 → 零违例」）。
    expect(
      [...errorCodes.keys()].some((key) => key.startsWith("-32602 ")),
      context,
    ).toBe(true);
    // 未校验帧必须为空：唯一已知例外是 elicitation/create 的键集层（SDK 没有为它
    // 暴露可解的顶层键集，录制器跳过而非硬凑）。例外逐条列出，不笼统放行。
    const KNOWN_UNVERIFIED = new Set(["elicitation/create"]);
    const unexpected = unverified
      .filter((entry) => !KNOWN_UNVERIFIED.has(entry.method))
      .map((entry) => `${entry.direction}:${entry.method}:${entry.kind ?? ""}:${entry.reason}`);
    expect(unexpected, context).toEqual([]);
  });
});

describe("acp bridge wire shape: 录制器自证（常驻）", () => {
  it("缺 sessionUpdate 的 session/update 帧被记为违例", () => {
    const recorder = createWireShapeRecorder();
    recorder.observe("outbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { content: { type: "text", text: "hi" } } },
    });
    const { violations } = recorder.stats();
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0]).toMatchObject({
      category: "schema",
      direction: "outbound",
      frame: "notification",
      method: "session/update",
    });
    expect(violations[0]!.issues.join("\n")).toContain("update");
  });

  it("tool_call 缺 title 的帧被记为违例", () => {
    const recorder = createWireShapeRecorder();
    recorder.observe("outbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "tool_call", toolCallId: "tc1", status: "pending" },
      },
    });
    const { violations } = recorder.stats();
    expect(violations.length).toBeGreaterThan(0);
    // zod 的 union 只在 update 这一层报 invalid_union（不会下钻到 title），所以这里
    // 断言「同一帧补上 title 就不违例」来证明是 title 缺失被判的。
    expect(violations[0]).toMatchObject({
      category: "schema",
      method: "session/update",
      kind: "tool_call",
      issues: ["update: Invalid input"],
    });
    const fixed = createWireShapeRecorder();
    fixed.observe("outbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "Run ls",
          status: "pending",
        },
      },
    });
    expect(fixed.stats().violations).toEqual([]);
  });

  it("合法帧不被记为违例（自证的反向对照）", () => {
    const recorder = createWireShapeRecorder();
    recorder.observe("outbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "Run ls",
          status: "pending",
        },
      },
    });
    expect(recorder.stats().violations).toEqual([]);
    expect(recorder.covered("session/update:tool_call")).toBe(true);
  });

  it("extraKeys 层：顶层多余键被抓到（bogusTop）", () => {
    const recorder = createWireShapeRecorder();
    recorder.observe("outbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        bogusTop: 1,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "Run ls",
          status: "pending",
        },
      },
    });
    const extra = recorder.stats().violations.filter((v) => v.category === "extraKeys");
    expect(extra).toHaveLength(1);
    expect(extra[0]!.extraKeys).toContain("bogusTop");
  });

  it("extraKeys 层：session/update 体内多余键被抓到（update.bogus）", () => {
    const recorder = createWireShapeRecorder();
    recorder.observe("outbound", {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          title: "Run ls",
          status: "pending",
          bogus: true,
        },
      },
    });
    const extra = recorder.stats().violations.filter((v) => v.category === "extraKeys");
    expect(extra).toHaveLength(1);
    expect(extra[0]!.extraKeys?.concat(extra[0]!.issues)).toContain("update.bogus");
  });
});
