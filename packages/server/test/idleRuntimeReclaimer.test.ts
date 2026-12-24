// Web 直连独立 Server 清道夫（idleRuntimeReclaimer）单测。
// reclaimer 经 getInProcessZCodeAgentIdleRuntimeReclaimer 从 service 侧 WeakMap 取得；
// 单测不构造真实 createZCodeAgentService（现有基建无此先例），改为 mock services/node
// 模块注入受控 reclaimer，配合 fake timers 验证计时、去重与防重入。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  advanceIdleTracking,
  resolveIdleReclaimOptions,
  startIdleRuntimeReclaimer,
  ZCODE_SERVER_IDLE_RECLAIM_INTERVAL_MS_ENV,
  ZCODE_SERVER_IDLE_RECLAIM_MS_ENV,
} from "../src/idleRuntimeReclaimer.js";
import type { ZCodeAgentIdleRuntimeCandidate } from "@zcode/services/node";

const reclaimerMock = vi.hoisted(() => ({
  current: undefined as
    | {
        listCandidates: () => Array<ZCodeAgentIdleRuntimeCandidate>;
        tryReclaim: (
          candidate: ZCodeAgentIdleRuntimeCandidate,
        ) => Promise<
          | { outcome: "reclaimed"; runtimeKey: string; releasedSessions: number }
          | { outcome: "busy"; runtimeKey: string; reason: string }
          | { outcome: "unavailable"; runtimeKey: string }
        >;
      }
    | undefined,
}));

vi.mock("@zcode/services/node", () => ({
  getInProcessZCodeAgentIdleRuntimeReclaimer: () => reclaimerMock.current,
}));

function candidate(runtimeKey: string, pid = 42): ZCodeAgentIdleRuntimeCandidate {
  return {
    runtimeKey,
    pid,
    workspacePath: `/ws/${runtimeKey}`,
    runtime: { workspacePath: `/ws/${runtimeKey}` },
  };
}

describe("resolveIdleReclaimOptions", () => {
  it("未配置时使用默认值：idle 15 分钟、interval 60 秒", () => {
    expect(resolveIdleReclaimOptions({})).toEqual({ idleMs: 900_000, intervalMs: 60_000 });
  });

  it('"0" 与 "-1" 关闭（返回 null）', () => {
    expect(resolveIdleReclaimOptions({ [ZCODE_SERVER_IDLE_RECLAIM_MS_ENV]: "0" })).toBeNull();
    expect(resolveIdleReclaimOptions({ [ZCODE_SERVER_IDLE_RECLAIM_MS_ENV]: "-1" })).toBeNull();
  });

  it("非法值回退默认", () => {
    expect(resolveIdleReclaimOptions({ [ZCODE_SERVER_IDLE_RECLAIM_MS_ENV]: "abc" })).toEqual({
      idleMs: 900_000,
      intervalMs: 60_000,
    });
    expect(resolveIdleReclaimOptions({ [ZCODE_SERVER_IDLE_RECLAIM_MS_ENV]: "" })).toEqual({
      idleMs: 900_000,
      intervalMs: 60_000,
    });
  });

  it("interval 小于 10s 被夹到 10s", () => {
    expect(
      resolveIdleReclaimOptions({
        [ZCODE_SERVER_IDLE_RECLAIM_MS_ENV]: "300000",
        [ZCODE_SERVER_IDLE_RECLAIM_INTERVAL_MS_ENV]: "5000",
      }),
    ).toEqual({ idleMs: 300_000, intervalMs: 10_000 });
  });

  it("interval 大于 idleMs 被夹到 idleMs", () => {
    expect(
      resolveIdleReclaimOptions({
        [ZCODE_SERVER_IDLE_RECLAIM_MS_ENV]: "300000",
        [ZCODE_SERVER_IDLE_RECLAIM_INTERVAL_MS_ENV]: "999999",
      }),
    ).toEqual({ idleMs: 300_000, intervalMs: 300_000 });
  });
});

describe("advanceIdleTracking", () => {
  it("新键从当前 now 起计，未满阈值不返回", () => {
    const idleSince = new Map<string, number>();
    const first = advanceIdleTracking(idleSince, ["a"], 1_000, 500);
    expect(first.due).toEqual([]);
    expect(idleSince.get("a")).toBe(1_000);
    const mid = advanceIdleTracking(idleSince, ["a"], 1_499, 500);
    expect(mid.due).toEqual([]);
    const due = advanceIdleTracking(idleSince, ["a"], 1_500, 500);
    expect(due.due).toEqual(["a"]);
  });

  it("进程消失后键被清掉", () => {
    const idleSince = new Map<string, number>([
      ["gone", 0],
      ["kept", 600],
    ]);
    const result = advanceIdleTracking(idleSince, ["kept"], 1_000, 500);
    expect(idleSince.has("gone")).toBe(false);
    expect(result.due).toEqual([]);
  });

  it("多个键保持 liveKeys 的 stable 顺序", () => {
    const idleSince = new Map<string, number>();
    advanceIdleTracking(idleSince, ["x", "y"], 0, 100);
    expect(advanceIdleTracking(idleSince, ["x", "y"], 100, 100).due).toEqual(["x", "y"]);
    expect(advanceIdleTracking(idleSince, ["y", "x"], 200, 100).due).toEqual(["y", "x"]);
  });
});

describe("startIdleRuntimeReclaimer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    reclaimerMock.current = undefined;
    vi.restoreAllMocks();
  });

  function startWith(impls?: {
    listCandidates?: () => Array<ZCodeAgentIdleRuntimeCandidate>;
    tryReclaim?: (
      candidate: ZCodeAgentIdleRuntimeCandidate,
    ) => Promise<
      | { outcome: "reclaimed"; runtimeKey: string; releasedSessions: number }
      | { outcome: "busy"; runtimeKey: string; reason: string }
      | { outcome: "unavailable"; runtimeKey: string }
    >;
  }) {
    reclaimerMock.current = {
      listCandidates: impls?.listCandidates ?? vi.fn(() => [candidate("k1")]),
      tryReclaim:
        impls?.tryReclaim ??
        vi.fn(async () => ({
          outcome: "reclaimed" as const,
          runtimeKey: "k1",
          releasedSessions: 0,
        })),
    };
    const log = vi.fn();
    const handle = startIdleRuntimeReclaimer({
      agentService: {} as never,
      options: { idleMs: 1_000, intervalMs: 100 },
      log,
    });
    return { handle, log, reclaimer: reclaimerMock.current };
  }

  it("reclaimed 后该键重新计时：未再次满阈值前不会重复回收", async () => {
    const { reclaimer } = startWith({});
    await vi.advanceTimersByTimeAsync(100);
    expect(reclaimer.tryReclaim).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(1);
    // 刚回收完（键已删除、重新从 now 起计）：下一轮 tick 不应立即再次回收。
    await vi.advanceTimersByTimeAsync(100);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(1);
    // 再等满 idleMs 后才会重试。
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(2);
  });

  it("busy 的键重新计时，日志带 reason", async () => {
    const busy = vi.fn(async () => ({
      outcome: "busy" as const,
      runtimeKey: "k1",
      reason: "cli-busy",
    }));
    const { log, reclaimer } = startWith({ tryReclaim: busy });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("outcome=busy"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("reason=cli-busy"));
    await vi.advanceTimersByTimeAsync(100);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(2);
  });

  it("上一轮 tick 未完成时不重入", async () => {
    let releaseReclaim: (() => void) | undefined;
    const listCandidates = vi.fn(() => [candidate("k1")]);
    const tryReclaim = vi.fn(
      () =>
        new Promise<{ outcome: "reclaimed"; runtimeKey: string; releasedSessions: number }>(
          (resolve) => {
            releaseReclaim = () =>
              resolve({ outcome: "reclaimed", runtimeKey: "k1", releasedSessions: 1 });
          },
        ),
    );
    const { reclaimer } = startWith({ listCandidates, tryReclaim });
    // 推进到首个 due tick（t=1100：k1 在 t=100 首个 tick 登记，now-since 满 1000 才 due）：
    // tryReclaim 挂起，tick 无法完成。
    await vi.advanceTimersByTimeAsync(1_100);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(1);
    const callsAtStall = listCandidates.mock.calls.length;
    // 挂起期间跨多个 interval：后续 tick 必须直接返回，不得重入。
    await vi.advanceTimersByTimeAsync(500);
    expect(listCandidates.mock.calls.length).toBe(callsAtStall);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(1);
    releaseReclaim?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(1);
  });

  it("listCandidates 抛错：该轮 tick 兜底记日志、无 unhandledRejection、后续 tick 照常", async () => {
    let calls = 0;
    const listCandidates = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return [candidate("k1")];
    });
    const { log, reclaimer } = startWith({ listCandidates });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("tick failed"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining("message=boom"));
      expect(reclaimer.tryReclaim).not.toHaveBeenCalled();
      // 之后的 tick 仍然运行：k1 在第二次 tick 登记，空闲满 idleMs 后正常回收。
      await vi.advanceTimersByTimeAsync(1_100);
      expect(reclaimer.tryReclaim).toHaveBeenCalledTimes(1);
      // reclaimed 的日志不带 outcome= 前缀（busy/unavailable 才带）。
      expect(log).toHaveBeenCalledWith(expect.stringContaining("reclaimed runtime=k1"));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("stop() 后定时器不再触发", async () => {
    const listCandidates = vi.fn(() => [candidate("k1")]);
    const { handle } = startWith({ listCandidates });
    await vi.advanceTimersByTimeAsync(200);
    const calls = listCandidates.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    handle.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(listCandidates.mock.calls.length).toBe(calls);
  });

  it("拿不到 reclaimer 时返回 no-op 且不打扰 service", async () => {
    reclaimerMock.current = undefined;
    const log = vi.fn();
    const handle = startIdleRuntimeReclaimer({
      agentService: {} as never,
      options: { idleMs: 1_000, intervalMs: 100 },
      log,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    handle.stop();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no in-process reclaimer"));
  });
});
