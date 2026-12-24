import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, rmSync } from "node:fs";
// SDK 顶层入口不导出 zod schema（package.json 的 exports 只开放 "." 与
// experimental/*、schema/*.json），测试只能指向 dist 内的生成文件——测试专用的
// 内部路径，SDK 升版时可能需要跟着改。注意 SDK 的反序列化是宽容的
// （dist/schema-deserialize.js 的 .catch/vecSkipError），所以断言必须同时核对
// 解析后的条数，否则「非法项被静默丢弃」也会 success。
import {
  zDeleteSessionResponse,
  zForkSessionResponse,
  zListSessionsResponse,
} from "../../../../../node_modules/@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import {
  ALL_SCENARIOS_CAPABILITIES,
  connectBridge,
  type Harness,
} from "./helpers/acp-bridge-harness.js";

// session/list 与 session/fork 的桥集成测试（fake app-server）。夹具新增三个场景
// （session-mgmt：list 应答 + fork 成功；session-mgmt-worktree：快照 cwd ≠ 请求 cwd；
// session-fork-busy/-unloaded：fork 报 -32010 / -32004），既有场景语义不变；请求
// 记录仍走夹具的 echo 通道断言「app-server 实际收到了什么」。
vi.setConfig({ testTimeout: 15_000, retry: 2 });

/** 断言 session/list 响应通过 SDK schema，且没有项被静默丢弃。 */
function expectListResponseValid(value: unknown, expectedLength: number): void {
  const parsed = zListSessionsResponse.safeParse(value);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  expect(parsed.data.sessions).toHaveLength(expectedLength);
  expect(parsed.data.nextCursor).toBeUndefined();
}

interface FixtureRequestRecord {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/** 提取夹具回传的最新一条请求记录 echo（所有累计请求）。 */
function fixtureRequests(harness: Harness): FixtureRequestRecord[] {
  const chunks = harness.updates
    .filter(
      (update) =>
        (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
    )
    .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "");
  const echoes: FixtureRequestRecord[][] = [];
  for (const text of chunks) {
    let parsed: { tag?: string; requests?: FixtureRequestRecord[] } | undefined;
    try {
      parsed = JSON.parse(text) as { tag?: string; requests?: FixtureRequestRecord[] };
    } catch {
      continue; // 普通业务 chunk（text 场景的 "Hello "/"world"）不是请求 echo。
    }
    if (parsed?.tag === "requests" && Array.isArray(parsed.requests)) {
      echoes.push(parsed.requests);
    }
  }
  if (echoes.length === 0) {
    throw new Error("no fixture request echo received");
  }
  return echoes[echoes.length - 1]!;
}

/** 等待夹具 echo 中出现指定 method 的请求记录（wire 分发异步，自旋等待）。 */
async function waitForFixtureRequest(
  harness: Harness,
  method: string,
): Promise<FixtureRequestRecord> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const found = fixtureRequests(harness).filter((record) => record.method === method);
    if (found.length > 0) return found[found.length - 1]!;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`fixture echo for ${method} not received`);
}

/** 该 harness 上夹具回传过的全部请求记录（没有 echo 时返回空数组）。 */
function recordedMethods(harness: Harness): string[] {
  try {
    return fixtureRequests(harness).map((record) => record.method);
  } catch {
    return [];
  }
}

/** 断言 session/delete 响应通过 SDK schema（DeleteSessionResponse 只有可选 _meta）。 */
function expectDeleteResponseValid(value: unknown): void {
  const parsed = zDeleteSessionResponse.safeParse(value);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return;
  expect(parsed.data).toEqual({});
}

/**
 * F7 之后 session/list 的 cwd 必须是已存在的绝对目录：夹具固件里的 workspace 路径
 * 是 /tmp/list-ws，测试自己建出来并在文件末尾清理（已存在则不删，避免误伤）。
 */
const LIST_WORKSPACE = "/tmp/list-ws";
let createdListWorkspace: boolean | undefined;

function ensureListWorkspace(): void {
  if (existsSync(LIST_WORKSPACE)) return;
  mkdirSync(LIST_WORKSPACE, { recursive: true });
  createdListWorkspace = true;
}

afterAll(() => {
  if (createdListWorkspace) rmSync(LIST_WORKSPACE, { recursive: true, force: true });
});

describe("acp bridge session management (fake app-server)", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("initialize: 声明 sessionCapabilities.list / fork / delete", async () => {
    harness = connectBridge({ scenario: "session-mgmt", echo: true });
    const init = await harness.initializePromise;
    const caps = (init.agentCapabilities as Record<string, unknown>).sessionCapabilities;
    expect(caps).toMatchObject({ list: {}, fork: {}, delete: {} });
  });

  it("session/list 带 cwd：workspace.workspacePath = cwd、limit 1000；映射为 ACP SessionInfo", async () => {
    harness = connectBridge({
      scenario: "session-mgmt",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    // F7：list 的 cwd 必须是已存在的绝对目录（夹具按 workspacePath 精确相等过滤，
    // 固件里的路径就是 /tmp/list-ws；测试自己保证它存在并登记清理）。
    ensureListWorkspace();
    const listed = (await harness.request("session/list", {
      cwd: "/tmp/list-ws",
    })) as { sessions: Array<Record<string, unknown>>; nextCursor?: unknown };

    const sent = await waitForFixtureRequest(harness, "session/list");
    expect(sent.params?.workspace).toMatchObject({ workspacePath: "/tmp/list-ws" });
    expect(sent.params?.limit).toBe(1000);
    // 夹具按 workspacePath 精确过滤（3 项；其中 sess_list_no_workspace 本来就不在
    // 该 workspace 下）。
    expect(listed.sessions.map((session) => session.sessionId)).toEqual([
      "sess_list_full",
      "sess_list_empty_title",
      "sess_list_minimal",
    ]);
    // 完整项：epoch 毫秒 → ISO；app-server 的其它字段不透传。
    expect(listed.sessions[0]).toEqual({
      sessionId: "sess_list_full",
      cwd: "/tmp/list-ws",
      title: "Full session",
      updatedAt: new Date(1_700_000_120_000).toISOString(),
    });
    // 空标题与非数字 updatedAt 都不带对应键。
    expect(listed.sessions[1]).toEqual({ sessionId: "sess_list_empty_title", cwd: "/tmp/list-ws" });
    // 最小项（无 title / 无 updatedAt）同样合法。
    expect(listed.sessions[2]).toEqual({ sessionId: "sess_list_minimal", cwd: "/tmp/list-ws" });
    // 不带 nextCursor（桥一次取全，没有游标）。
    expect(listed.nextCursor).toBeUndefined();
    // 客户端侧 SDK schema 校验：真实 Zed 路径按同一 zod schema 反序列化；条数必须
    // 相等，否则「非法项被 vecSkipError 丢弃」也会 success。
    expectListResponseValid(listed, 3);
  });

  it("session/list 不带 cwd：请求里没有 workspace，列出全部（跳过缺 workspace 的项）", async () => {
    harness = connectBridge({
      scenario: "session-mgmt",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    const listed = (await harness.request("session/list", {})) as {
      sessions: Array<Record<string, unknown>>;
    };

    const sent = await waitForFixtureRequest(harness, "session/list");
    expect(sent.params && "workspace" in sent.params).toBe(false);
    expect(sent.params?.limit).toBe(1000);
    // sess_list_no_workspace 缺 workspace.workspacePath（ACP 的 cwd 必填）→ 跳过。
    expect(listed.sessions.map((session) => session.sessionId)).toEqual([
      "sess_list_full",
      "sess_list_empty_title",
      "sess_list_minimal",
    ]);
    expectListResponseValid(listed, 3);
  });

  it("session/list 忽略 cursor（桥从不返回 nextCursor，带了也按第一页处理）", async () => {
    harness = connectBridge({ scenario: "session-mgmt", echo: true });
    await harness.sessionIdPromise;
    const listed = (await harness.request("session/list", {
      cursor: "page-2",
    })) as { sessions: unknown[] };
    const sent = await waitForFixtureRequest(harness, "session/list");
    expect(sent.params && "cursor" in sent.params).toBe(false);
    expect(listed.sessions).toHaveLength(3);
  });

  it("session/fork 成功：新会话 id 来自 forkedSessionId，响应含 modes/configOptions，可正常 prompt", async () => {
    const timeline: string[] = [];
    harness = connectBridge({
      scenario: "session-mgmt",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      onUpdate: (update) => {
        const kind = (update.update as { sessionUpdate?: string })?.sessionUpdate;
        if (kind) timeline.push(kind);
      },
    });
    const sessionId = await harness.sessionIdPromise;
    // session/new 的激活后置通知（setImmediate）先落地，时间线只保留 fork 阶段。
    await new Promise((resolve) => setTimeout(resolve, 50));
    timeline.length = 0;
    const forkPromise = harness.request("session/fork", {
      sessionId,
      cwd: process.cwd(),
    });
    void forkPromise.then(
      () => timeline.push("RESPONSE"),
      () => timeline.push("RESPONSE"),
    );
    const forked = (await forkPromise) as Record<string, unknown>;
    expect(forked.sessionId).toBe("sess_forked_1");
    expect(forked.modes).toMatchObject({ currentModeId: "build" });
    expect(Array.isArray(forked.configOptions)).toBe(true);
    // 客户端侧 SDK schema 校验，并用 sessionId 做鉴别断言（防止 fallback 顶替）。
    const forkParsed = zForkSessionResponse.safeParse(forked);
    expect(forkParsed.success).toBe(true);
    expect(forkParsed.success && forkParsed.data.sessionId).toBe("sess_forked_1");

    const sent = await waitForFixtureRequest(harness, "session/fork");
    expect(sent.params?.sessionId).toBe(sessionId);
    // 分叉点 = 源会话**最后一条 assistant 消息**（fm-a2），不是第一条（fm-a1）也不是
    // 最后一条消息（fm-u3 是 user）。latestCheckpoint 在纯对话会话上没有检查点，不能用。
    expect(sent.params?.target).toEqual({ kind: "message", messageId: "fm-a2" });
    // 不带 expectedRevision：ACP 的 fork 请求没有 revision 概念。
    expect(sent.params && "expectedRevision" in sent.params).toBe(false);
    // 分叉前先读了一次源会话快照（分叉点来自它）。
    await waitForFixtureRequest(harness, "session/read");

    // 命令目录在 fork 响应之后到达（与 load 路径同一时机：激活后置的 setImmediate）。
    // 时间线已清场，这里只会是分叉出的新会话的命令目录。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(timeline).toContain("available_commands_update");
    const responseIndex = timeline.indexOf("RESPONSE");
    expect(responseIndex).toBeGreaterThanOrEqual(0);
    expect(timeline.slice(0, responseIndex)).not.toContain("available_commands_update");

    // 新会话已激活并订阅：对它发 session/prompt 能正常走完整个回合。
    const result = await harness.prompt("sess_forked_1", "hello forked");
    expect(result).toEqual({ stopReason: "end_turn" });
    const send = await waitForFixtureRequest(harness, "session/send");
    expect(send.params?.sessionId).toBe("sess_forked_1");
  });

  it("session/fork 源会话未加载：-32602 并提示先 load", async () => {
    harness = connectBridge({ scenario: "session-mgmt" });
    await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", { sessionId: "sess_not_loaded", cwd: process.cwd() })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("session/load");
  });

  it("session/fork 在途 prompt：-32602", async () => {
    // cancel-on-stop 场景的回合永不自行完成：prompt 在途（promptSettle 已占位）。
    harness = connectBridge({ scenario: "cancel-on-stop" });
    const sessionId = await harness.sessionIdPromise;
    const promptPromise = harness.prompt(sessionId, "long task");
    const error = await harness
      .request("session/fork", { sessionId, cwd: process.cwd() })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("prompt is running");
    await harness.cancel(sessionId);
    expect(await promptPromise).toEqual({ stopReason: "cancelled" });
  });

  it("session/fork cwd 与源会话不同：-32602（分叉继承源会话工作目录）", async () => {
    harness = connectBridge({ scenario: "session-mgmt" });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", { sessionId, cwd: "/tmp/somewhere-else" })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("inherits the source session");
  });

  it("session/fork 带了 mcpServers：-32602（分叉继承源会话 mcpServers）", async () => {
    harness = connectBridge({ scenario: "session-mgmt" });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", {
        sessionId,
        cwd: process.cwd(),
        mcpServers: [{ name: "extra", command: "node", args: [], env: [] }],
      })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("inherits mcpServers");
  });

  it("session/fork 带了 additionalDirectories：-32602（分叉继承源会话附加目录）", async () => {
    harness = connectBridge({ scenario: "session-mgmt" });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", {
        sessionId,
        cwd: process.cwd(),
        additionalDirectories: ["/tmp/extra-root"],
      })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("inherits additionalDirectories");
  });

  it("session/fork 空 cwd：-32602（SDK schema 放行空串，桥是唯一防线）", async () => {
    harness = connectBridge({ scenario: "session-mgmt" });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", { sessionId, cwd: "" })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("requires cwd");
  });

  it("session/fork cwd 尾斜杠：resolve 后与源会话相同 → 成功（客户端不必逐字符对上）", async () => {
    harness = connectBridge({ scenario: "session-mgmt", echo: true });
    const sessionId = await harness.sessionIdPromise;
    // process.cwd() + "/" 与 state.cwd 字符串不同，resolve 后相同：桥必须放行，
    // 否则客户端从 session/list 拿到的路径形态稍有差异就 fork 不了。
    const forked = (await harness.request("session/fork", {
      sessionId,
      cwd: `${process.cwd()}/`,
    })) as Record<string, unknown>;
    expect(forked.sessionId).toBe("sess_forked_1");
    await waitForFixtureRequest(harness, "session/fork");
  });

  it("session/fork：快照 cwd 与请求 cwd 不同（worktree）时按加载请求 cwd 放行，可 prompt", async () => {
    // session-mgmt-worktree 场景的快照带 workspacePath=/tmp/fake-session-cwd（受管
    // worktree 的形态），而桥是在 process.cwd() 上 load 的：state.cwd 是持久目录，
    // state.requestedCwd 才是客户端手里的路径。客户端照 session/list 拿到的 cwd
    // （= 加载请求路径）发 fork 必须成功，否则「list → load → fork」必被误拒。
    harness = connectBridge({ scenario: "session-mgmt-worktree", echo: true });
    const sessionId = await harness.sessionIdPromise;
    const forked = (await harness.request("session/fork", {
      sessionId,
      cwd: process.cwd(),
    })) as Record<string, unknown>;
    expect(forked.sessionId).toBe("sess_forked_1");
    // 新会话照常可用。
    expect(await harness.prompt("sess_forked_1", "after worktree fork")).toEqual({
      stopReason: "end_turn",
    });
  });

  it("session/fork：源会话没有 assistant 消息 → -32602（没有可分叉的分叉点）", async () => {
    harness = connectBridge({ scenario: "session-mgmt-no-assistant", echo: true });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", { sessionId, cwd: process.cwd() })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("no assistant message to fork from");
    // 没有分叉点就不该把 fork 发给 app-server。
    const methods = fixtureRequests(harness).map((record) => record.method);
    expect(methods).not.toContain("session/fork");
  });

  it("session/fork：读源会话快照失败 → -32603 并带原因", async () => {
    harness = connectBridge({ scenario: "session-mgmt-read-fail" });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", { sessionId, cwd: process.cwd() })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    expect((error as { message?: string }).message).toContain("read failed");
  });

  it("session/fork：夹具报 -32010（turn 进行中）时桥给 -32603 并带原因", async () => {
    harness = connectBridge({ scenario: "session-fork-busy" });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", { sessionId, cwd: process.cwd() })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    expect((error as { message?: string }).message).toContain(
      "Cannot fork while a prompt is running",
    );
  });

  it("session/fork：-32004（app-server 侧会话未激活）→ -32603 且追加 session/load 恢复提示", async () => {
    harness = connectBridge({ scenario: "session-fork-unloaded" });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/fork", { sessionId, cwd: process.cwd() })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    const message = (error as { message?: string }).message ?? "";
    // 原原因保留（不是按 message 匹配 code，而是统一追加提示）。
    expect(message).toContain("Session is not active");
    expect(message).toContain("session/load");
  });

  // ---- session/delete ----
  // 走 v4/command 的 deleteSession（软删除持久行 + 释放 resident runtime）。夹具
  // 在 session/list / v4/command 上回放真实信封形状，请求经 echo 通道断言。

  it("session/delete 已加载会话：v4/command 信封正确（workspace 来自 workspaceRef），成功后本地状态已清", async () => {
    harness = connectBridge({ scenario: "session-mgmt", echo: true });
    const sessionId = await harness.sessionIdPromise;
    const response = await harness.request("session/delete", { sessionId });
    // DeleteSessionResponse 只有可选 _meta；桥回 {}。
    expect(response).toEqual({});
    expectDeleteResponseValid(response);

    const sent = await waitForFixtureRequest(harness, "v4/command");
    const params = sent.params as Record<string, unknown>;
    expect(params.type).toBe("deleteSession");
    expect(params.sessionId).toBe(sessionId);
    expect(params.payload).toEqual({});
    expect(params.clientId).toBe("zcode-acp-bridge");
    expect(typeof params.commandId).toBe("string");
    expect((params.commandId as string).length).toBeGreaterThan(0);
    expect(typeof params.issuedAt).toBe("number");
    // 已加载会话：workspace 由 workspaceRef(state.cwd) 构造。state.cwd 是**快照里的
    // 权威会话目录**（readSnapshotSessionCwd 优先 session.workspace.workspacePath，
    // 其次最后一条 assistant 消息的 info.path.cwd）；本场景 fixtures 的 assistant
    // 消息带 path.cwd=/tmp/fake，因此 workspace 是 /tmp/fake 而不是请求 cwd。
    expect(params.workspace).toEqual({ workspacePath: "/tmp/fake", workspaceKey: "fake" });
    // 已加载会话不需要 session/list 查 workspace。
    expect(recordedMethods(harness)).not.toContain("session/list");

    // 本地清理：会话已出表 → 再发 prompt 报 unknown session。
    const error = await harness.promptUnknown(sessionId).catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("unknown session");
  });

  it("session/delete 未加载会话：信封**没有** workspace 键，且不预先发 session/list", async () => {
    harness = connectBridge({ scenario: "session-mgmt", echo: true });
    await harness.sessionIdPromise;
    // sess_list_full 只在持久化事实里（不在本连接的会话表）。未加载会话刻意不带
    // workspace：list 出参的 workspace 缺 identity，带上会让 WS 宿主会话在 lineage
    // 校验处失败（见 buildDeleteSessionEnvelope 注释）。
    const response = await harness.request("session/delete", { sessionId: "sess_list_full" });
    expect(response).toEqual({});
    expectDeleteResponseValid(response);

    const sent = await waitForFixtureRequest(harness, "v4/command");
    const params = sent.params as Record<string, unknown>;
    expect(params.sessionId).toBe("sess_list_full");
    expect("workspace" in params).toBe(false);
    // 不再预先查 workspace。
    expect(recordedMethods(harness)).not.toContain("session/list");
  });

  it("session/delete 不存在的会话：ACK accepted 后成功（幂等由服务端 notFound 兜底，桥不预查）", async () => {
    harness = connectBridge({ scenario: "session-mgmt", echo: true });
    await harness.sessionIdPromise;
    const response = await harness.request("session/delete", { sessionId: "sess_never_existed" });
    expect(response).toEqual({});
    expectDeleteResponseValid(response);

    // 命令照常发给 app-server（不带 workspace）；真实服务端对不存在的会话走
    // 冷恢复 notFound → queryUnavailable 兜底，桥再复查 list 收口（见下一条）。
    const sent = await waitForFixtureRequest(harness, "v4/command");
    expect(sent.params?.sessionId).toBe("sess_never_existed");
    expect(recordedMethods(harness)).not.toContain("session/list");
  });

  it("session/delete ACK failed（executionFailed）→ -32603，message 带 reasonCode 与 message", async () => {
    harness = connectBridge({ scenario: "session-delete-ack-failed", echo: true });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/delete", { sessionId })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    const message = (error as { message?: string }).message ?? "";
    expect(message).toContain("fault.command.executionFailed");
    expect(message).toContain("deleteSession failed in fixture");
    // 失败不清理本地状态：会话仍可 prompt（这里只断言仍在会话表——prompt 会走
    // 场景回合并正常结算）。
    expect(await harness.prompt(sessionId, "still alive")).toEqual({ stopReason: "end_turn" });
  });

  it("session/delete ACK failed + queryUnavailable 且复查 list 为空 → 成功（会话确实已不在）", async () => {
    harness = connectBridge({ scenario: "session-delete-ack-query-unavailable", echo: true });
    const sessionId = await harness.sessionIdPromise;
    const response = await harness.request("session/delete", { sessionId });
    expect(response).toEqual({});
    expectDeleteResponseValid(response);
    // 兜底 ACK 后必须复查持久化事实（不能直接判成功）。
    const listed = await waitForFixtureRequest(harness, "session/list");
    expect(listed.params?.sessionIds).toEqual([sessionId]);
    // 复查为空 → 会话确实已不在 → 照常做本地清理。
    const error = await harness.promptUnknown(sessionId).catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
  });

  it("session/delete ACK failed + queryUnavailable 但复查 list 仍有 → -32603 且不做本地清理", async () => {
    // queryUnavailable 是 prepareDecision 任何异常的兜底（冷恢复失败也算），不能当成功。
    harness = connectBridge({
      scenario: "session-delete-ack-query-unavailable-still-exists",
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/delete", { sessionId })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    const message = (error as { message?: string }).message ?? "";
    expect(message).toContain("could not be confirmed");
    expect(message).toContain("fault.command.queryUnavailable");
    expect(message).toContain("still exists");
    // 没删掉就不能清本地状态：会话仍可正常跑回合。
    expect(await harness.prompt(sessionId, "still alive")).toEqual({ stopReason: "end_turn" });
  });

  it("session/delete ACK failed + queryUnavailable 但复查 list 响应畸形 → -32603 且不做本地清理", async () => {
    // 复查响应形状畸形不能当成「查不到 → 已删除」（那是 fail-open）：桥无法确认
    // 副作用是否发生，必须拒绝并保留本地状态。
    harness = connectBridge({
      scenario: "session-delete-ack-query-unavailable-malformed",
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/delete", { sessionId })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    const message = (error as { message?: string }).message ?? "";
    expect(message).toContain("could not be confirmed");
    expect(message).toContain("fault.command.queryUnavailable");
    expect(message).toContain("unexpected shape");
    // 确实发过复查请求（该分支才是被覆盖的那个）。
    const listed = await waitForFixtureRequest(harness, "session/list");
    expect(listed.params?.sessionIds).toEqual([sessionId]);
    // 没删掉就不能清本地状态：会话仍可正常跑回合。
    expect(await harness.prompt(sessionId, "still alive")).toEqual({ stopReason: "end_turn" });
  });

  it("session/delete ACK rejected → -32603", async () => {
    harness = connectBridge({ scenario: "session-delete-ack-rejected", echo: true });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/delete", { sessionId })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    const message = (error as { message?: string }).message ?? "";
    expect(message).toContain("rejected");
    expect(message).toContain("proto.invalidPayload");
  });

  it("session/delete 会话有在途 prompt：-32602 且不发 v4/command", async () => {
    // cancel-on-stop 场景的回合永不自行完成：prompt 在途（promptSettle 已占位）。
    harness = connectBridge({ scenario: "cancel-on-stop", echo: true });
    const sessionId = await harness.sessionIdPromise;
    const promptPromise = harness.prompt(sessionId, "long task");
    const error = await harness
      .request("session/delete", { sessionId })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("prompt is running");
    // 桥在发任何 app-server 请求之前就拒绝：没有删除命令。
    expect(recordedMethods(harness)).not.toContain("v4/command");
    await harness.cancel(sessionId);
    expect(await promptPromise).toEqual({ stopReason: "cancelled" });
  });

  it("session/delete 空 sessionId：-32602（SDK schema 放行空串，桥是唯一防线）", async () => {
    harness = connectBridge({ scenario: "session-mgmt" });
    await harness.sessionIdPromise;
    const error = await harness
      .request("session/delete", { sessionId: "" })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("requires sessionId");
  });
});
