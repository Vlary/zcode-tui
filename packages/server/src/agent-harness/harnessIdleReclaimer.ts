/**
 * Agent Harness 工作区实例的空闲连接回收（阶段 2b-3）。
 *
 * 背景：每个工作区实例各持有一个 harness 子进程组（spawn 的外部 agent 进程，如
 * Claude Code / Gemini CLI 适配器），会话与持久化保留时进程壳会一直留着。这里定期
 * 把「确定没人在用」的实例的连接关掉（runtime.closeAll：只关 harness 子进程连接，
 * 会话表与已知集合保留——下次命令经 session/load 按需重连，回看不受影响）。
 *
 * 与 idleRuntimeReclaimer.ts（ZCode agent 进程清道夫）的关系：同名不同物——那边
 * 回收的是 base 侧的 CLI agent 进程树，本模块只管 harness 实例的 ACP 子进程连接；
 * 两者互不感知，可并存（entry-http 分别接线）。
 *
 * 安全边界（回收前逐项复核，任一命中即跳过并重置计时）：
 * - activeSubscriptions > 0：有下行订阅（有人正在看会话；复审 N1：任务索引同步器
 *   等内部 listener 经池的 subscribeInternal 挂载，不计入该计数）；
 * - runningTurns > 0：有在途 turn（phase running/prewarming）；
 * - inflightCommands > 0：有在途命令（覆盖 spawn 初始化与 session/load 恢复窗口
 *   ——连接生命周期操作都发生在命令处理链内）。
 *
 * 回收动作按实例是否还有会话分派（复审 N1）：有会话的实例只关连接
 * （runtime.closeAll，会话表与已知集合保留——下次命令按需重连）；无任何会话的
 * 空实例走池的 releaseIfEmpty（closeAll 并从缓存移除，S1 同款路径）。S4：关闭前
 * 对每个实例**重新读取**一次活动状态——计时窗口内刚变忙的实例跳过本轮。
 *
 * env（entry-http 读取）：ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS 缺省 15 分钟、<=0
 * 关闭；ZCODE_AGENT_HARNESS_IDLE_RECLAIM_INTERVAL_MS 缺省 60 秒、夹 [10s, idleMs]。
 */
import path from "node:path";
import type { HarnessInstanceActivity, HarnessRuntimePool } from "./harnessRuntimePool.js";

/** 空闲回收总开关 env：<=0 或解析为 0 关闭；解析失败回退默认。 */
export const ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS_ENV = "ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS";
/** 扫描间隔 env：夹到 [10s, idleMs]，默认 60s。 */
export const ZCODE_AGENT_HARNESS_IDLE_RECLAIM_INTERVAL_MS_ENV =
  "ZCODE_AGENT_HARNESS_IDLE_RECLAIM_INTERVAL_MS";

const DEFAULT_IDLE_MS = 900_000;
const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 10_000;

export interface HarnessIdleReclaimOptions {
  /** 实例连续空闲多久后关闭其连接。 */
  idleMs: number;
  /** 扫描间隔。 */
  intervalMs: number;
}

function parseIntegerMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** env → options；关闭（<=0）时 null。缺省 15 分钟 / 60 秒，节奏对齐 idleRuntimeReclaimer。 */
export function resolveHarnessIdleReclaimOptions(
  env: NodeJS.ProcessEnv,
): HarnessIdleReclaimOptions | null {
  const idleMs = parseIntegerMs(env[ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS_ENV]) ?? DEFAULT_IDLE_MS;
  if (idleMs <= 0) return null;
  const rawIntervalMs =
    parseIntegerMs(env[ZCODE_AGENT_HARNESS_IDLE_RECLAIM_INTERVAL_MS_ENV]) ?? DEFAULT_INTERVAL_MS;
  const intervalMs = Math.min(Math.max(rawIntervalMs, MIN_INTERVAL_MS), idleMs);
  return { idleMs, intervalMs };
}

/** 实例在本轮是否空闲（无下行订阅、无在途 turn、无在途命令；空实例也为真——由调用方分派回收动作）。 */
export function isInstanceIdle(activity: HarnessInstanceActivity): boolean {
  return (
    activity.activeSubscriptions === 0 &&
    activity.runningTurns === 0 &&
    activity.inflightCommands === 0
  );
}

/**
 * 纯函数维护空闲计时表（idleRuntimeReclaimer.advanceIdleTracking 的 harness 版）：
 * 非空闲（或空实例）的键删计时；空闲键首次出现从 now 起计；返回已连续空闲满
 * idleMs 的键。回收结果不影响计时表语义：due 键回收后由调用方删除计时（回收失败
 * 同样删——下一轮重新计时再试，不会把失败实例钉在表里）。
 */
export function advanceHarnessIdleTracking(
  idleSince: Map<string, number>,
  candidates: Array<{ key: string; idle: boolean }>,
  now: number,
  idleMs: number,
): { due: string[] } {
  for (const candidate of candidates) {
    if (!candidate.idle) idleSince.delete(candidate.key);
  }
  // 同一轮里先删后计：刚从忙转闲的实例从本轮起算，不继承旧计时。
  for (const candidate of candidates) {
    if (candidate.idle && !idleSince.has(candidate.key)) idleSince.set(candidate.key, now);
  }
  const due = candidates
    .filter((candidate) => candidate.idle)
    .map((candidate) => candidate.key)
    .filter((key) => {
      const since = idleSince.get(key);
      return since !== undefined && now - since >= idleMs;
    });
  return { due };
}

export interface HarnessIdleReclaimerHandle {
  /** 停止扫描并清定时器（幂等；停机路径在 assembly.dispose 之前调用）。 */
  dispose(): void;
}

const LOG_PREFIX = "[agent-harness:idle-reclaim]";

export function startHarnessIdleReclaimer(deps: {
  pool: HarnessRuntimePool;
  options: HarnessIdleReclaimOptions;
  log: (message: string) => void;
}): HarnessIdleReclaimerHandle {
  const idleSince = new Map<string, number>();
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const instances = deps.pool.workspaceInstances();
      const candidates = instances.map(({ workspacePath, runtime }) => {
        const activity = runtime.activity();
        return {
          // 复审 N1：空实例（activeSessions === 0）也是空闲候选——满空闲窗口后经
          // releaseIfEmpty 从缓存移除，不再无限滞留。
          idle: isInstanceIdle(activity),
          key: workspacePath,
        };
      });
      const { due } = advanceHarnessIdleTracking(
        idleSince,
        candidates,
        Date.now(),
        deps.options.idleMs,
      );
      const dueKeys = new Set(due);
      for (const { workspacePath: key, runtime } of instances) {
        if (!dueKeys.has(key)) continue;
        idleSince.delete(key);
        // 复审 S4：关闭前对每个实例重新读取一次活动状态——计时窗口内刚变忙的
        // （新订阅/在途 turn/在途命令）跳过本轮，下一轮重新计时。
        const current = runtime.activity();
        if (!isInstanceIdle(current)) continue;
        try {
          if (current.activeSessions === 0) {
            // 空实例：closeAll 并从池缓存移除（S1 同款路径；幂等）。
            const released = await deps.pool.releaseIfEmpty(key);
            if (released) {
              deps.log(
                `${LOG_PREFIX} released empty workspace ${path.basename(key)} (idle beyond threshold)`,
              );
            }
            continue;
          }
          // closeAll 只关 harness 子进程连接（会话表/已知集合/订阅保留）；连接上的
          // 在途 turn 已由安全边界排除（runningTurns === 0），关闭触发的 exit 只会把
          // connectionGone 置位，下次命令按需 session/load 重连。
          await runtime.closeAll();
          // 复审 S7：日志只带工作区目录短标识，不回显完整路径。
          deps.log(`${LOG_PREFIX} closed idle connections of workspace ${path.basename(key)}`);
        } catch (error) {
          deps.log(
            `${LOG_PREFIX} close failed for workspace ${path.basename(key)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    // tick 内部已逐项兜底，但 workspaceInstances/activity 自身抛错时整轮失败会变成
    // unhandledRejection——兜底记日志，running 标记在 finally 复位，后续照常扫描。
    void tick().catch((error) => {
      deps.log(
        `${LOG_PREFIX} tick failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }, deps.options.intervalMs);
  timer.unref?.();
  return {
    dispose: () => {
      clearInterval(timer);
    },
  };
}
