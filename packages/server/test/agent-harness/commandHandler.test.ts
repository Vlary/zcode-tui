// 命令处理器完整链路测试（harnessRuntime + commandHandler + projection + store + 真实 echo-agent 子进程）。
// 关键时序断言：sendText 的 ACK 必须先于 harness prompt resolve（上游 watchdog 依赖）。
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { CommandEnvelope, ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type { CommandType } from "@zcode/shared/zcode-protocol-v4";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyHarnessFailure } from "../../src/agent-harness/commandHandler.js";
import {
  createHarnessRuntime,
  HARNESS_INIT_INTERRUPTED_PREFIX,
  type HarnessRuntime,
} from "../../src/agent-harness/harnessRuntime.js";
import { createHarnessSessionStore } from "../../src/agent-harness/sessionStore.js";
import type {
  HarnessSessionMeta,
  HarnessSessionStore,
} from "../../src/agent-harness/sessionStore.js";

vi.setConfig({ testTimeout: 30_000 });

const execFileAsync = promisify(execFile);
const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

describe("classifyHarnessFailure（harnessSessionGone 系错误的分类）", () => {
  it("session/load failed 前缀 → sessionRestoreFailed + 新建任务文案", () => {
    const classified = classifyHarnessFailure(
      "fault.command.harnessSessionGone: session/load failed for sess_echo_1: unknown session（请新建任务）",
    );
    expect(classified).toEqual({
      code: "fault.command.sessionRestoreFailed",
      message:
        "harness session could not be restored; please create a new task（会话无法恢复，请新建任务）",
    });
    expect(classified?.message).not.toContain("fault.");
  });

  it("初始化中断前缀 → harnessSessionGone + 请重试文案", () => {
    const classified = classifyHarnessFailure(`${HARNESS_INIT_INTERRUPTED_PREFIX}: echo`);
    expect(classified).toEqual({
      code: "fault.command.harnessSessionGone",
      message:
        "harness configuration changed while connecting; please retry（该智能体的配置在连接期间发生了变更，请重试）",
    });
    expect(classified?.message).not.toContain("fault.");
    expect(classified?.message).not.toContain("请新建任务");
  });

  it("其它 harnessSessionGone（harness 已被删除）→ 归恢复失败（提示新建任务，不误导成请重试）", () => {
    const classified = classifyHarnessFailure(
      "fault.command.harnessSessionGone: harness no longer registered",
    );
    expect(classified).toEqual({
      code: "fault.command.sessionRestoreFailed",
      message:
        "harness session could not be restored; please create a new task（会话无法恢复，请新建任务）",
    });
  });

  it("非 harnessSessionGone 前缀 → null（调用方保持原话 + promptFailed）", () => {
    expect(classifyHarnessFailure("harness exited (code=7 signal=null)")).toBeNull();
    expect(classifyHarnessFailure("Authentication required (echo-login)")).toBeNull();
    expect(classifyHarnessFailure("fault.harness.promptFailed: x")).toBeNull();
  });
});

let runtime: HarnessRuntime | undefined;
let storeDir: string | undefined;
let echoStateFile: string | undefined;
let commandCounter = 0;

beforeEach(async () => {
  commandCounter = 0;
  storeDir = await mkdtemp(path.join(tmpdir(), "harness-cmd-test-"));
  echoStateFile = path.join(storeDir, "echo-agent-sessions.txt");
  const store = createHarnessSessionStore({ dir: storeDir, log: () => {} });
  runtime = createHarnessRuntime({
    // echo-agent 以 ECHO_STATE_FILE 记住 session/new 的会话（跨进程 load 恢复链路）。
    resolveHarness: (_id) => ({
      id: "echo",
      name: "Echo",
      command: process.execPath,
      args: [echoAgentPath],
      env: { ECHO_STATE_FILE: echoStateFile },
    }),
    defaultCwd: process.cwd(),
    store,
    log: () => {},
  });
});

/**
 * 握手列出认证方式的 harness（真实 Gemini CLI / Codex / OpenCode / Claude Code 的形态——不论是否
 * 登录都会列出）：ECHO_AUTH=1 未登录（session/new 以认证错误拒绝）、2 已登录（一切正常）、
 * 3 已登录建会话但首次 prompt 才以认证错误拒绝（未登录 Claude Code 的形态）。
 */
function createAuthHarnessRuntime(echoAuth: "1" | "2" | "3"): HarnessRuntime {
  const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
  return createHarnessRuntime({
    resolveHarness: (_id) => ({
      id: "echo-auth",
      name: "Echo Auth",
      command: process.execPath,
      args: [echoAgentPath],
      env: { ECHO_AUTH: echoAuth, ECHO_STATE_FILE: echoStateFile },
    }),
    defaultCwd: process.cwd(),
    store,
    log: () => {},
  });
}

afterEach(async () => {
  await runtime?.closeAll();
  runtime = undefined;
  storeDir = undefined;
});

function makeEnvelope(args: {
  type: CommandType;
  payload: unknown;
  sessionId?: string | null;
  baseRevision?: number;
  commandId?: string;
}): CommandEnvelope {
  commandCounter += 1;
  return {
    commandId: args.commandId ?? `cmd_${commandCounter}`,
    clientId: "client_test",
    sessionId: args.sessionId ?? null,
    ...(args.baseRevision !== undefined ? { baseRevision: args.baseRevision } : {}),
    type: args.type,
    payload: args.payload,
    issuedAt: Date.now(),
  };
}

function snapshotOf(sessionId: string): ConversationSnapshot {
  const snapshot = runtime?.getSnapshot(sessionId);
  if (snapshot === undefined) throw new Error(`no snapshot for ${sessionId}`);
  return snapshot;
}

/** 轮询直到投影相位进入期望集合。 */
async function waitForPhase(sessionId: string, phases: string[]): Promise<ConversationSnapshot> {
  return vi.waitFor(() => {
    const snapshot = snapshotOf(sessionId);
    if (!phases.includes(snapshot.control.phase)) {
      throw new Error(`phase is ${snapshot.control.phase}, want one of ${phases.join("/")}`);
    }
    return snapshot;
  });
}

async function createSessionWithFirstInput(
  text: string,
): Promise<{ sessionId: string; ack: Awaited<ReturnType<HarnessRuntime["handleCommand"]>> }> {
  const ack = await runtime!.handleCommand(
    makeEnvelope({
      type: "createSession",
      payload: { workspaceId: "ws_test", firstInput: { text } },
    }),
  );
  if (ack.status !== "accepted" || ack.result?.type !== "createSession") {
    throw new Error(`createSession failed: ${JSON.stringify(ack)}`);
  }
  return { sessionId: ack.result.sessionId, ack };
}

/* ==== 删除任务与关闭连接的 harness 通知（session/delete / session/close）测试辅助 ==== */

/** 自建 runtime（独立 env 与日志收集）：生命周期通知用例互不干扰（afterEach 只清全局 runtime）。 */
function createLifecycleTestRuntime(
  env: Record<string, string>,
  logs: string[],
  onHandshake?: (
    harnessId: string,
    handshake: { authMethods?: unknown; agentInfo?: unknown },
  ) => void,
): ReturnType<typeof createHarnessRuntime> {
  const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
  return createHarnessRuntime({
    resolveHarness: (_id) => ({
      id: "echo",
      name: "Echo",
      command: process.execPath,
      args: [echoAgentPath],
      env: { ECHO_STATE_FILE: echoStateFile!, ...env },
    }),
    defaultCwd: process.cwd(),
    store,
    log: (message) => logs.push(message),
    ...(onHandshake !== undefined ? { onHandshake } : {}),
  });
}

async function createSessionOn(rt: HarnessRuntime, text: string): Promise<string> {
  const ack = await rt.handleCommand(
    makeEnvelope({
      type: "createSession",
      payload: { workspaceId: "ws_test", firstInput: { text } },
    }),
  );
  if (ack.status !== "accepted" || ack.result?.type !== "createSession") {
    throw new Error(`createSession failed: ${JSON.stringify(ack)}`);
  }
  return (ack.result as { sessionId: string }).sessionId;
}

async function deleteSessionOn(rt: HarnessRuntime, sessionId: string): Promise<string> {
  const ack = await rt.handleCommand(
    makeEnvelope({ type: "deleteSession", sessionId, payload: {} }),
  );
  return ack.status;
}

async function waitForPhaseOn(
  rt: HarnessRuntime,
  sessionId: string,
  phases: string[],
): Promise<ConversationSnapshot> {
  return vi.waitFor(() => {
    const snapshot = rt.getSnapshot(sessionId);
    if (snapshot === undefined) throw new Error(`no snapshot for ${sessionId}`);
    if (!phases.includes(snapshot.control.phase)) {
      throw new Error(`phase is ${snapshot.control.phase}, want ${phases.join("/")}`);
    }
    return snapshot;
  });
}

async function readEchoState(): Promise<string> {
  try {
    return await readFile(echoStateFile!, "utf8");
  } catch {
    return ""; // 状态文件尚不存在。
  }
}

describe("createSession", () => {
  it("ACK 形状：accepted + result.createSession，对外 ID 由运行时生成（D1）", async () => {
    const { sessionId, ack } = await createSessionWithFirstInput("你好");
    // D1：对外 ID 是运行时生成的 sess_<uuid>，不是 harness 的 sess_echo_N。
    expect(sessionId).toMatch(/^sess_[0-9a-f-]{10,}$/u);
    expect(sessionId).not.toMatch(/^sess_echo_/u);
    expect(ack.commandId).toBe("cmd_1");
    expect(ack.status).toBe("accepted");
    expect(ack.revisionAtDecision).toBeTypeOf("number");
    expect(ack.result).toEqual({
      type: "createSession",
      sessionId,
      input: { delivery: "startNow", inputId: "cmd_1" },
    });
    // firstInput 立即起 turn。
    const snapshot = await waitForPhase(sessionId, ["running", "completedSuccess"]);
    expect(snapshot.control.phase).toBe("running");
    expect(snapshot.rows.window.map((row) => row.kind)).toEqual(["turnHeader", "userInput"]);
    expect(snapshot.config.mode).toBe("build");
    // 持久化 meta 落盘：对外 ID 是文件名/首行身份，harness 的返回值在 acpSessionId。
    const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    const meta = await store.readMeta(sessionId);
    expect(meta).toMatchObject({
      sessionId,
      harnessId: "echo",
      harnessName: "Echo",
      acpSessionId: "sess_echo_1",
    });
    expect(meta?.cwd).toBe(process.cwd()); // D2：payload.cwd 忽略，固定 defaultCwd。
  });

  it("D2：createSession 携带 cwd 也被忽略，会话 cwd 固定 defaultCwd", async () => {
    const ack = await runtime!.handleCommand(
      makeEnvelope({
        type: "createSession",
        payload: { workspaceId: "ws_test", cwd: "/tmp/should-be-ignored" },
      }),
    );
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    const meta = await store.readMeta(sessionId);
    expect(meta?.cwd).toBe(process.cwd());
    await runtime!.handleCommand(makeEnvelope({ type: "deleteSession", sessionId, payload: {} }));
  });

  it("回放的坏 update（planId lone surrogate）不炸 createHarnessSession：ACK accepted、onSessionCreated 恰好一次、后面的正常 update 仍被应用", async () => {
    // sanity：lone surrogate 确实让 encodeURIComponent 抛 URIError——wire 经 JSON
    // 转义往返可完整到达；若该前提失效（运行时行为变化），本用例会失去触发条件。
    expect(() => encodeURIComponent("\ud800")).toThrow();
    const base = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    // store.create 延迟 150ms：echo-agent 在 session/new 响应后立即推的两条 update
    // 落在 ready=false 窗口内排队，落盘完成后走回放路径。
    const slowStore: HarnessSessionStore = {
      ...base,
      create: async (meta) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await base.create(meta);
      },
    };
    const created: string[] = [];
    const badPlanRuntime = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_STATE_FILE: echoStateFile!, ECHO_BAD_PLAN: "1" },
      }),
      defaultCwd: process.cwd(),
      store: slowStore,
      log: () => {},
      onSessionCreated: (sessionId) => created.push(sessionId),
    });
    try {
      const ack = await badPlanRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      // 修复前：坏 update 在回放循环抛 URIError → createHarnessSession 抛错 → ACK
      // failed，而 store.create 已成功、任务索引已登记（onSessionCreated 已调用），
      // 客户端重试会建出第二个任务。
      expect(ack.status).toBe("accepted");
      expect(created).toHaveLength(1);
      const sessionId = (ack.result as { sessionId: string }).sessionId;
      // 回放是同步的（handleCommand resolve 前完成）：坏 update 被丢弃并记日志，
      // 队列里后面的正常 plan_update 仍被应用。
      const snapshot = badPlanRuntime.getSnapshot(sessionId);
      expect(snapshot?.plan?.items).toEqual([
        { id: "main#0", content: "正常步骤", status: "pending" },
      ]);
    } finally {
      await badPlanRuntime.closeAll();
    }
  });
});

describe("删除任务与关闭连接时通知 harness（session/delete / session/close）", () => {
  it("① 删除任务且 harness 声明 delete：harness 收到 session/delete、本地文件删除", async () => {
    const logs: string[] = [];
    const localRuntime = createLifecycleTestRuntime({}, logs);
    try {
      const sessionId = await createSessionOn(localRuntime, "预热");
      expect(await readEchoState()).not.toContain("deleted\t");
      const status = await deleteSessionOn(localRuntime, sessionId);
      expect(status).toBe("accepted");
      // harness 侧收到 session/delete（echo-agent 响应前已写状态文件，ACK 返回即落盘）。
      expect(await readEchoState()).toContain("deleted\tsess_echo_1");
      // 本地文件已删。
      const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
      await expect(store.readMeta(sessionId)).resolves.toBeUndefined();
      expect(logs.join("\n")).not.toContain("session/delete notify failed");
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("② harness 未声明 delete（ECHO_NO_DELETE=1）：不发 session/delete", async () => {
    const logs: string[] = [];
    const localRuntime = createLifecycleTestRuntime({ ECHO_NO_DELETE: "1" }, logs);
    try {
      const sessionId = await createSessionOn(localRuntime, "预热");
      const status = await deleteSessionOn(localRuntime, sessionId);
      expect(status).toBe("accepted");
      expect(await readEchoState()).not.toContain("deleted\t");
      // 未声明时的静默跳过：不产生 best-effort 失败日志。
      expect(logs.join("\n")).not.toContain("session/delete notify failed");
      const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
      await expect(store.readMeta(sessionId)).resolves.toBeUndefined();
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("③ connectionGone 时不重连、不发 session/delete，本地删除照常", async () => {
    const logs: string[] = [];
    const localRuntime = createLifecycleTestRuntime({}, logs);
    try {
      const sessionId = await createSessionOn(localRuntime, "预热");
      await waitForPhaseOn(localRuntime, sessionId, ["completedSuccess"]);
      // ECHO:EXIT 让 harness 进程退出 → onHarnessExit 标记 connectionGone 并摘掉连接。
      const exitAck = await localRuntime.handleCommand(
        makeEnvelope({ type: "sendText", payload: { text: "ECHO:EXIT" }, sessionId }),
      );
      expect(exitAck.status).toBe("accepted");
      await waitForPhaseOn(localRuntime, sessionId, ["error"]);
      const stateBefore = await readEchoState();
      expect(stateBefore).not.toContain("deleted\t");
      const status = await deleteSessionOn(localRuntime, sessionId);
      expect(status).toBe("accepted");
      // 不重连（无新的 session/new 记忆行）、不发 delete：状态文件的会话行集合不变。
      const state = await readEchoState();
      const sessionLines = (text: string): string[] =>
        text
          .split("\n")
          .filter((line) => line !== "" && !/^(closed|deleted|close-received)\t/.test(line));
      expect(sessionLines(state)).toEqual(sessionLines(stateBefore));
      expect(state).not.toContain("deleted\t");
      const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
      await expect(store.readMeta(sessionId)).resolves.toBeUndefined();
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("④ harness 对 session/delete 抛错：删除照常完成、ACK accepted、失败进日志", async () => {
    const logs: string[] = [];
    const localRuntime = createLifecycleTestRuntime({ ECHO_DELETE_FAIL: "1" }, logs);
    try {
      const sessionId = await createSessionOn(localRuntime, "预热");
      const status = await deleteSessionOn(localRuntime, sessionId);
      expect(status).toBe("accepted");
      const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
      await expect(store.readMeta(sessionId)).resolves.toBeUndefined();
      // best-effort 失败被吞但留下日志（harness 抛错 → 没有写 deleted 行）。
      expect(logs.join("\n")).toContain("session/delete notify failed");
      expect(await readEchoState()).not.toContain("deleted\t");
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("⑤ 回归守护：closeAll 关连接前不发 session/close（echo-agent 声明了 close 也不发）", async () => {
    // 关闭连接的路径都是「会话保留、之后靠重连 + session/load 恢复」的场景；Claude
    // Code 实测 close 后 load 报 Resource not found（原因见 harnessSessionLifecycle 注释）。
    // echo-agent 实现了 session/close 处理器并会在收到时写状态文件——守护据此断言未发。
    const localRuntime = createLifecycleTestRuntime({}, []);
    try {
      await createSessionOn(localRuntime, "预热一");
      await createSessionOn(localRuntime, "预热二");
      await localRuntime.closeAll();
      const state = await readEchoState();
      expect(state).not.toContain("close-received\t");
      expect(state).not.toContain("closed\t");
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("⑥ 回归守护：closeHarnessConnections 关连接前也不发 session/close", async () => {
    const localRuntime = createLifecycleTestRuntime({}, []);
    try {
      await createSessionOn(localRuntime, "预热");
      await localRuntime.closeHarnessConnections("echo");
      const state = await readEchoState();
      expect(state).not.toContain("close-received\t");
      expect(state).not.toContain("closed\t");
      // 连接已摘表：再次 closeHarnessConnections 幂等（无连接时 no-op）。
      await localRuntime.closeHarnessConnections("echo");
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("⑦ 关闭连接后按需重连 + session/load 恢复照常（不发 close 的恢复路径回归）", async () => {
    const localRuntime = createLifecycleTestRuntime({}, []);
    try {
      // 完整跑一轮：echo-agent 经 ECHO_STATE_FILE 记住会话（跨连接 load 恢复的前提）。
      const sessionId = await createSessionOn(localRuntime, "预热");
      await waitForPhaseOn(localRuntime, sessionId, ["completedSuccess"]);
      await localRuntime.closeHarnessConnections("echo");
      expect(await readEchoState()).not.toContain("closed\t");
      // 重连 + session/load 恢复后回合照常完成（恢复失败会进 error 相位）。
      const ack = await localRuntime.handleCommand(
        makeEnvelope({ type: "sendText", payload: { text: "恢复后的一条" }, sessionId }),
      );
      expect(ack.status).toBe("accepted");
      await waitForPhaseOn(localRuntime, sessionId, ["completedSuccess"]);
    } finally {
      await localRuntime.closeAll();
    }
  });
});

describe("握手登记（认证指引数据面）", () => {
  it("运行时握手成功后 onHandshake 被调用：带归一化后的 authMethods 与 agentInfo", async () => {
    // ECHO_AUTH=2：echo-agent 握手列出一条 terminal 型认证方式。
    const handshakes: Array<Record<string, unknown>> = [];
    const localRuntime = createLifecycleTestRuntime(
      { ECHO_AUTH: "2" },
      [],
      (harnessId, handshake) => handshakes.push({ harnessId, ...handshake }),
    );
    try {
      const sessionId = await createSessionOn(localRuntime, "预热");
      await waitForPhaseOn(localRuntime, sessionId, ["completedSuccess"]);
      expect(handshakes).toEqual([
        {
          harnessId: "echo",
          authMethods: [{ id: "echo-login", name: "Echo login", type: "terminal" }],
          agentInfo: { name: "echo-agent", version: "test" },
        },
      ]);
    } finally {
      await localRuntime.closeAll();
    }
  });
});

describe("sendText", () => {
  it("ACK 先于 harness prompt resolve（ECHO:SLOW 下 ACK 返回时 turn 仍 running）", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const ack = await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "ECHO:SLOW" }, sessionId }),
    );
    expect(ack.status).toBe("accepted");
    expect(ack.result).toEqual({
      type: "inputAccepted",
      delivery: "startNow",
      inputId: ack.commandId,
    });
    // ACK 返回时 prompt 尚未 resolve：phase 还是 running（ECHO:SLOW 要跑约 10 秒）。
    const snapshot = snapshotOf(sessionId);
    expect(snapshot.control.phase).toBe("running");
    expect(snapshot.control.canStop).toBe(true);
    // 一次性取走全部 delta（预热轮 + 本轮），本轮 beginTurn 的帧序列前缀应在末尾：
    // turnHeader → userInput → control running（state.updated）。
    const deltas = runtime!.takeDeltas(sessionId);
    const ops = deltas.map((delta) => delta.op);
    expect(ops.slice(-3)).toEqual(["row.appended", "row.appended", "state.updated"]);
    // 等 turn 收尾（取消点在后续 stop 用例；这里等完成会花 10 秒，改用中断断言跳过等待）。
    await runtime!.handleCommand(makeEnvelope({ type: "stop", payload: {}, sessionId }));
    const finished = await waitForPhase(sessionId, ["completedInterrupted"]);
    expect(finished.control.phase).toBe("completedInterrupted");
  }, 25_000);

  it("默认场景完成后帧序列完整：turnHeader → userInput → reasoning → assistantText → 终态", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "完整场景" }, sessionId }),
    );
    const snapshot = await waitForPhase(sessionId, ["completedSuccess"]);
    const kinds = snapshot.rows.window.map((row) => row.kind);
    // 两轮（预热 + 本轮）各有 turnHeader/userInput/reasoning/assistantText：
    // 预热轮的 prompt 也走默认场景（thought×2 + message×3）。
    expect(kinds).toEqual([
      "turnHeader",
      "userInput",
      "reasoning",
      "assistantText",
      "turnHeader",
      "userInput",
      "reasoning",
      "assistantText",
    ]);
    expect(snapshot.rows.window[6]).toMatchObject({
      kind: "reasoning",
      state: "complete",
      text: "思考一思考二",
    });
    expect(snapshot.rows.window[7]).toMatchObject({
      kind: "assistantText",
      state: "complete",
      text: "完整场景",
    });
    expect(snapshot.control.phase).toBe("completedSuccess");
    expect(snapshot.usage.contextWindow).toMatchObject({ usedTokens: 1200, maxTokens: 200000 });
  });

  it("turn 进行中 → rejected + fault.command.turnInProgress；附件 → rejected + harnessUnsupported", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "ECHO:SLOW" }, sessionId }),
    );
    const busyAck = await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "再发一条" }, sessionId }),
    );
    expect(busyAck.status).toBe("rejected");
    expect(busyAck.reasonCode).toBe("fault.command.turnInProgress");
    const attachAck = await runtime!.handleCommand(
      makeEnvelope({
        type: "sendText",
        payload: { text: "带附件", attachments: [{ id: "a1" } as never] },
        sessionId,
      }),
    );
    expect(attachAck.status).toBe("rejected");
    expect(attachAck.reasonCode).toBe("fault.command.harnessUnsupported");
    await runtime!.handleCommand(makeEnvelope({ type: "stop", payload: {}, sessionId }));
    await waitForPhase(sessionId, ["completedInterrupted"]);
  });

  it("会话不存在 → failed + fault.command.sessionNotFound", async () => {
    const ack = await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "hi" }, sessionId: "sess_missing" }),
    );
    expect(ack.status).toBe("failed");
    expect(ack.reasonCode).toBe("fault.command.sessionNotFound");
  });
});

describe("stop", () => {
  it("ECHO:SLOW 下 stop → cancelled → phase completedInterrupted", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "ECHO:SLOW" }, sessionId }),
    );
    await vi.waitFor(() => expect(snapshotOf(sessionId).control.stopState).toBe("stoppable"));
    const stopAck = await runtime!.handleCommand(
      makeEnvelope({ type: "stop", payload: {}, sessionId }),
    );
    expect(stopAck.status).toBe("accepted");
    const snapshot = await waitForPhase(sessionId, ["completedInterrupted"]);
    expect(snapshot.control.stopState).toBe("idle");
    const header = snapshot.rows.window.find((row) => row.rowId > 2 && row.kind === "turnHeader");
    expect(header).toMatchObject({ state: "completedInterrupted" });
  });

  it("会话不存在也 accepted（幂等）", async () => {
    const ack = await runtime!.handleCommand(
      makeEnvelope({ type: "stop", payload: {}, sessionId: "sess_missing" }),
    );
    expect(ack.status).toBe("accepted");
  });
});

describe("权限交互", () => {
  it("ECHO:PERMISSION：交互出现、工具行 pendingApproval、resolve 后 agent 收到 optionId", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "ECHO:PERMISSION" }, sessionId }),
    );
    const snapshot = await vi.waitFor(() => {
      const current = snapshotOf(sessionId);
      if (current.pendingInteractions.length === 0) throw new Error("no pending interaction yet");
      return current;
    });
    const interaction = snapshot.pendingInteractions[0];
    expect(interaction).toMatchObject({ kind: "permission" });
    const payload = interaction.kind === "permission" ? interaction.payload : undefined;
    expect(payload?.options).toEqual([
      { optionId: "allow_once", label: "Allow once", kind: "allowOnce" },
      { optionId: "reject_once", label: "Reject once", kind: "deny" },
    ]);
    // 对应 toolCall 行 pendingApproval。
    const toolRow = snapshot.rows.window.find(
      (row) => row.kind === "toolCall" && row.toolCallId === "tc_perm",
    );
    expect(toolRow).toMatchObject({
      status: "pendingApproval",
      approvalInteractionId: interaction.interactionId,
    });
    const resolveAck = await runtime!.handleCommand(
      makeEnvelope({
        type: "resolveInteraction",
        sessionId,
        payload: { interactionId: interaction.interactionId, answer: { optionId: "allow_once" } },
      }),
    );
    expect(resolveAck.status).toBe("accepted");
    expect(resolveAck.result).toEqual({
      type: "resolveInteraction",
      resolvedBy: { clientId: "client_test", optionId: "allow_once" },
    });
    const finished = await waitForPhase(sessionId, ["completedSuccess"]);
    const resolvedRow = finished.rows.window.find(
      (row) => row.kind === "toolCall" && row.toolCallId === "tc_perm",
    );
    expect(resolvedRow).toMatchObject({ status: "success" });
    expect(resolvedRow && resolvedRow.kind === "toolCall" ? resolvedRow.output?.text : "").toBe(
      "selected:allow_once",
    );
  });

  it("已解决的交互再 resolve → noop + proto.alreadyResolved", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const ack = await runtime!.handleCommand(
      makeEnvelope({
        type: "resolveInteraction",
        sessionId,
        payload: { interactionId: "ix_missing", answer: { optionId: "allow_once" } },
      }),
    );
    expect(ack.status).toBe("noop");
    expect(ack.reasonCode).toBe("proto.alreadyResolved");
  });
});

describe("用户输入交互", () => {
  it("ECHO:ASK：accept 的答案按问题文本折回 content.q0", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "ECHO:ASK" }, sessionId }),
    );
    const snapshot = await vi.waitFor(() => {
      const current = snapshotOf(sessionId);
      if (current.pendingInteractions.length === 0) throw new Error("no pending interaction yet");
      return current;
    });
    const interaction = snapshot.pendingInteractions[0];
    expect(interaction.kind).toBe("userInput");
    const payload = interaction.kind === "userInput" ? interaction.payload : undefined;
    expect(payload?.prompt).toBe("请选择一个颜色");
    // echo-agent 的 schema 未声明 required → 非必填题带 Skip 选项（M4）。
    expect(payload?.questions?.[0]).toMatchObject({
      question: "选一个颜色",
      header: "Question",
      options: [
        { value: "red", label: "red" },
        { value: "green", label: "green" },
        { value: "__skip__", label: "Skip" },
      ],
    });
    await runtime!.handleCommand(
      makeEnvelope({
        type: "resolveInteraction",
        sessionId,
        payload: {
          interactionId: interaction.interactionId,
          answer: { action: "accept", content: { 选一个颜色: "green" } },
        },
      }),
    );
    const finished = await waitForPhase(sessionId, ["completedSuccess"]);
    // 预热轮也有 assistantText（非 JSON），取最后一行（本轮 ECHO:ASK 的应答行）。
    const answerRow = finished.rows.window.findLast((row) => row.kind === "assistantText");
    const answerText = answerRow && answerRow.kind === "assistantText" ? answerRow.text : "{}";
    const answer = JSON.parse(answerText) as { action?: string; content?: Record<string, string> };
    expect(answer).toEqual({ action: "accept", content: { q0: "green" } });
  });
});

describe("模式与元信息命令", () => {
  it("switchCollaborationMode：harness 含该 mode → set_mode 成功且 config.mode 更新", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const revision = snapshotOf(sessionId).revision;
    const ack = await runtime!.handleCommand(
      makeEnvelope({
        type: "switchCollaborationMode",
        sessionId,
        baseRevision: revision,
        payload: { mode: "plan" },
      }),
    );
    expect(ack.status).toBe("accepted");
    await vi.waitFor(() => expect(snapshotOf(sessionId).config.mode).toBe("plan"));
  });

  it("switchCollaborationMode：harness 不含该 mode → noop + harnessUnsupported", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const ack = await runtime!.handleCommand(
      makeEnvelope({
        type: "switchCollaborationMode",
        sessionId,
        baseRevision: snapshotOf(sessionId).revision,
        payload: { mode: "yolo" },
      }),
    );
    expect(ack.status).toBe("noop");
    expect(ack.reasonCode).toBe("fault.command.harnessUnsupported");
  });

  it("setFollowupMode 本地更新 config；renameSession → meta custom + 持久化", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const followAck = await runtime!.handleCommand(
      makeEnvelope({
        type: "setFollowupMode",
        sessionId,
        baseRevision: snapshotOf(sessionId).revision,
        payload: { mode: "guide" },
      }),
    );
    expect(followAck.status).toBe("accepted");
    expect(snapshotOf(sessionId).config.followupMode).toBe("guide");
    const renameAck = await runtime!.handleCommand(
      makeEnvelope({ type: "renameSession", sessionId, payload: { title: "新标题" } }),
    );
    expect(renameAck.status).toBe("accepted");
    expect(snapshotOf(sessionId).meta).toEqual({ title: "新标题", titleSource: "custom" });
    const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    const meta = await store.readMeta(sessionId);
    expect(meta).toMatchObject({ title: "新标题", titleSource: "custom" });
  });
});

describe("幂等 / CAS / 未实现", () => {
  it("重复 commandId → duplicate；带 result 的 ACK 重放时 result 原样保留", async () => {
    // renameSession 无 result：duplicate 的 result 保持 undefined（名实相符）。
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const envelope = makeEnvelope({
      type: "renameSession",
      sessionId,
      payload: { title: "一次就好" },
    });
    const first = await runtime!.handleCommand(envelope);
    expect(first.status).toBe("accepted");
    expect(first.result).toBeUndefined();
    const duplicate = await runtime!.handleCommand(envelope);
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.commandId).toBe(envelope.commandId);
    expect(duplicate.revisionAtDecision).toBeTypeOf("number");
    expect(duplicate.result).toBeUndefined();
    // createSession 带 result：duplicate 重放保留原 result（sendText 语义依赖）。
    const createEnvelope = makeEnvelope({
      type: "createSession",
      payload: { workspaceId: "ws_test" },
    });
    const createFirst = await runtime!.handleCommand(createEnvelope);
    expect(createFirst.result?.type).toBe("createSession");
    const createDuplicate = await runtime!.handleCommand(createEnvelope);
    expect(createDuplicate.status).toBe("duplicate");
    expect(createDuplicate.result).toEqual(createFirst.result);
    await runtime!.handleCommand(
      makeEnvelope({
        type: "deleteSession",
        sessionId: (createFirst.result as { sessionId: string }).sessionId,
        payload: {},
      }),
    );
  });

  it("CAS 不匹配 → stale + proto.staleRevision", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const ack = await runtime!.handleCommand(
      makeEnvelope({
        type: "setFollowupMode",
        sessionId,
        baseRevision: snapshotOf(sessionId).revision + 1,
        payload: { mode: "guide" },
      }),
    );
    expect(ack.status).toBe("stale");
    expect(ack.reasonCode).toBe("proto.staleRevision");
  });

  it("未实现命令 → failed + fault.command.notImplemented", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const ack = await runtime!.handleCommand(
      makeEnvelope({ type: "compact", sessionId, payload: {} }),
    );
    expect(ack.status).toBe("failed");
    expect(ack.reasonCode).toBe("fault.command.notImplemented");
  });

  it("switchModelConfig（CAS 命令）：revision 匹配时 → noop + harnessUnsupported", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const ack = await runtime!.handleCommand(
      makeEnvelope({
        type: "switchModelConfig",
        sessionId,
        baseRevision: snapshotOf(sessionId).revision,
        payload: { provider: "harness", model: "echo-default", thought: "" },
      }),
    );
    expect(ack.status).toBe("noop");
    expect(ack.reasonCode).toBe("fault.command.harnessUnsupported");
  });
});

describe("harness 崩溃与恢复", () => {
  it("ECHO:EXIT → turn error + lastError 卫生（M1）；恢复后可继续发送（H1/ECHO_STATE_FILE）", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "ECHO:EXIT" }, sessionId }),
    );
    const errored = await waitForPhase(sessionId, ["error"]);
    expect(errored.control.lastError).toMatchObject({ code: "fault.harness.promptFailed" });
    // M1：lastError.message 不携带 stderr 尾部（它只进脱敏后的 server 日志）。
    const message = errored.control.lastError?.message ?? "";
    expect(message).not.toContain("stderr tail");
    expect(message).not.toContain("Bearer");
    // 会话仍可回看；listSessions 的 sessionId 是对外 ID。
    expect(snapshotOf(sessionId).rows.window.length).toBeGreaterThan(0);
    expect(
      runtime!.listSessions().find((entry) => entry.sessionId === sessionId)?.connectionGone,
    ).toBe(true);
    // 再次 sendText：重建连接 + session/load（echo-agent 经 ECHO_STATE_FILE 记住了会话）
    // → 恢复成功，turn 正常完成。
    const ack = await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "再试一次" }, sessionId }),
    );
    expect(ack.status).toBe("accepted");
    await waitForPhase(sessionId, ["completedSuccess"]);
  }, 25_000);

  it("deleteSession → accepted 且持久化文件被删", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    const ack = await runtime!.handleCommand(
      makeEnvelope({ type: "deleteSession", sessionId, payload: {} }),
    );
    expect(ack.status).toBe("accepted");
    expect(runtime!.getSnapshot(sessionId)).toBeUndefined();
    const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    await expect(store.readMeta(sessionId)).resolves.toBeUndefined();
  });
});

describe("连接生命周期与恢复（H2 / H1 / D1 回归）", () => {
  it("同一 harness 建 3 个会话只有 1 个子进程（acpSessionId 序列递增不重置）", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const ack = await runtime!.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      expect(ack.status).toBe("accepted");
      ids.push((ack.result as { sessionId: string }).sessionId);
    }
    const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    const acpIds: Array<string | undefined> = [];
    for (const id of ids) {
      const meta = await store.readMeta(id);
      acpIds.push(meta?.acpSessionId);
    }
    // 同一子进程：session/new 计数 1→2→3；若每会话 spawn 新进程则会全部是 sess_echo_1。
    expect(acpIds).toEqual(["sess_echo_1", "sess_echo_2", "sess_echo_3"]);
    // D1 回归：三个会话的对外 ID 互不相同且都存活（两个 harness 会话同 ID 也不覆盖）。
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) {
      expect(runtime!.getSnapshot(id)).toBeDefined();
    }
  });

  it("closeAll 后子进程收割（新会话 acpSessionId 从 sess_echo_1 重新计数）", async () => {
    // 独立 stateFile：排除跨进程会话记忆对 session/new 计数的干扰。
    const localRuntime = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_STATE_FILE: `${echoStateFile}-closeall` },
      }),
      defaultCwd: process.cwd(),
      store: createHarnessSessionStore({ dir: `${storeDir}-closeall`, log: () => {} }),
      log: () => {},
    });
    try {
      const first = await localRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      expect(first.status).toBe("accepted");
      await localRuntime.closeAll();
      // closeAll 后重新建会话：echo-agent 是全新进程（session/new 计数从 1 开始）。
      const second = await localRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      expect(second.status).toBe("accepted");
      const secondId = (second.result as { sessionId: string }).sessionId;
      const store = createHarnessSessionStore({ dir: `${storeDir}-closeall`, log: () => {} });
      const meta = await store.readMeta(secondId);
      expect(meta?.acpSessionId).toBe("sess_echo_1");
      await localRuntime.handleCommand(
        makeEnvelope({ type: "deleteSession", sessionId: secondId, payload: {} }),
      );
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("两个 harness 会话返回相同 acpSessionId 也不互相覆盖（D1 回归，独立 harness 实例）", async () => {
    // 两个独立 runtime（各自 spawn 进程）都会返回 sess_echo_1：
    // ZCode 侧对外 ID 不同、会话表互不覆盖。
    const runtimeA = runtime!;
    const storeB = createHarnessSessionStore({ dir: `${storeDir}-b`, log: () => {} });
    const runtimeB = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_STATE_FILE: `${echoStateFile}-b` },
      }),
      defaultCwd: process.cwd(),
      store: storeB,
      log: () => {},
    });
    try {
      const ackA = await runtimeA.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      const ackB = await runtimeB.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      const idA = (ackA.result as { sessionId: string }).sessionId;
      const idB = (ackB.result as { sessionId: string }).sessionId;
      expect(idA).not.toBe(idB);
      expect(runtimeA.getSnapshot(idA)).toBeDefined();
      expect(runtimeB.getSnapshot(idB)).toBeDefined();
      expect(runtimeB.getSnapshot(idA)).toBeUndefined();
      await runtimeB.handleCommand(
        makeEnvelope({ type: "deleteSession", sessionId: idB, payload: {} }),
      );
    } finally {
      await runtimeB.closeAll();
    }
  });

  it("冷恢复（loadPersisted）后 sendText 正常（H1：不回 turnInProgress）", async () => {
    // 第一段：创建会话并完整跑一轮（落盘 + echo-agent 记住会话）。
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.closeAll();
    // 第二段：新 runtime 冷恢复（同 storeDir + 同 ECHO_STATE_FILE）。
    const store2 = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    const runtime2 = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_STATE_FILE: echoStateFile },
      }),
      defaultCwd: process.cwd(),
      store: store2,
      log: () => {},
    });
    try {
      const snapshot = await runtime2.loadPersisted(sessionId);
      expect(snapshot).toBeDefined();
      expect(snapshot?.control.phase).toBe("completedSuccess");
      const ack = await runtime2.handleCommand(
        makeEnvelope({ type: "sendText", payload: { text: "恢复后第一条" }, sessionId }),
      );
      expect(ack.status).toBe("accepted");
      // 注意：轮询必须用 runtime2 的快照（顶层 runtime 是另一个进程的会话表）。
      const finished = await vi.waitFor(() => {
        const current = runtime2.getSnapshot(sessionId);
        if (current?.control.phase !== "completedSuccess") {
          throw new Error(`phase is ${current?.control.phase ?? "undefined"}`);
        }
        return current;
      });
      const answer = finished.rows.window.at(-1);
      expect(answer).toMatchObject({ kind: "assistantText", text: "恢复后第一条" });
    } finally {
      await runtime2.closeAll();
    }
  }, 25_000);

  it("冷会话命令按需加载（M1）：不先 loadPersisted 直接 renameSession/sendText 成功", async () => {
    // 第一段：创建会话并完整跑一轮（落盘 + echo-agent 记住会话）。
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.closeAll();
    // 第二段：新 runtime（同 storeDir + 同 ECHO_STATE_FILE），模拟重启；不调
    // loadPersisted——命令入口的 requireSessionRecord 护栏按需冷加载（M1）。
    const runtime2 = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_STATE_FILE: echoStateFile },
      }),
      defaultCwd: process.cwd(),
      store: createHarnessSessionStore({ dir: storeDir!, log: () => {} }),
      log: () => {},
    });
    try {
      expect(runtime2.getSnapshot(sessionId)).toBeUndefined(); // 尚未加载进内存。
      // renameSession：此前对冷会话回 fault.command.sessionNotFound，现在成功。
      const renameAck = await runtime2.handleCommand(
        makeEnvelope({ type: "renameSession", sessionId, payload: { title: "冷改名" } }),
      );
      expect(renameAck.status).toBe("accepted");
      expect(runtime2.getSnapshot(sessionId)?.meta).toEqual({
        title: "冷改名",
        titleSource: "custom",
      });
      const persisted = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
      await expect(persisted.readMeta(sessionId)).resolves.toMatchObject({
        title: "冷改名",
        titleSource: "custom",
      });
      // sendText：冷加载 + 连接重建（session/load）→ accepted，turn 完成并收帧。
      const sendAck = await runtime2.handleCommand(
        makeEnvelope({ type: "sendText", payload: { text: "冷会话直发" }, sessionId }),
      );
      expect(sendAck.status).toBe("accepted");
      const finished = await vi.waitFor(() => {
        const current = runtime2.getSnapshot(sessionId);
        if (current?.control.phase !== "completedSuccess") {
          throw new Error(`phase is ${current?.control.phase ?? "undefined"}`);
        }
        return current;
      });
      expect(finished.rows.window.at(-1)).toMatchObject({
        kind: "assistantText",
        text: "冷会话直发",
      });
      expect(runtime2.takeDeltas(sessionId).length).toBeGreaterThan(0);
    } finally {
      await runtime2.closeAll();
    }
  }, 25_000);

  it("turn 中断的记录冷恢复：phase error 且可继续发送（H1）", async () => {
    // 手工构造「turn 进行中」的持久化记录（不含 endTurn 收尾）。
    const { createHarnessSessionProjection } =
      await import("../../src/agent-harness/sessionProjection.js");
    const projection = createHarnessSessionProjection({
      sessionId: "sess_manual",
      logEpoch: "test",
      now: () => Date.now(),
    });
    projection.beginTurn({ text: "中断前", commandId: "cmd_manual", clientId: "client_manual" });
    projection.applyAcpUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "半" },
    } as never);
    const deltas = projection.takeDeltas();
    const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    await store.create({
      type: "meta",
      sessionId: "sess_manual",
      harnessId: "echo",
      harnessName: "Echo",
      cwd: process.cwd(),
      createdAt: Date.now(),
      title: "",
      titleSource: "default",
      acpSessionId: "sess_echo_manual",
    });
    await store.append("sess_manual", deltas);
    const snapshot = await runtime!.loadPersisted("sess_manual");
    // loadPersisted 对 running turn 统一收尾为 error（可发送、不再 canStop=true 悬挂）。
    expect(snapshot?.control.phase).toBe("error");
    expect(snapshot?.control.canStop).toBe(false);
    expect(runtime!.getSnapshot("sess_manual")?.control.phase).toBe("error");
    // 可继续发送：不回 rejected/turnInProgress（恢复失败按分类回 failed sessionRestoreFailed）。
    const ack = await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "恢复后" }, sessionId: "sess_manual" }),
    );
    expect(ack.status).not.toBe("rejected");
    if (ack.status === "failed") {
      expect(ack.reasonCode).toBe("fault.command.sessionRestoreFailed");
    }
  });

  it("恢复失败经 runPromptTurn：lastError 是 sessionRestoreFailed、文案提示新建任务（不带机器码）", async () => {
    // echo-agent 不带 ECHO_STATE_FILE：新进程的 session/load 不认识旧会话（恢复必失败）。
    const store = createHarnessSessionStore({ dir: `${storeDir}-restore-fail`, log: () => {} });
    const localRuntime = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: {},
      }),
      defaultCwd: process.cwd(),
      store,
      log: () => {},
    });
    try {
      // 正常创建并完成一轮（同进程内会话有效）。
      const createAck = await localRuntime.handleCommand(
        makeEnvelope({
          type: "createSession",
          payload: { workspaceId: "ws_test", firstInput: { text: "预热" } },
        }),
      );
      expect(createAck.status).toBe("accepted");
      const sessionId = (createAck.result as { sessionId: string }).sessionId;
      await vi.waitFor(() => {
        const snapshot = localRuntime.getSnapshot(sessionId);
        if (snapshot?.control.phase !== "completedSuccess") {
          throw new Error(`phase is ${snapshot?.control.phase ?? "undefined"}`);
        }
      });
      // closeHarnessConnections（进程死、连接表摘除、connectionGone=true），再把
      // connectionGone 改回 false——模拟 ensureUsableConnection 注释里的「进程内不一致」
      // （表空但未标记）：sendTextFlow 跳过恢复检查，恢复失败落到 runPromptTurn 的 catch。
      // 正常路径下 session/load failed 总在 sendTextFlow 的 connectionGone 分支被处理、
      // 进不了 runPromptTurn；本用例是对该防御路径的分类文案验证。
      await localRuntime.closeHarnessConnections("echo");
      const record = localRuntime.getSession(sessionId);
      expect(record).toBeDefined();
      record!.connectionGone = false;
      // ACK 先 accepted（prompt 异步）；回合以恢复失败收尾。
      const sendAck = await localRuntime.handleCommand(
        makeEnvelope({ type: "sendText", payload: { text: "恢复失败" }, sessionId }),
      );
      expect(sendAck.status).toBe("accepted");
      const errored = await vi.waitFor(() => {
        const snapshot = localRuntime.getSnapshot(sessionId);
        if (snapshot?.control.phase !== "error") {
          throw new Error(`phase is ${snapshot?.control.phase ?? "undefined"}`);
        }
        return snapshot;
      });
      expect(errored.control.lastError?.code).toBe("fault.command.sessionRestoreFailed");
      expect(errored.control.lastError?.message).toContain("请新建任务");
      expect(errored.control.lastError?.message).not.toContain("fault.");
      expect(errored.control.lastError?.message).not.toContain("配置在连接期间");
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("同 harness 两个会话进程退出后各自经历一次 session/load（首个恢复不顺带恢复兄弟）", async () => {
    // 同一子进程的两个会话（sess_echo_1 / sess_echo_2），ECHO_STATE_FILE 记住两者：
    // 新进程对两个会话都能 session/load（各自走各自的恢复）。
    const first = await createSessionWithFirstInput("预热一");
    await waitForPhase(first.sessionId, ["completedSuccess"]);
    const second = await createSessionWithFirstInput("预热二");
    await waitForPhase(second.sessionId, ["completedSuccess"]);
    // 模拟进程退出：连接表摘除、同 harness 全部会话标 connectionGone（onHarnessExit 语义）。
    await runtime!.closeHarnessConnections("echo");
    expect(runtime!.getSession(first.sessionId)?.connectionGone).toBe(true);
    expect(runtime!.getSession(second.sessionId)?.connectionGone).toBe(true);
    // 第一个会话发送：重建连接 + session/load(sess_echo_1) → 恢复成功；只标回它自己。
    const firstAck = await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "恢复一" }, sessionId: first.sessionId }),
    );
    expect(firstAck.status).toBe("accepted");
    await waitForPhase(first.sessionId, ["completedSuccess"]);
    expect(runtime!.getSession(first.sessionId)?.connectionGone).toBe(false);
    // 兄弟不随首个会话的恢复直接可用（session/load 只恢复被请求的那个 ACP 会话）：
    // 仍标 connectionGone，发送时走自己的 session/load(sess_echo_2) → 同样恢复成功。
    expect(runtime!.getSession(second.sessionId)?.connectionGone).toBe(true);
    const secondAck = await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "恢复二" }, sessionId: second.sessionId }),
    );
    expect(secondAck.status).toBe("accepted");
    await waitForPhase(second.sessionId, ["completedSuccess"]);
    expect(runtime!.getSession(second.sessionId)?.connectionGone).toBe(false);
  }, 25_000);

  it("同 harness 两个会话、harness 无法恢复（无状态文件）时分别发送都得到「请新建任务」", async () => {
    // 不带 ECHO_STATE_FILE：新进程的 session/load 不认识任何旧会话——兄弟不会因为
    // 另一个会话先恢复过而跳过 session/load（那会以 harness 的「unknown session」
    // 原话失败）；两个会话各自恢复、各自得到「请新建任务」。
    const store = createHarnessSessionStore({
      dir: `${storeDir}-sibling-unrecoverable`,
      log: () => {},
    });
    const localRuntime = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: {},
      }),
      defaultCwd: process.cwd(),
      store,
      log: () => {},
    });
    try {
      const create = async (text: string) => {
        const ack = await localRuntime.handleCommand(
          makeEnvelope({
            type: "createSession",
            payload: { workspaceId: "ws_test", firstInput: { text } },
          }),
        );
        if (ack.status !== "accepted" || ack.result?.type !== "createSession") {
          throw new Error(`createSession failed: ${JSON.stringify(ack)}`);
        }
        const sessionId = ack.result.sessionId;
        await vi.waitFor(() => {
          const snapshot = localRuntime.getSnapshot(sessionId);
          if (snapshot?.control.phase !== "completedSuccess") {
            throw new Error(`phase is ${snapshot?.control.phase ?? "undefined"}`);
          }
        });
        return sessionId;
      };
      const first = await create("预热一");
      const second = await create("预热二");
      await localRuntime.closeHarnessConnections("echo");
      // 两个会话分别发送：各自 session/load 失败，ACK failed 且文案提示新建任务。
      for (const sessionId of [first, second]) {
        const ack = await localRuntime.handleCommand(
          makeEnvelope({ type: "sendText", payload: { text: "恢复" }, sessionId }),
        );
        expect(ack.status).toBe("failed");
        expect(ack.reasonCode).toBe("fault.command.sessionRestoreFailed");
        expect(ack.message ?? "").toContain("请新建任务");
        expect(ack.message ?? "").not.toContain("unknown session");
      }
    } finally {
      await localRuntime.closeAll();
    }
  });
});

describe("建会话落盘期间的 update 排队（session/new 后推送不丢）", () => {
  /** echo-agent 的三条命令目录经归一化后的期望形状。 */
  const expectedCommands = [
    { name: "init", description: "初始化项目", inputHint: "<模板>" },
    { name: "plan", description: "计划模式" },
    { name: "review", description: "" },
  ];

  /** 包装真实 store：create 延迟 delayMs（模拟大目录落盘），其余方法原样转发。 */
  function storeWithSlowCreate(delayMs: number, behavior: "delay" | "throw") {
    const real = createHarnessSessionStore({
      dir: path.join(storeDir!, `queue-${behavior}-${delayMs}`),
      log: () => {},
    });
    return {
      ...real,
      create: async (meta: HarnessSessionMeta) => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (behavior === "throw") throw new Error("disk full (fake)");
        return real.create(meta);
      },
    };
  }

  function runtimeWithEchoCommands(store: HarnessSessionStore): HarnessRuntime {
    return createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        // ECHO_COMMANDS_DELAY_MS 缺省 0：真实 harness 在 session/new 响应后 6–11ms
        // 推目录，store.create（延迟 50ms）期间必到——正是排队要兜的场景。
        env: { ECHO_COMMANDS: "1", ECHO_STATE_FILE: `${echoStateFile}-queue` },
      }),
      defaultCwd: process.cwd(),
      store,
      log: () => {},
    });
  }

  it("落盘期间到达的命令目录排队回放：createSession 返回后不发 prompt 快照里已有三条", async () => {
    const localRuntime = runtimeWithEchoCommands(storeWithSlowCreate(50, "delay"));
    try {
      const ack = await localRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      expect(ack.status).toBe("accepted");
      const sessionId = (ack.result as { sessionId: string }).sessionId;
      // ACK 返回即断言（不发任何 prompt）：session/new 后 0ms 推送的目录在 50ms 落盘
      // 期间入队，落盘完成后回放进 config.harness.commands。
      expect(localRuntime.getSnapshot(sessionId)?.config.harness?.commands).toEqual(
        expectedCommands,
      );
      // 回放后队列为空且 ready：后续推送照常直达投影（不再排队）。
      expect(localRuntime.getSession(sessionId)?.ready).toBe(true);
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("store.create 失败：登记回滚，listSessionIds 不残留幽灵会话", async () => {
    const localRuntime = runtimeWithEchoCommands(storeWithSlowCreate(0, "throw"));
    try {
      const ack = await localRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      expect(ack.status).toBe("failed");
      expect(ack.message ?? "").toContain("disk full (fake)");
      // 回滚断言（可观测面）：sessions + knownSessionIds 都不含该会话；acpIndex 的
      // 回滚在同一 catch 块（三连 delete），此后 echo-agent 的迟到通知查不到 record。
      expect(localRuntime.listSessionIds()).toEqual([]);
      expect(localRuntime.listSessions()).toEqual([]);
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("落盘在途被删除：不复活——create ACK failed、onSessionCreated 不触发、无孤儿文件", async () => {
    const createdCalls: string[] = [];
    const real = createHarnessSessionStore({
      dir: path.join(storeDir!, "queue-delete-race"),
      log: () => {},
    });
    const localRuntime = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_STATE_FILE: `${echoStateFile}-delete-race` },
      }),
      defaultCwd: process.cwd(),
      store: {
        ...real,
        create: async (meta: HarnessSessionMeta) => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return real.create(meta);
        },
      } as HarnessSessionStore,
      onSessionCreated: (sessionId) => createdCalls.push(sessionId),
      log: () => {},
    });
    try {
      // createSession 不 await：等 record 登记进内存表且仍 ready=false（落盘在途窗口）。
      const pendingCreate = localRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      const sessionId = await vi.waitFor(() => {
        const registered = localRuntime.listSessions();
        if (registered.length !== 1) throw new Error("record not registered yet");
        if (localRuntime.getSession(registered[0]!.sessionId)?.ready !== false) {
          throw new Error("record already ready; missed the persistence window");
        }
        return registered[0]!.sessionId;
      });
      // 落盘在途发 delete：deleteSessionRecord 查到 record 并执行完整删除。
      const deleteAck = await localRuntime.handleCommand(
        makeEnvelope({ type: "deleteSession", payload: {}, sessionId }),
      );
      expect(deleteAck.status).toBe("accepted");
      // create 落盘完成后不得复活：ACK failed（原因码 executionFailed）。
      const createAck = await pendingCreate;
      expect(createAck.status).toBe("failed");
      expect(createAck.reasonCode).toBe("fault.command.executionFailed");
      expect(createAck.message ?? "").toContain("session deleted during creation");
      // 无幽灵：内存表清空、onSessionCreated 未触发（池归属索引不被加回）、
      // delete 的 rm 先进写链、create 的写入后到重建的孤儿文件已被二次删除。
      expect(createdCalls).toEqual([]);
      expect(localRuntime.listSessionIds()).toEqual([]);
      expect(localRuntime.listSessions()).toEqual([]);
      await expect(
        readFile(path.join(storeDir!, "queue-delete-race", `${sessionId}.jsonl`)),
      ).rejects.toThrow();
    } finally {
      await localRuntime.closeAll();
    }
  });
});

describe("deleteSession 终态（M5）", () => {
  it("在途 turn 中删除：取消收尾、快照移除、文件删除、不复活", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "ECHO:SLOW" }, sessionId }),
    );
    expect(snapshotOf(sessionId).control.phase).toBe("running");
    const ack = await runtime!.handleCommand(
      makeEnvelope({ type: "deleteSession", sessionId, payload: {} }),
    );
    expect(ack.status).toBe("accepted");
    expect(runtime!.getSnapshot(sessionId)).toBeUndefined();
    const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    await expect(store.readMeta(sessionId)).resolves.toBeUndefined();
    await expect(runtime!.loadPersisted(sessionId)).resolves.toBeUndefined();
  });

  it("同 ID 重建：删除后以同一 sessionId 再创建，delta 正常落盘、订阅者收到帧", async () => {
    // 协议层客户端可自带 payload.sessionId：删除后同 ID 重试是自然流程，重建的
    // 新会话必须从 disposed 摘除，否则投影提交被静默吞掉（文件只剩 meta、无帧）。
    const sessionId = "sess_11111111-1111-4111-8111-111111111111";
    const firstAck = await runtime!.handleCommand(
      makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test", sessionId } }),
    );
    expect(firstAck.status).toBe("accepted");
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "第一轮" }, sessionId }),
    );
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(makeEnvelope({ type: "deleteSession", sessionId, payload: {} }));
    // 同 ID 重建 + 注册订阅者 + 发消息。
    let listenerCalls = 0;
    runtime!.subscribe(sessionId, () => {
      listenerCalls += 1;
    });
    const secondAck = await runtime!.handleCommand(
      makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test", sessionId } }),
    );
    expect(secondAck.status).toBe("accepted");
    const sendAck = await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "重建后" }, sessionId }),
    );
    expect(sendAck.status).toBe("accepted");
    await waitForPhase(sessionId, ["completedSuccess"]);
    // 订阅者收到了投影提交（修复前 disposed 吞掉 delta，listener 0 次）。
    expect(listenerCalls).toBeGreaterThan(0);
    // 文件里有 delta 行（修复前只剩 meta 1 行）。
    const lines = (await readFile(path.join(storeDir!, `${sessionId}.jsonl`), "utf8"))
      .split("\n")
      .filter((line) => line !== "");
    expect(lines.length).toBeGreaterThan(1);
    await runtime!.handleCommand(makeEnvelope({ type: "deleteSession", sessionId, payload: {} }));
  });

  it("删除后的文件不被旧写入重建；首行非 meta 的文件视为损坏", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(makeEnvelope({ type: "deleteSession", sessionId, payload: {} }));
    // 等一拍让可能残留的异步 onCommit 落盘（应被 disposed 挡住）。
    await new Promise((resolve) => setTimeout(resolve, 120));
    const store = createHarnessSessionStore({ dir: storeDir!, log: () => {} });
    await expect(store.readMeta(sessionId)).resolves.toBeUndefined();

    // 手工造一个首行是 delta 的损坏文件。
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(storeDir!, { recursive: true });
    await writeFile(
      `${storeDir!}/sess_corrupt_head.jsonl`,
      `${JSON.stringify({ type: "delta", delta: { op: "row.appended", row: { rowId: 1 } } })}\n`,
      "utf8",
    );
    await expect(store.readMeta("sess_corrupt_head")).resolves.toBeUndefined();
    await expect(runtime!.loadPersisted("sess_corrupt_head")).resolves.toBeUndefined();
  });
});

describe("幂等缓存（M8）", () => {
  it("并发两次 createSession 同 commandId 只建一个会话；重放为 duplicate", async () => {
    const envelope = makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } });
    const [ack1, ack2] = await Promise.all([
      runtime!.handleCommand(envelope),
      runtime!.handleCommand(envelope),
    ]);
    // 在途去重：两者拿到同一个会话。
    const id1 = (ack1.result as { sessionId: string }).sessionId;
    const id2 = (ack2.result as { sessionId: string }).sessionId;
    expect(id1).toBe(id2);
    expect(runtime!.listSessions().filter((entry) => entry.sessionId === id1)).toHaveLength(1);
    // 先落定者为 accepted，后到者（等同一个 Promise 后重放）为 duplicate。
    const statuses = new Set([ack1.status, ack2.status]);
    expect(statuses.has("duplicate")).toBe(true);
    await runtime!.handleCommand(
      makeEnvelope({ type: "deleteSession", sessionId: id1, payload: {} }),
    );
  });

  it("failed 重试原样返回（不改报 duplicate）", async () => {
    const envelope = makeEnvelope({
      type: "sendText",
      payload: { text: "hi" },
      sessionId: "sess_missing",
    });
    const first = await runtime!.handleCommand(envelope);
    expect(first.status).toBe("failed");
    expect(first.reasonCode).toBe("fault.command.sessionNotFound");
    const retry = await runtime!.handleCommand(envelope);
    expect(retry.status).toBe("failed");
    expect(retry.reasonCode).toBe("fault.command.sessionNotFound");
  });
});

describe("握手列出认证方式的 harness（真实 Gemini CLI / Codex / OpenCode 的形态）", () => {
  it("已登录：握手里的 authMethods 不导致拒绝，createSession 正常 accepted", async () => {
    // 回归形态：旧判定「握手声明了 authMethods ⇒ 需要认证 ⇒ 拒绝」会让已登录的真实 harness
    // 永远建不了会话（它们不论是否登录都在握手里列出认证方式）。
    const authRuntime = createAuthHarnessRuntime("2");
    try {
      const ack = await authRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      expect(ack.status).toBe("accepted");
      expect(authRuntime.listSessions()).toHaveLength(1);
    } finally {
      await authRuntime.closeAll();
    }
  });

  it("未登录：harness 在 session/new 拒绝 → ACK failed，原因取 harness 原话", async () => {
    const authRuntime = createAuthHarnessRuntime("1");
    try {
      const ack = await authRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      expect(ack.status).toBe("failed");
      expect(ack.reasonCode).toBe("fault.harness.sessionNewFailed");
      expect(ack.message).toBe("Authentication required (echo-login)");
      expect(authRuntime.listSessions()).toHaveLength(0);
    } finally {
      await authRuntime.closeAll();
    }
  });

  it("ECHO_AUTH=3（未登录 Claude Code 形态）：session/new 正常、首次 prompt 以认证错误收尾；登录后无需重建任务再发仍同样收尾", async () => {
    const authRuntime = createAuthHarnessRuntime("3");
    try {
      // 创建会话成功（未登录的 Claude Code 形态：session/new 不拒绝）。
      const ack = await authRuntime.handleCommand(
        makeEnvelope({
          type: "createSession",
          payload: { workspaceId: "ws_test", firstInput: { text: "你好" } },
        }),
      );
      expect(ack.status).toBe("accepted");
      expect(authRuntime.listSessions()).toHaveLength(1);
      const sessionId = (ack.result as { sessionId: string }).sessionId;
      const waitErrored = async (): Promise<ConversationSnapshot> =>
        vi.waitFor(() => {
          const snapshot = authRuntime.getSnapshot(sessionId);
          if (snapshot?.control.phase !== "error") {
            throw new Error(`phase is ${snapshot?.control.phase ?? "undefined"}`);
          }
          return snapshot;
        });
      const errored = await waitErrored();
      expect(errored.control.lastError?.message).toBe("Authentication required (echo-login)");
      // 登录后无需重建任务：同一会话再发一条仍 accepted，回合再次以同样的 error 收尾。
      const sendAck = await authRuntime.handleCommand(
        makeEnvelope({ type: "sendText", payload: { text: "登录后再试" }, sessionId }),
      );
      expect(sendAck.status).toBe("accepted");
      const erroredAgain = await waitErrored();
      expect(erroredAgain.control.lastError?.message).toBe("Authentication required (echo-login)");
    } finally {
      await authRuntime.closeAll();
    }
  });
});

describe("崩溃收尾的 lastError 卫生（M1）", () => {
  it("ECHO:EXIT 后 lastError.message 不含 stderr 尾部内容", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.handleCommand(
      makeEnvelope({ type: "sendText", payload: { text: "ECHO:EXIT" }, sessionId }),
    );
    const errored = await waitForPhase(sessionId, ["error"]);
    const message = errored.control.lastError?.message ?? "";
    expect(message).not.toContain("stderr tail");
    expect(message).not.toContain("Bearer");
    expect(message).not.toContain("token=");
  });
});

/** 模拟重启：指向同一 storeDir / ECHO_STATE_FILE 的新运行时。 */
function coldRuntimeOf(): HarnessRuntime {
  return createHarnessRuntime({
    resolveHarness: (_id) => ({
      id: "echo",
      name: "Echo",
      command: process.execPath,
      args: [echoAgentPath],
      env: { ECHO_STATE_FILE: echoStateFile },
    }),
    defaultCwd: process.cwd(),
    store: createHarnessSessionStore({ dir: storeDir!, log: () => {} }),
    log: () => {},
  });
}

describe("冷加载不写快照、不回退已切换的模型", () => {
  it("同一会话两次冷加载后持久化文件行数不变（冷加载不追加 state.updated）", async () => {
    // 第一段：创建会话并完整跑一轮（写 meta + 若干 delta）。
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    await runtime!.closeAll();
    const sessionFile = path.join(storeDir!, `${sessionId}.jsonl`);
    const lineCount = async (): Promise<number> =>
      (await readFile(sessionFile, "utf8")).split("\n").filter((line) => line !== "").length;
    // store.append 是 void（closeAll 不等落盘）：基线取「间隔后两次读数一致」的稳定值。
    const linesBefore = await vi.waitFor(async () => {
      const first = await lineCount();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const second = await lineCount();
      if (first !== second)
        throw new Error(`line count still settling: ${String(first)} -> ${String(second)}`);
      return second;
    });
    // 第二段：新运行时冷加载（修复前这里会无条件 setModelName(meta.model) 追加一条
    // config 不变的 state.updated 并落盘）。
    const runtime2 = coldRuntimeOf();
    try {
      const snapshot = await runtime2.loadPersisted(sessionId);
      expect(snapshot?.config.model).toBe("echo-default");
      expect(await lineCount()).toBe(linesBefore);
      await runtime2.closeAll();
      // 第三段：同一运行时再 loadPersisted（内存命中）→ 行数不变。
      await runtime2.loadPersisted(sessionId);
      expect(await lineCount()).toBe(linesBefore);
      await runtime2.closeAll();
      // 第四段：再换一个新运行时冷加载（真正重新走重放路径）→ 仍然零写入。
      const runtime3 = coldRuntimeOf();
      try {
        await runtime3.loadPersisted(sessionId);
        expect(await lineCount()).toBe(linesBefore);
      } finally {
        await runtime3.closeAll();
      }
    } finally {
      await runtime2.closeAll();
    }
  });

  it("config_option_update 换模型后冷加载：快照 config.model 仍是新模型，新回复行也是新模型", async () => {
    const { sessionId } = await createSessionWithFirstInput("预热");
    await waitForPhase(sessionId, ["completedSuccess"]);
    expect(runtime!.getSnapshot(sessionId)?.config.model).toBe("echo-default");
    // 模拟 harness 侧切换模型：走真实 session/set_config_option（echo-agent 会发
    // config_option_update 通知并把模型值跨进程落盘）。
    const record = runtime!.getSession(sessionId)!;
    const connection = await (
      runtime as HarnessRuntime & {
        ensureUsableConnection(r: HarnessSessionRecordOf): Promise<{
          requestSessionSetConfigOption(id: string, configId: string, value: string): Promise<void>;
        }>;
      }
    ).ensureUsableConnection(record);
    await connection.requestSessionSetConfigOption(record.acpSessionId, "model", "echo-alt");
    // 投影收到 config_option_update：快照与 meta 都换成新模型。
    await vi.waitFor(() => {
      if (runtime!.getSnapshot(sessionId)?.config.model !== "echo-alt") {
        throw new Error("config.model not switched yet");
      }
    });
    expect(runtime!.getSession(sessionId)!.meta.model).toBe("echo-alt");
    await runtime!.closeAll();
    // 冷加载：重放出的快照保持新模型（不被 meta 兜底写回创建时的模型）。
    const runtime2 = coldRuntimeOf();
    try {
      const snapshot = await runtime2.loadPersisted(sessionId);
      expect(snapshot?.config.model).toBe("echo-alt");
      // 冷恢复后新回复行（重放回填的 ctx.modelName）也带新模型。
      const sendAck = await runtime2.handleCommand(
        makeEnvelope({ type: "sendText", payload: { text: "换模型后第一条" }, sessionId }),
      );
      expect(sendAck.status).toBe("accepted");
      const finished = await vi.waitFor(() => {
        const current = runtime2.getSnapshot(sessionId);
        if (current?.control.phase !== "completedSuccess") {
          throw new Error(`phase is ${current?.control.phase ?? "undefined"}`);
        }
        return current;
      });
      expect(finished.rows.window.at(-1)).toMatchObject({
        kind: "assistantText",
        model: "echo-alt",
      });
    } finally {
      await runtime2.closeAll();
    }
  }, 25_000);
});

/** 未登录 Claude Code 形态之外的内部记录类型（测试取内部连接用）。 */
type HarnessSessionRecordOf = NonNullable<ReturnType<HarnessRuntime["getSession"]>>;

/** pgrep 计数假 harness 进程（mark 进 argv 尾部，$ 锚定避免前缀包含误计数）。 */
async function stuckProcessCount(mark: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("pgrep", ["-f", `setInterval.*${mark}$`]);
    return stdout.split("\n").filter((line) => line.trim() !== "").length;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return 0;
    throw error;
  }
}

describe("在途（初始化中）连接的关闭", () => {
  /** 启动后不响应 initialize 的假 harness（永生定时器保活，靠 close 的 SIGKILL 兜底）。 */
  function stuckRuntimeOf(mark: string): HarnessRuntime {
    return createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "stuck",
        name: "Stuck",
        command: process.execPath,
        args: ["-e", `setInterval(()=>{},1<<30);//${mark}`],
      }),
      defaultCwd: process.cwd(),
      store: createHarnessSessionStore({ dir: `${storeDir}-stuck`, log: () => {} }),
      log: () => {},
    });
  }

  it("closeHarnessConnections 关闭初始化中的连接：createSession failed、无遗留子进程", async () => {
    const mark = `s${Math.random().toString(36).slice(2, 10)}`;
    const stuckRuntime = stuckRuntimeOf(mark);
    try {
      // 不 await：initialize 挂起（120 秒超时窗）期间关连接。
      const createPromise = stuckRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      await vi.waitFor(async () => expect(await stuckProcessCount(mark)).toBe(1));
      await stuckRuntime.closeHarnessConnections("stuck");
      const ack = await createPromise;
      expect(ack.status).toBe("failed");
      // 机器码走 reasonCode；message 是人读文案（不含前缀，横幅「<agent>：<原话>」展示）。
      expect(ack.reasonCode).toBe("fault.command.harnessSessionGone");
      expect(ack.message ?? "").not.toContain("fault.");
      // 没有遗留子进程（close 的进程组 SIGKILL 兜底收割）。
      await vi.waitFor(async () => expect(await stuckProcessCount(mark)).toBe(0), {
        timeout: 15_000,
      });
    } finally {
      await stuckRuntime.closeAll();
    }
  });

  it("closeAll 对初始化中的连接生效：createSession failed、无遗留子进程", async () => {
    const mark = `s${Math.random().toString(36).slice(2, 10)}`;
    const stuckRuntime = stuckRuntimeOf(mark);
    try {
      const createPromise = stuckRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      await vi.waitFor(async () => expect(await stuckProcessCount(mark)).toBe(1));
      await stuckRuntime.closeAll();
      const ack = await createPromise;
      expect(ack.status).toBe("failed");
      expect(ack.reasonCode).toBe("fault.command.harnessSessionGone");
      expect(ack.message ?? "").not.toContain("fault.");
      await vi.waitFor(async () => expect(await stuckProcessCount(mark)).toBe(0), {
        timeout: 15_000,
      });
    } finally {
      await stuckRuntime.closeAll();
    }
  });

  /** initialize 延迟 1500ms 的 harness（模拟 npx 首次下载窗口；resolveHarness 接受任意 id）。 */
  function delayedRuntimeOf(): HarnessRuntime {
    return createHarnessRuntime({
      resolveHarness: (id) => ({
        id,
        name: id,
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_STATE_FILE: echoStateFile, ECHO_INIT_DELAY_MS: "1500" },
      }),
      defaultCwd: process.cwd(),
      store: createHarnessSessionStore({ dir: `${storeDir}-delayed`, log: () => {} }),
      log: () => {},
    });
  }

  it("closeHarnessConnections 只影响该 harness：A 初始化期间关闭无关 id，A 的 createSession 照常 accepted", async () => {
    const delayedRuntime = delayedRuntimeOf();
    try {
      const createPromise = delayedRuntime.handleCommand(
        makeEnvelope({
          type: "createSession",
          payload: { workspaceId: "ws_test", config: { harness: { id: "a" } } },
        }),
      );
      // 300ms 后关闭一个与 A 无关的 id（旧的全局关闭代次会让 A 被误伤失败）。
      await new Promise((resolve) => setTimeout(resolve, 300));
      await delayedRuntime.closeHarnessConnections("other");
      const ack = await createPromise;
      expect(ack.status).toBe("accepted");
    } finally {
      await delayedRuntime.closeAll();
    }
  });

  it("并发等待同一初始化的调用者拿到同一结果：初始化期间关闭 → 两个 createSession 都以 harnessSessionGone 失败", async () => {
    const delayedRuntime = delayedRuntimeOf();
    try {
      // 并发两个 createSession：第二个命中 connectionInits 的去重闸，等的是同一个
      // （带代次检查的）初始化 task。
      const first = delayedRuntime.handleCommand(
        makeEnvelope({
          type: "createSession",
          payload: { workspaceId: "ws_test", config: { harness: { id: "shared" } } },
        }),
      );
      const second = delayedRuntime.handleCommand(
        makeEnvelope({
          type: "createSession",
          payload: { workspaceId: "ws_test", config: { harness: { id: "shared" } } },
        }),
      );
      // 300ms 后关闭该 harness（initialize 还在 1500ms 延迟窗口内）。
      await new Promise((resolve) => setTimeout(resolve, 300));
      await delayedRuntime.closeHarnessConnections("shared");
      for (const ack of await Promise.all([first, second])) {
        expect(ack.status).toBe("failed");
        expect(ack.reasonCode).toBe("fault.command.harnessSessionGone");
        expect(ack.message ?? "").not.toContain("fault.");
      }
    } finally {
      await delayedRuntime.closeAll();
    }
  });
});

describe("setHarnessConfigOption（harness 会话选项切换）", () => {
  /** ECHO_OPTIONS=1 的局部 runtime：双选项目录（model + mode），响应带全量目录。 */
  function runtimeWithEchoOptions(): HarnessRuntime {
    return createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_OPTIONS: "1", ECHO_STATE_FILE: `${echoStateFile}-opts` },
      }),
      defaultCwd: process.cwd(),
      store: createHarnessSessionStore({
        dir: path.join(storeDir!, `opts-${Math.random().toString(36).slice(2, 8)}`),
        log: () => {},
      }),
      log: () => {},
    });
  }

  /** 创建会话（无 firstInput）并断言初始目录进快照。 */
  async function createOptsSession(localRuntime: HarnessRuntime): Promise<string> {
    const ack = await localRuntime.handleCommand(
      makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
    );
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    const harness = localRuntime.getSnapshot(sessionId)?.config.harness;
    // 目录三项：model + mode + verbose（boolean，第三批审查建议 F）。
    expect(harness?.options?.map((entry) => entry.id)).toEqual(["model", "mode", "verbose"]);
    expect(harness?.options?.find((entry) => entry.id === "model")?.currentValue).toBe("default");
    // echo-agent 的 session/new 带 modes（build/plan）→ setHarnessOptions 写进快照。
    expect(harness?.modes).toEqual({
      currentModeId: "build",
      availableModes: [
        { id: "build", name: "Build" },
        { id: "plan", name: "Plan" },
      ],
    });
    return sessionId;
  }

  it("③a 成功：响应目录进快照（options 整键替换、config.model 同步、mode 选项兜底 config.mode）", async () => {
    const localRuntime = runtimeWithEchoOptions();
    try {
      const sessionId = await createOptsSession(localRuntime);
      // 切模型：响应目录里 model.currentValue=alt → 快照 options 替换 + config.model 同步。
      const modelAck = await localRuntime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId: "model", value: "alt" },
          sessionId,
          baseRevision: localRuntime.getSnapshot(sessionId)!.revision,
        }),
      );
      expect(modelAck.status).toBe("accepted");
      const harnessAfterModel = localRuntime.getSnapshot(sessionId)?.config.harness;
      expect(harnessAfterModel?.options?.find((entry) => entry.id === "model")?.currentValue).toBe(
        "alt",
      );
      expect(localRuntime.getSnapshot(sessionId)?.config.model).toBe("alt");
      expect(localRuntime.getSession(sessionId)?.meta.configOptions).toEqual(
        harnessAfterModel?.options,
      );
      // 切模式：echo-agent 不推 current_mode_update（OpenCode 形态）→ runtime 本地兜底 config.mode。
      const modeAck = await localRuntime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId: "mode", value: "plan" },
          sessionId,
          baseRevision: localRuntime.getSnapshot(sessionId)!.revision,
        }),
      );
      expect(modeAck.status).toBe("accepted");
      const harnessAfterMode = localRuntime.getSnapshot(sessionId)?.config.harness;
      expect(harnessAfterMode?.options?.find((entry) => entry.id === "mode")?.currentValue).toBe(
        "plan",
      );
      expect(localRuntime.getSnapshot(sessionId)?.config.mode).toBe("plan");
      expect(localRuntime.getSession(sessionId)?.meta.configOptions).toEqual(
        harnessAfterMode?.options,
      );
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("③b 未知 configId → harnessUnsupported；非法 value → failed executionFailed", async () => {
    const localRuntime = runtimeWithEchoOptions();
    try {
      const sessionId = await createOptsSession(localRuntime);
      const unknownAck = await localRuntime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId: "thought_level", value: "high" },
          sessionId,
          baseRevision: localRuntime.getSnapshot(sessionId)!.revision,
        }),
      );
      expect(unknownAck.status).toBe("noop");
      expect(unknownAck.reasonCode).toBe("fault.command.harnessUnsupported");
      const badValueAck = await localRuntime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId: "model", value: "hack" },
          sessionId,
          baseRevision: localRuntime.getSnapshot(sessionId)!.revision,
        }),
      );
      expect(badValueAck.status).toBe("failed");
      expect(badValueAck.reasonCode).toBe("fault.command.executionFailed");
      expect(badValueAck.message ?? "").toContain("unsupported value for model");
      // 快照未被污染。
      expect(
        localRuntime
          .getSnapshot(sessionId)
          ?.config.harness?.options?.find((entry) => entry.id === "model")?.currentValue,
      ).toBe("default");
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("③c 本地放行但 harness 拒绝：failed 带原话（目录错位的防御路径）", async () => {
    const localRuntime = runtimeWithEchoOptions();
    try {
      const sessionId = await createOptsSession(localRuntime);
      // 直接向投影注入一个含越权值的目录（模拟快照与 harness 状态错位）。
      const record = localRuntime.getSession(sessionId);
      expect(record).toBeDefined();
      record!.projection.applyAcpUpdate({
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "hack",
            options: [
              { value: "hack", name: "Hack" },
              { value: "default", name: "Default" },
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
        ],
      } as never);
      // 本地放行（快照目录里有 hack）→ echo-agent 以 invalidParams 拒绝 → failed 带原话。
      const ack = await localRuntime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId: "model", value: "hack" },
          sessionId,
          baseRevision: localRuntime.getSnapshot(sessionId)!.revision,
        }),
      );
      expect(ack.status).toBe("failed");
      expect(ack.reasonCode).toBe("fault.command.executionFailed");
      expect(ack.message ?? "").toContain("unknown model value: hack");
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("③d CAS 过期 → proto.staleRevision", async () => {
    const localRuntime = runtimeWithEchoOptions();
    try {
      const sessionId = await createOptsSession(localRuntime);
      const staleRevision = (localRuntime.getSnapshot(sessionId)?.revision ?? 0) + 5;
      const ack = await localRuntime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId: "model", value: "alt" },
          sessionId,
          baseRevision: staleRevision,
        }),
      );
      // CAS 拒绝的 status 是 stale（不是 failed），reasonCode proto.staleRevision。
      expect(ack.status).toBe("stale");
      expect(ack.reasonCode).toBe("proto.staleRevision");
    } finally {
      await localRuntime.closeAll();
    }
  });

  it("恢复路径：connectionGone 时设置 → 先 session/load 再设置成功，快照以设置结果为准", async () => {
    const localRuntime = runtimeWithEchoOptions();
    try {
      const sessionId = await createOptsSession(localRuntime);
      // 模拟进程退出/断连：连接表摘除、record.connectionGone=true。
      await localRuntime.closeHarnessConnections("echo");
      expect(localRuntime.getSession(sessionId)?.connectionGone).toBe(true);
      // 发设置：ensureUsableConnection 先 session/load 恢复，再 set_config_option。
      const ack = await localRuntime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId: "model", value: "alt" },
          sessionId,
          baseRevision: localRuntime.getSnapshot(sessionId)!.revision,
        }),
      );
      expect(ack.status).toBe("accepted");
      expect(localRuntime.getSession(sessionId)?.connectionGone).toBe(false);
      const harness = localRuntime.getSnapshot(sessionId)?.config.harness;
      expect(harness?.options?.find((entry) => entry.id === "model")?.currentValue).toBe("alt");
      expect(localRuntime.getSnapshot(sessionId)?.config.model).toBe("alt");
    } finally {
      await localRuntime.closeAll();
    }
  });
});

describe("选项的冷加载与恢复路径", () => {
  /** ECHO_OPTIONS=1 的同目录双 runtime 工厂（模拟重启）。 */
  function makeRuntime(dir: string): HarnessRuntime {
    return createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_OPTIONS: "1", ECHO_STATE_FILE: `${echoStateFile}-cold` },
      }),
      defaultCwd: process.cwd(),
      store: createHarnessSessionStore({ dir, log: () => {} }),
      log: () => {},
    });
  }

  async function switchModelAndMode(runtime: HarnessRuntime, sessionId: string): Promise<void> {
    for (const [configId, value] of [
      ["model", "alt"],
      ["mode", "plan"],
    ] as const) {
      const ack = await runtime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId, value },
          sessionId,
          baseRevision: runtime.getSnapshot(sessionId)!.revision,
        }),
      );
      expect(ack.status).toBe("accepted");
    }
  }

  it("冷加载不回退已切换的选项与模式（缺键才补写 meta 初值，无新增 delta）", async () => {
    const dir = path.join(storeDir!, "opts-cold-switched");
    const runtimeA = makeRuntime(dir);
    const createAck = await runtimeA.handleCommand(
      makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
    );
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    const sessionFile = path.join(dir, `${sessionId}.jsonl`);
    const lineCount = async (): Promise<number> =>
      (await readFile(sessionFile, "utf8")).split("\n").filter((line) => line !== "").length;
    try {
      await switchModelAndMode(runtimeA, sessionId);
      const beforeClose = runtimeA.getSnapshot(sessionId)!;
      expect(beforeClose.config.model).toBe("alt");
      expect(beforeClose.config.mode).toBe("plan");
      await vi.waitFor(async () => {
        const before = await lineCount();
        const again = await lineCount();
        if (before !== again) throw new Error("lines still settling");
      });
      const linesBeforeClose = await lineCount();
      await runtimeA.closeAll();
      // 新 runtime（同存储目录）冷加载：切换后的值必须保持，且不追加回退 delta。
      const runtimeB = makeRuntime(dir);
      try {
        const snapshot = await runtimeB.loadPersisted(sessionId);
        const harness = snapshot?.config.harness;
        expect(harness?.options?.find((entry) => entry.id === "model")?.currentValue).toBe("alt");
        expect(harness?.options?.find((entry) => entry.id === "mode")?.currentValue).toBe("plan");
        expect(harness?.modes?.currentModeId).toBe("plan");
        expect(snapshot?.config.model).toBe("alt");
        expect(snapshot?.config.mode).toBe("plan");
        expect(await lineCount()).toBe(linesBeforeClose);
        // 再次冷加载（幂等）：行数仍不变。
        await runtimeB.loadPersisted(sessionId);
        expect(await lineCount()).toBe(linesBeforeClose);
      } finally {
        await runtimeB.closeAll();
      }
    } finally {
      await runtimeA.closeAll();
    }
  });

  it("旧文件形态：快照无 options/modes 键时用 meta 补写，并使 meta 与快照对齐", async () => {
    // 本批之前创建的会话：meta 带 configOptions/modes，delta 里只有身份（重放后快照
    // config.harness 没有 options/modes 键）——冷加载按「缺键补初值」补上这两项。
    const dir = path.join(storeDir!, "opts-legacy-file");
    const store = createHarnessSessionStore({ dir, log: () => {} });
    const sessionId = "sess_legacy_opts";
    const { createHarnessSessionProjection } =
      await import("../../src/agent-harness/sessionProjection.js");
    const projection = createHarnessSessionProjection({
      sessionId,
      logEpoch: "t",
      callbacks: { onCommit: () => {} },
    });
    projection.setHarness({ id: "echo", name: "Echo" });
    const deltas = projection.takeDeltas();
    const legacyCatalog = [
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
    ];
    const legacyModes = {
      currentModeId: "build",
      availableModes: [{ id: "build", name: "Build" }],
    };
    await store.create({
      type: "meta",
      sessionId,
      harnessId: "echo",
      harnessName: "Echo",
      cwd: process.cwd(),
      createdAt: Date.now(),
      title: "",
      titleSource: "default",
      configOptions: legacyCatalog,
      modes: legacyModes,
    });
    await store.append(sessionId, deltas);
    const runtime = makeRuntime(dir);
    try {
      const snapshot = await runtime.loadPersisted(sessionId);
      expect(snapshot?.config.harness?.options).toEqual(legacyCatalog);
      expect(snapshot?.config.harness?.modes).toEqual(legacyModes);
      // 加载完成后 meta 与快照当前值对齐（只改内存）。
      expect(runtime.getSession(sessionId)?.meta.configOptions).toEqual(legacyCatalog);
      expect(runtime.getSession(sessionId)?.meta.modes).toEqual(legacyModes);
    } finally {
      await runtime.closeAll();
    }
  });

  it("对照：从未切换的会话冷加载后选项保持初值", async () => {
    const dir = path.join(storeDir!, "opts-cold-pristine");
    const runtimeA = makeRuntime(dir);
    const createAck = await runtimeA.handleCommand(
      makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
    );
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    const sessionFile = path.join(dir, `${sessionId}.jsonl`);
    const lineCount = async (): Promise<number> =>
      (await readFile(sessionFile, "utf8")).split("\n").filter((line) => line !== "").length;
    try {
      await vi.waitFor(async () => {
        const before = await lineCount();
        const again = await lineCount();
        if (before !== again) throw new Error("lines still settling");
      });
      const linesBeforeClose = await lineCount();
      await runtimeA.closeAll();
      const runtimeB = makeRuntime(dir);
      try {
        const snapshot = await runtimeB.loadPersisted(sessionId);
        const harness = snapshot?.config.harness;
        expect(harness?.options?.find((entry) => entry.id === "model")?.currentValue).toBe(
          "default",
        );
        expect(harness?.options?.find((entry) => entry.id === "mode")?.currentValue).toBe("build");
        expect(snapshot?.config.model).toBe("default");
        expect(await lineCount()).toBe(linesBeforeClose);
      } finally {
        await runtimeB.closeAll();
      }
    } finally {
      await runtimeA.closeAll();
    }
  });

  it("③e 响应不带目录：本地兜底更新 currentValue 与 config.model", async () => {
    const store = createHarnessSessionStore({
      dir: path.join(storeDir!, `opts-local-${Math.random().toString(36).slice(2, 8)}`),
      log: () => {},
    });
    const localRuntime = createHarnessRuntime({
      resolveHarness: (_id) => ({
        id: "echo",
        name: "Echo",
        command: process.execPath,
        args: [echoAgentPath],
        env: { ECHO_OPTIONS: "2", ECHO_STATE_FILE: `${echoStateFile}-opts2` },
      }),
      defaultCwd: process.cwd(),
      store,
      log: () => {},
    });
    try {
      const createAck = await localRuntime.handleCommand(
        makeEnvelope({ type: "createSession", payload: { workspaceId: "ws_test" } }),
      );
      const sessionId = (createAck.result as { sessionId: string }).sessionId;
      const ack = await localRuntime.handleCommand(
        makeEnvelope({
          type: "setHarnessConfigOption",
          payload: { configId: "model", value: "alt" },
          sessionId,
          baseRevision: localRuntime.getSnapshot(sessionId)!.revision,
        }),
      );
      expect(ack.status).toBe("accepted");
      const harness = localRuntime.getSnapshot(sessionId)?.config.harness;
      expect(harness?.options?.find((entry) => entry.id === "model")?.currentValue).toBe("alt");
      expect(localRuntime.getSnapshot(sessionId)?.config.model).toBe("alt");
      // meta.configOptions 经 onConfigOptionsChanged 与快照一致。
      expect(localRuntime.getSession(sessionId)?.meta.configOptions).toEqual(harness?.options);
    } finally {
      await localRuntime.closeAll();
    }
  });
});
