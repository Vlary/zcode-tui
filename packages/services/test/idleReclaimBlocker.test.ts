// 空闲 agent runtime 回收的阻塞原因判定（清道夫安全边界的纯函数部分）。
// 闭包侧 readReclaimBlocker 只是把真实 client/路由快照投进这里的输入；各 flag
// 的优先级与阈值语义由本文件锁定。
import { describe, expect, it } from "vitest";
import {
  evaluateIdleReclaimBlocker,
  RECLAIM_PROBE_TIMEOUT_MS,
  RECLAIM_QUIET_MS,
  type IdleReclaimBlockerInput,
} from "../src/zcode-agent/zcodeAgentService.js";

function baseInput(overrides?: Partial<IdleReclaimBlockerInput>): IdleReclaimBlockerInput {
  return {
    sharedRuntime: false,
    clientDisposed: false,
    storageStartupWaiting: false,
    pendingOperationRequestCount: 0,
    lastOperationAtMs: 1_000,
    nowMs: 1_000 + RECLAIM_QUIET_MS,
    quietMs: RECLAIM_QUIET_MS,
    workspaceStartupStarting: false,
    hasConversationSubscriber: false,
    ...overrides,
  };
}

describe("evaluateIdleReclaimBlocker", () => {
  it("常量语义：静默期 60s、release 探测超时 15s", () => {
    expect(RECLAIM_QUIET_MS).toBe(60_000);
    expect(RECLAIM_PROBE_TIMEOUT_MS).toBe(15_000);
  });

  it("全部条件满足时返回 null（可回收）", () => {
    expect(evaluateIdleReclaimBlocker(baseInput())).toBeNull();
  });

  it("shared-runtime 优先级最高", () => {
    expect(
      evaluateIdleReclaimBlocker(
        baseInput({
          sharedRuntime: true,
          clientDisposed: true,
          pendingOperationRequestCount: 2,
          hasConversationSubscriber: true,
        }),
      ),
    ).toBe("shared-runtime");
  });

  it("client 已销毁或 storage 启动等待中 → starting", () => {
    expect(evaluateIdleReclaimBlocker(baseInput({ clientDisposed: true }))).toBe("starting");
    expect(evaluateIdleReclaimBlocker(baseInput({ storageStartupWaiting: true }))).toBe("starting");
  });

  it("有未完成的业务请求 → in-flight-request", () => {
    expect(evaluateIdleReclaimBlocker(baseInput({ pendingOperationRequestCount: 1 }))).toBe(
      "in-flight-request",
    );
  });

  it("清道夫尚未观察到 drain（lastOperationAt 缺失）→ recent-activity", () => {
    expect(evaluateIdleReclaimBlocker(baseInput({ lastOperationAtMs: undefined }))).toBe(
      "recent-activity",
    );
  });

  it("静默期不足 → recent-activity；恰好满 quietMs 即放行", () => {
    expect(evaluateIdleReclaimBlocker(baseInput({ nowMs: 1_000 + RECLAIM_QUIET_MS - 1 }))).toBe(
      "recent-activity",
    );
    expect(evaluateIdleReclaimBlocker(baseInput())).toBeNull();
  });

  it("workspace 冷启动进行中 → workspace-startup", () => {
    expect(evaluateIdleReclaimBlocker(baseInput({ workspaceStartupStarting: true }))).toBe(
      "workspace-startup",
    );
  });

  it("存在 conversation 订阅 → subscriber", () => {
    expect(evaluateIdleReclaimBlocker(baseInput({ hasConversationSubscriber: true }))).toBe(
      "subscriber",
    );
  });

  it("阻塞原因按规格顺序取首个命中（in-flight 先于静默期，启动先于订阅）", () => {
    expect(
      evaluateIdleReclaimBlocker(
        baseInput({
          pendingOperationRequestCount: 1,
          lastOperationAtMs: undefined,
          workspaceStartupStarting: true,
          hasConversationSubscriber: true,
        }),
      ),
    ).toBe("in-flight-request");
    expect(
      evaluateIdleReclaimBlocker(
        baseInput({ workspaceStartupStarting: true, hasConversationSubscriber: true }),
      ),
    ).toBe("workspace-startup");
  });
});
