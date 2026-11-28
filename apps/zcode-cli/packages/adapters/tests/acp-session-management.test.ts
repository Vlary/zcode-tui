import { describe, expect, it } from "vitest";
// SDK 顶层入口不导出 zod schema（package.json 的 exports 只开放 "." 与
// experimental/*、schema/*.json，没有 zod.gen），测试只能指向 dist 内的生成文件。
// 这是**测试专用**的内部路径：SDK 升版时这条 import 可能需要跟着改。
import {
  zDeleteSessionResponse,
  zListSessionsResponse,
} from "../../../../../node_modules/@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import {
  buildDeleteSessionEnvelope,
  interpretDeleteAck,
  isBusyForDelete,
  latestAssistantMessageId,
  toAcpSessionInfo,
} from "../src/acp/session-management.js";

// app-server ZCodeSessionInfo → ACP SessionInfo 的纯函数单测（session/list 的映射
// 层）：wire 是宽松读取，任何字段缺失/类型漂移都不得让整批列表失败。

describe("toAcpSessionInfo", () => {
  it("完整项：保留 sessionId/cwd/title，epoch 毫秒转 ISO，剔除 app-server 其它字段", () => {
    expect(
      toAcpSessionInfo({
        sessionId: "sess_1",
        workspace: { workspacePath: "/work/a", workspaceKey: "a" },
        sessionKind: "main",
        title: "Fix the bug",
        mode: "build",
        status: "idle",
        model: { providerId: "prov", modelId: "m1" },
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_120_000,
      }),
    ).toEqual({
      sessionId: "sess_1",
      cwd: "/work/a",
      title: "Fix the bug",
      updatedAt: "2023-11-14T22:15:20.000Z",
    });
  });

  it("缺 workspace / workspacePath 非字符串 / 缺 sessionId → 整项跳过（ACP cwd 必填）", () => {
    expect(toAcpSessionInfo({ sessionId: "sess_1", title: "t" })).toBeUndefined();
    expect(toAcpSessionInfo({ sessionId: "sess_1", workspace: {} })).toBeUndefined();
    expect(
      toAcpSessionInfo({ sessionId: "sess_1", workspace: { workspacePath: 42 } }),
    ).toBeUndefined();
    expect(toAcpSessionInfo({ workspace: { workspacePath: "/w" } })).toBeUndefined();
    expect(toAcpSessionInfo(undefined)).toBeUndefined();
    expect(toAcpSessionInfo("sess_1")).toBeUndefined();
    expect(toAcpSessionInfo([])).toBeUndefined();
  });

  it("空标题、纯空白标题与非字符串 title 都不带上（值取 trim 后）", () => {
    const base = { sessionId: "sess_1", workspace: { workspacePath: "/w" } };
    expect(toAcpSessionInfo({ ...base, title: "" })).toEqual({ sessionId: "sess_1", cwd: "/w" });
    expect(toAcpSessionInfo({ ...base, title: 42 })).toEqual({ sessionId: "sess_1", cwd: "/w" });
    // 纯空白：trim 后为空 → 不带（此前会原样带上 "  "）。
    expect(toAcpSessionInfo({ ...base, title: "   " })).toEqual({ sessionId: "sess_1", cwd: "/w" });
    expect(toAcpSessionInfo({ ...base, title: "\t\n " })).toEqual({
      sessionId: "sess_1",
      cwd: "/w",
    });
    // 前后有空白但有内容：带 trim 后的值。
    expect(toAcpSessionInfo({ ...base, title: "  Padded  " })).toEqual({
      sessionId: "sess_1",
      cwd: "/w",
      title: "Padded",
    });
  });

  it("updatedAt 非数字 / 非有限数 / 超出 Date 范围 / 年份超 9999 → 不带该字段", () => {
    const base = { sessionId: "sess_1", workspace: { workspacePath: "/w" } };
    for (const updatedAt of ["1700000000000", null, Number.NaN, Number.POSITIVE_INFINITY, 1e20]) {
      expect(toAcpSessionInfo({ ...base, updatedAt })).toEqual({ sessionId: "sess_1", cwd: "/w" });
    }
    // 年份 10000+：Date 输出扩展形式（"+010000-…"），不是 RFC 3339 的 4 位年份。
    expect(new Date(Date.UTC(10_000, 0, 1)).toISOString()).toMatch(/^\+010000-/);
    expect(toAcpSessionInfo({ ...base, updatedAt: Date.UTC(10_000, 0, 1) })).toEqual({
      sessionId: "sess_1",
      cwd: "/w",
    });
    // 年 9999 边界内照常转换。
    expect(toAcpSessionInfo({ ...base, updatedAt: Date.UTC(9999, 11, 31) })).toEqual({
      sessionId: "sess_1",
      cwd: "/w",
      updatedAt: "9999-12-31T00:00:00.000Z",
    });
  });

  it("最小项通过 SDK zListSessionsResponse 校验，且没有项被静默丢弃", () => {
    // SDK 的 zod 反序列化是宽容的（dist/schema-deserialize.js 用 .catch(fallback)，
    // 数组里的非法项被 vecSkipError 直接丢弃）——只看 success 近乎恒真。这里断言
    // 输入条数 == 解析后条数，证明桥发出的每一项都真的被接受。
    const inputs = [
      { sessionId: "sess_min", workspace: { workspacePath: "/w" } },
      { sessionId: "sess_full", workspace: { workspacePath: "/w2" }, title: "Title" },
    ];
    const sessions = inputs.map(toAcpSessionInfo);
    const parsed = zListSessionsResponse.safeParse({ sessions });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.sessions).toHaveLength(inputs.length);
    expect(parsed.data.sessions.map((session) => session.sessionId)).toEqual([
      "sess_min",
      "sess_full",
    ]);
    // 没有 title / updatedAt 的项不带这两个键（nextCursor 同样缺省）。
    expect(parsed.data.sessions[0]).toEqual({ sessionId: "sess_min", cwd: "/w" });
    expect(parsed.data.nextCursor).toBeUndefined();
  });

  it("非法项确实会被 SDK 静默丢弃（证明上一条断言有分辨力）", () => {
    const parsed = zListSessionsResponse.safeParse({ sessions: [null, 1, "x"] });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.sessions).toHaveLength(0);
  });
});

// session/delete 的信封构造（纯函数）：字段由 commandEnvelopeSchema
// （packages/shared/src/zcode-protocol-v4/command.ts:444-462）约束。
describe("buildDeleteSessionEnvelope", () => {
  const workspace = {
    workspacePath: "/work/a",
    workspaceKey: "a",
    workspaceIdentity: "remote:server-1:/work/a",
  };

  it("固定字段：type/sessionId/payload 空对象、clientId 固定、issuedAt 是毫秒数字", () => {
    const envelope = buildDeleteSessionEnvelope({ sessionId: "sess_1", now: 1_700_000_000_000 });
    expect(envelope.type).toBe("deleteSession");
    expect(envelope.sessionId).toBe("sess_1");
    expect(envelope.payload).toEqual({});
    expect(envelope.clientId).toBe("zcode-acp-bridge");
    expect(envelope.issuedAt).toBe(1_700_000_000_000);
    expect(typeof envelope.issuedAt).toBe("number");
    // 不需要 baseRevision / baseLogEpoch（deleteSession 不是 CAS / row-target 命令）。
    expect("baseRevision" in envelope).toBe(false);
    expect("baseLogEpoch" in envelope).toBe(false);
  });

  it("commandId 非空且两次不同（随机 uuid，不校验格式但必须唯一）", () => {
    const a = buildDeleteSessionEnvelope({ sessionId: "sess_1" });
    const b = buildDeleteSessionEnvelope({ sessionId: "sess_1" });
    expect(a.commandId.length).toBeGreaterThan(0);
    expect(a.commandId).not.toBe(b.commandId);
  });

  it("workspace 有则原样带上（含 identity / remoteSessionId），无则彻底缺席", () => {
    // 只有本连接已加载的会话才带 workspace（未加载会话刻意不带，理由见源码注释）。
    expect(buildDeleteSessionEnvelope({ sessionId: "s", workspace }).workspace).toEqual(workspace);
    const without = buildDeleteSessionEnvelope({ sessionId: "s" });
    expect("workspace" in without).toBe(false);
  });

  it("可选覆盖：显式 commandId 与 now 生效（测试可注入）", () => {
    const envelope = buildDeleteSessionEnvelope({
      sessionId: "s",
      commandId: "cmd_fixed",
      now: 42,
    });
    expect(envelope.commandId).toBe("cmd_fixed");
    expect(envelope.issuedAt).toBe(42);
  });
});

// v4/command ACK → 桥的判定（纯函数）。三态：applied / unconfirmed / failed。
describe("interpretDeleteAck", () => {
  it("accepted / noop / duplicate 都是 applied", () => {
    for (const status of ["accepted", "noop", "duplicate"]) {
      expect(interpretDeleteAck({ commandId: "c", status, revisionAtDecision: 1 })).toEqual({
        kind: "applied",
        status,
      });
    }
  });

  it("failed + fault.command.queryUnavailable 是 unconfirmed（不是成功，也不是明确失败）", () => {
    // 它是 command-inbox 外层 catch 的兜底：prepareDecision 任何异常都回它，
    // 「真的不存在」与「冷恢复失败」ACK 完全相同，桥必须再查持久化事实。
    expect(
      interpretDeleteAck({
        commandId: "c",
        status: "failed",
        reasonCode: "fault.command.queryUnavailable",
        revisionAtDecision: 0,
      }),
    ).toEqual({ kind: "unconfirmed", reasonCode: "fault.command.queryUnavailable" });
  });

  it("failed + 其它 reasonCode → failed，message 含 status / reasonCode / message", () => {
    const outcome = interpretDeleteAck({
      commandId: "c",
      status: "failed",
      reasonCode: "fault.command.executionFailed",
      message: "delete failed",
      revisionAtDecision: 2,
    });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.message).toContain("status failed");
    expect(outcome.message).toContain("fault.command.executionFailed");
    expect(outcome.message).toContain("delete failed");
  });

  it("failed 缺 reasonCode 且缺 message：仍是 failed，message 只带 status", () => {
    const outcome = interpretDeleteAck({ commandId: "c", status: "failed" });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.message).toContain("status failed");
    expect(outcome.message).not.toContain("reasonCode");
  });

  it("rejected → failed（含 reasonCode 与 message）", () => {
    const outcome = interpretDeleteAck({
      commandId: "c",
      status: "rejected",
      reasonCode: "proto.invalidPayload",
      message: "bad envelope",
      revisionAtDecision: 0,
    });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.message).toContain("proto.invalidPayload");
    expect(outcome.message).toContain("bad envelope");
  });

  it("stale / 未知 status → failed（桥不替客户端猜副作用是否发生）", () => {
    for (const status of ["stale", "something-else"]) {
      const outcome = interpretDeleteAck({ commandId: "c", status, revisionAtDecision: 3 });
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") continue;
      expect(outcome.message).toContain(status);
    }
  });

  it("非对象 / 缺 status → failed 并说明形状（不抛错）", () => {
    for (const ack of [undefined, null, "accepted", 42, [], [{ status: "accepted" }]]) {
      const outcome = interpretDeleteAck(ack);
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") continue;
      expect(outcome.message).toContain("unexpected v4/command response");
    }
    const missing = interpretDeleteAck({ commandId: "c", revisionAtDecision: 1 });
    expect(missing.kind).toBe("failed");
    if (missing.kind !== "failed") return;
    expect(missing.message).toContain("unexpected v4/command response");
  });
});

// 「在途 prompt」只对本连接会话表里的会话有效（跨连接会话桥看不到 turn 状态）。
describe("isBusyForDelete", () => {
  it("会话在表里且有 promptSettle / promptReject → busy", () => {
    expect(isBusyForDelete(new Map([["s1", { promptSettle: () => {} }]]), "s1")).toBe(true);
    expect(isBusyForDelete(new Map([["s1", { promptReject: () => {} }]]), "s1")).toBe(true);
  });

  it("会话在表里但没有在途 prompt / 不在表里 → 不 busy", () => {
    expect(isBusyForDelete(new Map([["s1", {}]]), "s1")).toBe(false);
    expect(isBusyForDelete(new Map(), "s1")).toBe(false);
  });
});

// **只验证 SDK 自己的 zod schema 行为**（DeleteSessionResponse），不经过生产代码：
// 这些用例不守护桥的实现，只记录「这个 schema 有多宽松」，避免读者误以为它们
// 覆盖了桥的返回形状。zDeleteSessionResponse 的 _meta 有 defaultOnError catch，
// 所以 success 近乎恒真——补一条非对象被拒的对照证明它有分辨力。
describe("SDK schema 行为（不经过生产代码）: DeleteSessionResponse", () => {
  it("空对象通过 zDeleteSessionResponse 解析（这是桥实际回的值）", () => {
    const parsed = zDeleteSessionResponse.safeParse({});
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toEqual({});
  });

  it("非对象（null / 字符串 / 数字 / 数组）被拒——证明上面那条有分辨力", () => {
    for (const value of [null, "{}", 42, [], undefined]) {
      expect(zDeleteSessionResponse.safeParse(value).success).toBe(false);
    }
  });

  it("追踪字段不透传：非 _meta 的未知键被剥掉", () => {
    const parsed = zDeleteSessionResponse.safeParse({ status: "accepted", extra: 1 });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toEqual({});
  });
});

// session/fork 的分叉点：源会话最后一条 assistant 消息的 id（wire 字段
// info.messageId，zcode-protocol-legacy-types.ts:253-275 / message-mapper.ts:43）。
describe("latestAssistantMessageId", () => {
  const msg = (role: string, messageId: unknown) => ({
    info: { role, messageId },
    parts: [],
  });

  it("多轮对话：取最后一条 assistant，跳过其后的 user", () => {
    expect(
      latestAssistantMessageId({
        messages: [
          msg("user", "m-u1"),
          msg("assistant", "m-a1"),
          msg("user", "m-u2"),
          msg("assistant", "m-a2"),
          msg("user", "m-u3"),
        ],
      }),
    ).toBe("m-a2");
  });

  it("assistant 在中间且后面全是 user / 别的 role → 仍取那条 assistant", () => {
    expect(
      latestAssistantMessageId({
        messages: [msg("user", "m-u1"), msg("assistant", "m-a1"), msg("system", "m-s1")],
      }),
    ).toBe("m-a1");
  });

  it("系统 timeline 事件（semantics.origin: system）不是对话内容：跳过它，取更早的 assistant；只有它时 → undefined", () => {
    const timeline = {
      info: { role: "assistant", messageId: "tl-1", semantics: { origin: "system" } },
      parts: [{ type: "timeline_event" }],
    };
    expect(latestAssistantMessageId({ messages: [msg("assistant", "m-a1"), timeline] })).toBe(
      "m-a1",
    );
    expect(latestAssistantMessageId({ messages: [msg("user", "m-u1"), timeline] })).toBeUndefined();
  });

  it("空数组 / 没有 assistant / messages 不是数组 / 快照非对象 → undefined", () => {
    expect(latestAssistantMessageId({ messages: [] })).toBeUndefined();
    expect(latestAssistantMessageId({ messages: [msg("user", "m-u1")] })).toBeUndefined();
    expect(latestAssistantMessageId({ messages: "nope" })).toBeUndefined();
    expect(latestAssistantMessageId({})).toBeUndefined();
    expect(latestAssistantMessageId(undefined)).toBeUndefined();
    expect(latestAssistantMessageId(null)).toBeUndefined();
    expect(latestAssistantMessageId("snapshot")).toBeUndefined();
  });

  it("info 缺失 / messageId 缺失或非字符串 → 跳过该项，不抛错", () => {
    expect(
      latestAssistantMessageId({
        messages: [
          { parts: [] }, // 没有 info
          msg("assistant", ""), // 空 id
          msg("assistant", 42), // 非字符串
          msg("assistant", "m-a1"),
        ],
      }),
    ).toBe("m-a1");
    // 全部无效 → undefined（而不是抛错）。
    expect(
      latestAssistantMessageId({ messages: [null, 1, "x", { info: { role: "assistant" } }] }),
    ).toBeUndefined();
  });
});
