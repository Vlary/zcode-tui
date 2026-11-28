import { afterEach, describe, expect, it, vi } from "vitest";
import { createBridgeSessionState, inheritSessionRuntimeState } from "../src/acp/session-events.js";
import {
  ALL_SCENARIOS_CAPABILITIES,
  connectBridge,
  type Harness,
} from "./helpers/acp-bridge-harness.js";

// F4/F5：会话重激活的状态机。
// - F4：load 回退冷路径的 activate 在**入表之前**完成运行态继承——旧实现把迁移
//   放在 activate 返回之后，窗口内到达的回合终态与工具事件落在空 state 上被丢弃。
// - F5：activate 失败（subscribe 报错）必须回滚会话表，不留半激活条目。
vi.setConfig({ testTimeout: 20_000, retry: 2 });

function updatesOfKind(harness: Harness, kind: string): Array<Record<string, unknown>> {
  return harness.updates
    .filter((update) => (update.update as { sessionUpdate?: string })?.sessionUpdate === kind)
    .map((update) => update.update as Record<string, unknown>);
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("createBridgeSessionState / inheritSessionRuntimeState（F4 纯函数）", () => {
  it("inheritFrom：五个 readonly 缓存沿用同一对象，运行态按值复制", () => {
    const source = createBridgeSessionState();
    source.seenToolCalls.add("tc1");
    source.toolNames.set("tc1", "Bash");
    source.toolInputs.set("tc1", { command: "ls" });
    source.cancelRequested = true;
    const settle = () => {};
    source.promptSettle = settle;
    const target = createBridgeSessionState(source);
    expect(target.seenToolCalls).toBe(source.seenToolCalls);
    expect(target.lastProgressAt).toBe(source.lastProgressAt);
    expect(target.toolInputs).toBe(source.toolInputs);
    expect(target.toolNames).toBe(source.toolNames);
    expect(target.toolDiffs).toBe(source.toolDiffs);
    expect(target.cancelRequested).toBe(true);
    expect(target.promptSettle).toBe(settle);
    // 共享对象：一侧写入另一侧可见。
    target.toolNames.set("tc2", "Read");
    expect(source.toolNames.get("tc2")).toBe("Read");
  });

  it("不传 inheritFrom：全新独立缓存", () => {
    const first = createBridgeSessionState();
    const second = createBridgeSessionState();
    expect(first.seenToolCalls).not.toBe(second.seenToolCalls);
    expect(first.cancelRequested).toBe(false);
  });

  it("inheritSessionRuntimeState：把运行态搬回目标（不触碰共享缓存）", () => {
    const target = createBridgeSessionState();
    const source = createBridgeSessionState();
    source.cancelRequested = true;
    source.promptReject = () => {};
    source.toolNames.set("tc1", "Bash");
    // 先记下两者各自的缓存对象，断言搬运行态时缓存不被共享/覆盖。
    const targetSeen = target.seenToolCalls;
    const sourceSeen = source.seenToolCalls;
    inheritSessionRuntimeState(target, source);
    expect(target.cancelRequested).toBe(true);
    expect(target.promptReject).toBe(source.promptReject);
    expect(target.seenToolCalls).toBe(targetSeen);
    expect(source.seenToolCalls).toBe(sourceSeen);
    expect(target.seenToolCalls).not.toBe(source.seenToolCalls);
    expect(target.toolNames.size).toBe(0);
    expect(source.toolNames.get("tc1")).toBe("Bash");
    // R3 的回合归属字段一并搬运。
    source.promptTurnId = "turn-1";
    source.turnId = "turn-1";
    inheritSessionRuntimeState(target, source);
    expect(target.promptTurnId).toBe("turn-1");
    expect(target.turnId).toBe("turn-1");
  });
});

describe("load 回退的迁移时机（F4）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("终态落在「入表之后、activate 返回之前」的窗口内：prompt 正常结算且工具结果不丢工具名", async () => {
    harness = connectBridge({
      scenario: "replay-subscribe-window",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    // 1) 冷 load sess_read_fail 进本地表（resume 成功、subscribe 成功）。
    await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 2) 回合开始：fixture 发 tool_call（带 toolName）后挂起不结算。
    const promptPromise = harness.prompt("sess_read_fail", "run");
    await waitFor(() => updatesOfKind(harness!, "tool_call").length > 0);
    // 3) 回合进行中第二次 load：read 报错 → 回退冷路径 activate。fixture 在
    //    **应答 session/subscribe 之前**发出工具结果与 turn.completed——旧实现
    //    的迁移在 activate 返回之后，这一窗口内的两条事件会落在空 state 上被丢弃。
    await harness.request("session/load", {
      sessionId: "sess_read_fail",
      cwd: process.cwd(),
      mcpServers: [],
    });
    // 4) 终态必须结算 prompt（旧实现只能等 10 分钟兜底，用例超时失败）。
    expect(await promptPromise).toEqual({ stopReason: "end_turn" });
    // 5) 工具结果事件不丢工具名：终态 tool_call_update 带 name: Bash（缓存按 id
    //    回查；迁移太晚时 toolNames 是空的）。
    const completed = updatesOfKind(harness, "tool_call_update").filter(
      (update) => update.toolCallId === "tc-window" && update.status === "completed",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]!.name).toBe("Bash");
  });
});

describe("activate 失败的回滚（F5）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("session/subscribe 报错：session/new 失败且该会话不在桥的会话表里", async () => {
    harness = connectBridge({
      scenario: "subscribe-rejected",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const created = await harness.newSessionPromise.catch((error: unknown) => error);
    expect((created as { code?: number }).code).toBe(-32603);
    // 修复前：activate 在入表之后失败，会话表里留下一个没有 settings 的半激活条目
    // （prompt 不报 "unknown session"，而是走进一个永远不完整的会话）。
    const promptError = await harness.prompt("sess_fake_1", "hi").catch((error: unknown) => error);
    expect((promptError as { code?: number }).code).toBe(-32602);
    expect((promptError as { message?: string }).message).toContain("unknown session");
  });
});
