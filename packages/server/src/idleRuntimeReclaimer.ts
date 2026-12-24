/**
 * Web 直连独立 Server 的空闲 agent 进程回收（清道夫）。
 *
 * 背景：每个带身份的 workspace 独占一个 agent 进程树（zcode-cli + MCP 子进程，约
 * 1.2 GiB/个），进入草稿页即预热、离开后进程壳保留，任务多了内存线性增长。这里定期
 * 把「确定没人在用」的 agent 进程树经 service 侧 reclaimer 回收掉；下次访问走既有
 * getClient 自动重新拉起。进程管理器与 CLI 零改动；桌面 / TUI / 上游 standalone 不接
 * 本模块即不受影响；ZCODE_SERVER_IDLE_RECLAIM_MS<=0 一键关闭。
 *
 * 判定与回收的安全边界在 service 侧（getInProcessZCodeAgentIdleRuntimeReclaimer）：
 * 共享 runtime / 启动中 / 在飞请求 / 静默期不足 / workspace 启动中 / 有 conversation
 * 订阅任一命中即跳过；release 探测确认 CLI 侧无忙会话后同步复查再 dispose。
 */
import type { IZCodeAgentService } from "@zcode/services";
import { getInProcessZCodeAgentIdleRuntimeReclaimer } from "@zcode/services/node";

/** 空闲回收总开关与节奏 env：<=0 或解析为 0 关闭；解析失败回退默认。 */
export const ZCODE_SERVER_IDLE_RECLAIM_MS_ENV = "ZCODE_SERVER_IDLE_RECLAIM_MS";
/** 扫描间隔 env：夹到 [10s, idleMs]，默认 60s。 */
export const ZCODE_SERVER_IDLE_RECLAIM_INTERVAL_MS_ENV = "ZCODE_SERVER_IDLE_RECLAIM_INTERVAL_MS";

const DEFAULT_IDLE_MS = 900_000;
const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 10_000;

export interface IdleReclaimOptions {
  /** runtime 连续空闲多久后可回收。 */
  idleMs: number;
  /** 清道夫扫描间隔。 */
  intervalMs: number;
}

function parseIntegerMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function resolveIdleReclaimOptions(env: NodeJS.ProcessEnv): IdleReclaimOptions | null {
  const idleMs = parseIntegerMs(env[ZCODE_SERVER_IDLE_RECLAIM_MS_ENV]) ?? DEFAULT_IDLE_MS;
  if (idleMs <= 0) return null;
  const rawIntervalMs =
    parseIntegerMs(env[ZCODE_SERVER_IDLE_RECLAIM_INTERVAL_MS_ENV]) ?? DEFAULT_INTERVAL_MS;
  const intervalMs = Math.min(Math.max(rawIntervalMs, MIN_INTERVAL_MS), idleMs);
  return { idleMs, intervalMs };
}

/**
 * 纯函数维护空闲计时表：先删掉已不在 liveKeys 里的键（进程被其它路径回收/换代），
 * 再给新出现的键从 now 起计，返回已连续空闲满 idleMs 的键（保持 liveKeys 的顺序）。
 */
export function advanceIdleTracking(
  idleSince: Map<string, number>,
  liveKeys: readonly string[],
  now: number,
  idleMs: number,
): { due: string[] } {
  const live = new Set(liveKeys);
  // Map 迭代中删除条目是规范允许的（已删除条目不会再被迭代到）。
  for (const key of idleSince.keys()) {
    if (!live.has(key)) idleSince.delete(key);
  }
  for (const key of liveKeys) {
    if (!idleSince.has(key)) idleSince.set(key, now);
  }
  const due = liveKeys.filter((key) => {
    const since = idleSince.get(key);
    return since !== undefined && now - since >= idleMs;
  });
  return { due };
}

export interface IdleRuntimeReclaimerHandle {
  stop(): void;
}

const LOG_PREFIX = "[zcode-server:idle-reclaim]";

export function startIdleRuntimeReclaimer(deps: {
  agentService: IZCodeAgentService;
  options: IdleReclaimOptions;
  log: (message: string) => void;
}): IdleRuntimeReclaimerHandle {
  const reclaimer = getInProcessZCodeAgentIdleRuntimeReclaimer(deps.agentService);
  if (!reclaimer) {
    deps.log(`${LOG_PREFIX} no in-process reclaimer; idle reclaim not started`);
    return { stop: () => undefined };
  }
  const idleSince = new Map<string, number>();
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const candidates = reclaimer.listCandidates();
      const { due } = advanceIdleTracking(
        idleSince,
        candidates.map((candidate) => candidate.runtimeKey),
        Date.now(),
        deps.options.idleMs,
      );
      const dueKeys = new Set(due);
      for (const candidate of candidates) {
        if (!dueKeys.has(candidate.runtimeKey)) continue;
        try {
          const result = await reclaimer.tryReclaim(candidate);
          // 任何结果都不保留计时：reclaimed 是进程已消失；busy/unavailable 让它重新
          // 计时，下一轮满足 idleMs 才会再试。
          idleSince.delete(candidate.runtimeKey);
          if (result.outcome === "reclaimed") {
            deps.log(
              `${LOG_PREFIX} reclaimed runtime=${result.runtimeKey} pid=${candidate.pid} releasedSessions=${result.releasedSessions}`,
            );
          } else if (result.outcome === "busy") {
            deps.log(
              `${LOG_PREFIX} runtime=${result.runtimeKey} pid=${candidate.pid} outcome=busy reason=${result.reason}`,
            );
          } else {
            deps.log(
              `${LOG_PREFIX} runtime=${result.runtimeKey} pid=${candidate.pid} outcome=unavailable`,
            );
          }
        } catch (error) {
          idleSince.delete(candidate.runtimeKey);
          deps.log(
            `${LOG_PREFIX} runtime=${candidate.runtimeKey} pid=${candidate.pid} outcome=error message=${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    // tick 内部已 tryReclaim 逐项兜底，但 listCandidates/advanceIdleTracking 等自身抛错
    // 时仍会整轮失败；interval 回调吞掉 rejection 会变成 unhandledRejection，这里兜底记日志，
    // running 标记在 finally 里复位，后续 tick 照常运行。
    void tick().catch((error) => {
      deps.log(
        `${LOG_PREFIX} tick failed message=${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }, deps.options.intervalMs);
  timer.unref?.();
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
