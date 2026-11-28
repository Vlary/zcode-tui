// harness 草稿首发重发幂等的纯函数单测（resolveHarnessFirstSendCommandId /
// settleHarnessFirstSendRecord / isHarnessFirstSendAccepted）。
// 传输错误后「请求可能已到服务端、应答没回来」的重发场景：同文本同 harness 同作用域
// 复用 commandId 命中服务端按 (sessionId, commandId) 的去重缓存；文本 / harness /
// 作用域任一变化换新 id（换 harness 复用旧 id 会命中旧 harness 创建的会话；跨工作区
// 复用会导航到先前工作区的任务）。结算：只有传输错误保留记录，拿到任何已落定 ACK
//（含 failed——服务端对已落定失败原样重放不再执行）都清空。
import { describe, expect, it } from "vitest";
import {
  isHarnessFirstSendAccepted,
  resolveHarnessFirstSendCommandId,
  settleHarnessFirstSendRecord,
  type HarnessFirstSendRecord,
} from "@/v4/composer/harnessDraftFirstSend.js";

function makeIdGen(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}_${(n += 1)}`;
}

const prevRecord: HarnessFirstSendRecord = {
  commandId: "cmd_fixed",
  text: "你好",
  harnessId: "echo",
  scope: "/ws",
};

describe("resolveHarnessFirstSendCommandId", () => {
  it("首次（prev 为 null）：生成新 commandId 并记录意图三字段", () => {
    const gen = makeIdGen("first");
    const { commandId, next } = resolveHarnessFirstSendCommandId(
      null,
      { text: "你好", harnessId: "echo", scope: "/ws" },
      gen,
    );
    expect(commandId).toBe("first_1");
    expect(next).toEqual({ commandId: "first_1", text: "你好", harnessId: "echo", scope: "/ws" });
  });

  it("同文本同 harness 同作用域重发：复用 prev 的 commandId（引用不变）", () => {
    const { commandId, next } = resolveHarnessFirstSendCommandId(
      prevRecord,
      { text: "你好", harnessId: "echo", scope: "/ws" },
      makeIdGen("new"),
    );
    expect(commandId).toBe("cmd_fixed");
    expect(next).toBe(prevRecord);
  });

  it("同文本、不同 harness：换新 commandId（复用会命中旧 harness 创建的会话）", () => {
    const { commandId, next } = resolveHarnessFirstSendCommandId(
      prevRecord,
      { text: "你好", harnessId: "gemini", scope: "/ws" },
      makeIdGen("new"),
    );
    expect(commandId).toBe("new_1");
    expect(next).toEqual({
      commandId: "new_1",
      text: "你好",
      harnessId: "gemini",
      scope: "/ws",
    });
    expect(next).not.toBe(prevRecord);
  });

  it("文本变化：换新 commandId 并替换记录", () => {
    const { commandId, next } = resolveHarnessFirstSendCommandId(
      prevRecord,
      { text: "新文本", harnessId: "echo", scope: "/ws" },
      makeIdGen("new"),
    );
    expect(commandId).toBe("new_1");
    expect(next).toEqual({
      commandId: "new_1",
      text: "新文本",
      harnessId: "echo",
      scope: "/ws",
    });
    expect(next).not.toBe(prevRecord);
  });

  it("作用域变化（同文本同 harness、不同工作区）：换新 commandId（跨工作区复用会导航到先前工作区的任务）", () => {
    const { commandId, next } = resolveHarnessFirstSendCommandId(
      prevRecord,
      { text: "你好", harnessId: "echo", scope: "/other-ws" },
      makeIdGen("new"),
    );
    expect(commandId).toBe("new_1");
    expect(next).toEqual({
      commandId: "new_1",
      text: "你好",
      harnessId: "echo",
      scope: "/other-ws",
    });
    expect(next).not.toBe(prevRecord);
  });

  it("成功后清空记录（prev=null）：再次 resolve 等价于首次，生成新 id", () => {
    const gen = makeIdGen("gen");
    const first = resolveHarnessFirstSendCommandId(
      null,
      { text: "你好", harnessId: "echo", scope: "/ws" },
      gen,
    );
    // 调用方在 accepted/duplicate 后置 null（成功结算语义）。
    const second = resolveHarnessFirstSendCommandId(
      null,
      { text: "你好", harnessId: "echo", scope: "/ws" },
      gen,
    );
    expect(second.commandId).not.toBe(first.commandId);
  });
});

describe("settleHarnessFirstSendRecord（发送结束后的记录结算）", () => {
  const outcome = (status: string): { kind: "ack"; status: string } => ({ kind: "ack", status });

  it("已落定 ACK 全部清空：accepted / duplicate / failed / rejected / stale / noop", () => {
    for (const status of ["accepted", "duplicate", "failed", "rejected", "stale", "noop"]) {
      expect(settleHarnessFirstSendRecord(prevRecord, outcome(status))).toBeNull();
    }
  });

  it("传输错误保留记录（请求可能已在服务端执行，重发仍复用 commandId）", () => {
    expect(settleHarnessFirstSendRecord(prevRecord, { kind: "transport-error" })).toBe(prevRecord);
    expect(settleHarnessFirstSendRecord(null, { kind: "transport-error" })).toBeNull();
  });
});

describe("isHarnessFirstSendAccepted", () => {
  it("accepted 与 duplicate 都算成功；其余（failed/rejected/stale/noop）不算", () => {
    expect(isHarnessFirstSendAccepted("accepted")).toBe(true);
    expect(isHarnessFirstSendAccepted("duplicate")).toBe(true);
    expect(isHarnessFirstSendAccepted("failed")).toBe(false);
    expect(isHarnessFirstSendAccepted("rejected")).toBe(false);
    expect(isHarnessFirstSendAccepted("stale")).toBe(false);
    expect(isHarnessFirstSendAccepted("noop")).toBe(false);
  });
});
