// harnessIdleReclaimer 单测：计时表纯函数与回收循环的安全边界——无活动实例的连接
// 被关、有订阅 / 在途 turn / 在途命令不关、空实例满空闲后经 releaseIfEmpty 回收
// （复审 N1）、关闭前重判活动（复审 S4）、dispose 后不再扫描、env 解析。
// 纯函数与循环用 fake pool（reclaimer 只依赖 workspaceInstances + activity +
// closeAll/releaseIfEmpty）；复审 N1 的端到端用真池 + 回声 agent + pgrep 标记。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import {
  advanceHarnessIdleTracking,
  isInstanceIdle,
  resolveHarnessIdleReclaimOptions,
  startHarnessIdleReclaimer,
} from "../../src/agent-harness/harnessIdleReclaimer.js";
import type { HarnessInstanceActivity } from "../../src/agent-harness/harnessRuntimePool.js";
import {
  createHarnessRuntimePool,
  type HarnessRuntimePool,
} from "../../src/agent-harness/harnessRuntimePool.js";

vi.setConfig({ testTimeout: 60_000 });
const execFileAsync = promisify(execFile);

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

function activityOf(overrides: Partial<HarnessInstanceActivity> = {}): HarnessInstanceActivity {
  return {
    lastActivityAt: Date.now(),
    activeSessions: 1,
    activeSubscriptions: 0,
    runningTurns: 0,
    inflightCommands: 0,
    ...overrides,
  };
}

/** fake 池：workspacePath → activity 与 closeAll/releaseIfEmpty 调用记录。 */
function fakePool(entries: Array<{ key: string; activity: HarnessInstanceActivity }>) {
  const closed: string[] = [];
  const released: string[] = [];
  return {
    pool: {
      workspaceInstances: () =>
        entries.map(({ key, activity }) => ({
          workspacePath: key,
          runtime: {
            activity: () => activity,
            closeAll: async () => {
              closed.push(key);
            },
          },
        })),
      releaseIfEmpty: async (key: string) => {
        released.push(key);
        return true;
      },
    },
    closed,
    released,
  };
}

describe("advanceHarnessIdleTracking（纯函数）", () => {
  it("空闲键从首次观察起计，满 idleMs 才 due", () => {
    const idleSince = new Map<string, number>();
    const first = advanceHarnessIdleTracking(
      idleSince,
      [{ key: "ws-a", idle: true }],
      1_000,
      5_000,
    );
    expect(first.due).toEqual([]);
    const later = advanceHarnessIdleTracking(
      idleSince,
      [{ key: "ws-a", idle: true }],
      6_000,
      5_000,
    );
    expect(later.due).toEqual(["ws-a"]);
  });

  it("非空闲删除计时；忙转闲重新起算（不继承旧计时）", () => {
    const idleSince = new Map<string, number>();
    advanceHarnessIdleTracking(idleSince, [{ key: "ws-a", idle: true }], 1_000, 5_000);
    // 变忙：计时删除。
    advanceHarnessIdleTracking(idleSince, [{ key: "ws-a", idle: false }], 2_000, 5_000);
    expect(idleSince.has("ws-a")).toBe(false);
    // 忙转闲：从现在重新计，5 秒内不 due。
    advanceHarnessIdleTracking(idleSince, [{ key: "ws-a", idle: true }], 3_000, 5_000);
    expect(
      advanceHarnessIdleTracking(idleSince, [{ key: "ws-a", idle: true }], 7_000, 5_000).due,
    ).toEqual([]);
    expect(
      advanceHarnessIdleTracking(idleSince, [{ key: "ws-a", idle: true }], 8_100, 5_000).due,
    ).toEqual(["ws-a"]);
  });
});

describe("isInstanceIdle（安全边界的纯判定）", () => {
  it("有订阅 / 在途 turn / 在途命令任一命中即非空闲；空实例（无会话）也是空闲", () => {
    expect(isInstanceIdle(activityOf())).toBe(true);
    expect(isInstanceIdle(activityOf({ activeSubscriptions: 1 }))).toBe(false);
    expect(isInstanceIdle(activityOf({ runningTurns: 1 }))).toBe(false);
    expect(isInstanceIdle(activityOf({ inflightCommands: 1 }))).toBe(false);
    // 复审 N1：activeSessions === 0 不再排除出空闲判定（空实例满空闲后回收）。
    expect(isInstanceIdle(activityOf({ activeSessions: 0 }))).toBe(true);
  });
});

describe("resolveHarnessIdleReclaimOptions（env 解析）", () => {
  it("缺省 15 分钟 / 60 秒；<=0 关闭；interval 夹到 [10s, idleMs]", () => {
    expect(resolveHarnessIdleReclaimOptions({})).toEqual({
      idleMs: 900_000,
      intervalMs: 60_000,
    });
    expect(
      resolveHarnessIdleReclaimOptions({ ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS: "0" }),
    ).toBeNull();
    expect(
      resolveHarnessIdleReclaimOptions({ ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS: "-5" }),
    ).toBeNull();
    expect(
      resolveHarnessIdleReclaimOptions({
        ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS: "30000",
        ZCODE_AGENT_HARNESS_IDLE_RECLAIM_INTERVAL_MS: "5",
      }),
    ).toEqual({ idleMs: 30_000, intervalMs: 10_000 });
    expect(
      resolveHarnessIdleReclaimOptions({
        ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS: "30000",
        ZCODE_AGENT_HARNESS_IDLE_RECLAIM_INTERVAL_MS: "120000",
      }),
    ).toEqual({ idleMs: 30_000, intervalMs: 30_000 });
    // 解析失败回退默认。
    expect(
      resolveHarnessIdleReclaimOptions({ ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS: "abc" }),
    ).toEqual({ idleMs: 900_000, intervalMs: 60_000 });
  });
});

describe("startHarnessIdleReclaimer（回收循环）", () => {
  it("无活动实例满 idleMs 后连接被关；有订阅 / 在途 turn / 在途命令不关；空实例经 releaseIfEmpty 回收（复审 N1）", async () => {
    vi.useFakeTimers();
    try {
      const entries = [
        { key: "ws-idle", activity: activityOf() },
        { key: "ws-subscribed", activity: activityOf({ activeSubscriptions: 2 }) },
        { key: "ws-running", activity: activityOf({ runningTurns: 1 }) },
        { key: "ws-empty", activity: activityOf({ activeSessions: 0 }) },
        { key: "ws-command", activity: activityOf({ inflightCommands: 1 }) },
      ];
      const { pool, closed, released } = fakePool(entries);
      const logs: string[] = [];
      const handle = startHarnessIdleReclaimer({
        pool: pool as never,
        options: { idleMs: 1_000, intervalMs: 200 },
        log: (message) => logs.push(message),
      });
      // 0.8s：尚未满 idleMs，无人被关。
      await vi.advanceTimersByTimeAsync(800);
      expect(closed).toEqual([]);
      expect(released).toEqual([]);
      // 1.2s：ws-idle 满空闲期被关；ws-empty 满空闲期被 releaseIfEmpty；其余保持。
      await vi.advanceTimersByTimeAsync(400);
      expect(closed).toEqual(["ws-idle"]);
      expect(released).toEqual(["ws-empty"]);
      expect(logs.join("\n")).toContain("ws-idle");
      expect(logs.join("\n")).toContain("ws-empty");
      // 回收后计时重置：实例重新从下一轮起算，不会因表里残留旧时间戳被立即重关。
      await vi.advanceTimersByTimeAsync(1_000);
      expect(closed).toEqual(["ws-idle"]);
      expect(released).toEqual(["ws-empty"]);
      handle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("复审 S4：due 时刻重判活动——刚变忙的实例跳过本轮（不被关闭、重新计时）", async () => {
    vi.useFakeTimers();
    try {
      // activity() 第一轮读取返回空闲，due 时刻的重判读取返回忙（在途命令）。
      let reads = 0;
      const idleSnapshot = activityOf();
      const busySnapshot = activityOf({ inflightCommands: 1 });
      const closed: string[] = [];
      const pool = {
        workspaceInstances: () => [
          {
            workspacePath: "ws-flip",
            runtime: {
              activity: () => {
                reads += 1;
                return reads <= 1 ? idleSnapshot : busySnapshot;
              },
              closeAll: async () => {
                closed.push("ws-flip");
              },
            },
          },
        ],
        releaseIfEmpty: async () => false,
      };
      const logs: string[] = [];
      const handle = startHarnessIdleReclaimer({
        pool: pool as never,
        options: { idleMs: 100, intervalMs: 50 },
        log: (message) => logs.push(message),
      });
      await vi.advanceTimersByTimeAsync(600);
      // 候选读取（第 1 次）空闲 → due；重判读取（第 2 次）忙 → 跳过，连接未关。
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(closed).toEqual([]);
      handle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose 后不再扫描", async () => {
    vi.useFakeTimers();
    try {
      const { pool, closed, released } = fakePool([{ key: "ws-a", activity: activityOf() }]);
      const handle = startHarnessIdleReclaimer({
        pool: pool as never,
        options: { idleMs: 100, intervalMs: 50 },
        log: () => {},
      });
      handle.dispose();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(closed).toEqual([]);
      expect(released).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closeAll 抛错不中断扫描（记日志，实例重新计时）", async () => {
    vi.useFakeTimers();
    try {
      const activity = activityOf();
      let attempts = 0;
      const pool = {
        workspaceInstances: () => [
          {
            workspacePath: "ws-fail",
            runtime: {
              activity: () => activity,
              closeAll: async () => {
                attempts += 1;
                throw new Error("close exploded");
              },
            },
          },
        ],
        releaseIfEmpty: async () => false,
      };
      const logs: string[] = [];
      const handle = startHarnessIdleReclaimer({
        pool: pool as never,
        options: { idleMs: 100, intervalMs: 50 },
        log: (message) => logs.push(message),
      });
      await vi.advanceTimersByTimeAsync(600);
      // 至少尝试过一次且失败被记录；扫描循环还活着（attempts 继续增长）。
      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(logs.join("\n")).toContain("close exploded");
      handle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * 复审 N1 端到端（真池 + 真实例 + pgrep 标记）：创建会话但没有任何路由层订阅 →
 * 满空闲窗口后子进程退出（连接被关、实例保留）；删除会话后实例变空 → 空实例被
 * releaseIfEmpty 从池缓存移除。有路由层订阅时不回收由上面的 activeSubscriptions
 * 安全边界用例覆盖。
 */
describe("startHarnessIdleReclaimer（复审 N1 端到端：真池 + 回声 agent）", () => {
  let storeDir: string | undefined;
  let markCounter = 0;
  let mark: string | undefined;
  const openPools: HarnessRuntimePool[] = [];

  beforeEach(async () => {
    storeDir = await mkdtemp(path.join(tmpdir(), "harness-reclaim-e2e-"));
    markCounter += 1;
    // 唯一标记进子进程 argv：pgrep -f 按它精确计数（同 harnessRuntimePool.test）。
    mark = `rmark${markCounter}${Math.random().toString(36).slice(2, 8)}`;
    await mkdir(path.join(storeDir, "ws-a"), { recursive: true });
  });

  afterEach(async () => {
    for (const pool of openPools.splice(0)) await pool.closeAll();
    await rm(storeDir!, { recursive: true, force: true });
    storeDir = undefined;
    mark = undefined;
  });

  async function echoProcessCount(poolMark: string): Promise<number> {
    try {
      const { stdout } = await execFileAsync("pgrep", [
        "-f",
        `echo-agent\\.mjs --mark=${poolMark}`,
      ]);
      return stdout.split("\n").filter((line) => line.trim() !== "").length;
    } catch (error) {
      if ((error as { code?: number }).code === 1) return 0;
      throw error;
    }
  }

  let commandCounter = 0;
  function envelopeOf(args: {
    type: CommandEnvelope["type"];
    payload: unknown;
    sessionId?: string | null;
  }): CommandEnvelope {
    commandCounter += 1;
    return {
      commandId: `cmd_${commandCounter}`,
      clientId: "reclaim_e2e",
      sessionId: args.sessionId ?? null,
      type: args.type,
      payload: args.payload,
      issuedAt: Date.now(),
    };
  }

  it("创建会话但无订阅 → 满空闲后子进程退出；删除会话后空实例被回收", async () => {
    const pool = createHarnessRuntimePool({
      resolveHarness: (id) =>
        id === "echo"
          ? {
              id: "echo",
              name: "echo",
              command: process.execPath,
              args: [echoAgentPath, `--mark=${mark}`],
            }
          : undefined,
      storeDir: storeDir!,
      log: () => {},
    });
    openPools.push(pool);
    const workspace = { workspacePath: path.join(storeDir!, "ws-a") };
    const runtime = pool.forWorkspace(workspace);
    const ack = await runtime.handleCommand(
      envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws", config: { harness: { id: "echo" } } },
      }),
    );
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    // 复审 N1 的核心观测：没有任何路由层订阅 → activeSubscriptions === 0（内部
    // listener 走 subscribeInternal，不计入）。
    expect(pool.workspaceInstances()[0]!.runtime.activity().activeSubscriptions).toBe(0);
    const logs: string[] = [];
    const handle = startHarnessIdleReclaimer({
      pool,
      options: { idleMs: 300, intervalMs: 50 },
      log: (message) => logs.push(message),
    });
    try {
      // 满空闲窗口后：连接被关（echo 子进程退出），实例保留（会话表与已知集合不动）。
      // pgrep 归零早于 closeAll 完全收尾（日志在 exitWaiter 落定后才打）——日志与
      // 进程计数一起在 waitFor 里等。
      await vi.waitFor(
        async () => {
          expect(await echoProcessCount(mark!)).toBe(0);
          expect(logs.join("\n")).toContain("closed idle connections");
        },
        { timeout: 15_000 },
      );
      expect(pool.activeWorkspaceCount()).toBe(1);
      // 删除会话 → 实例变空 → 下一轮 releaseIfEmpty（closeAll 并移出缓存）。
      const delAck = await runtime.handleCommand(
        envelopeOf({ type: "deleteSession", payload: {}, sessionId }),
      );
      expect(delAck.status).toBe("accepted");
      await vi.waitFor(
        () => {
          expect(pool.activeWorkspaceCount()).toBe(0);
          expect(logs.join("\n")).toContain("released empty workspace");
        },
        { timeout: 15_000 },
      );
    } finally {
      handle.dispose();
    }
  });
});
