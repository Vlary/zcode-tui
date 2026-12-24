import { boundedText, sanitizePlanText, sanitizeWireText } from "./session-commands.js";

// ============================================================
// session.updated 信号判别与 todos → plan 同步（纯函数 + 可注入的节流控制器）
// ============================================================
// app-server 的 session-mapper 把未列举的事件类型全部落成 `session.updated`
// （bootstrap session-mapper.ts mapSessionEventType 的 default），payload 原样透传、
// **原事件名丢失**，只能按字段判别。本文件提供三组纯逻辑：
// - B 计划/待办：TodoWrite result 后拉一次权威 todos（session/read 快照的 todos[]，
//   值域与 ACP PlanEntry 相同），映射为 plan_update / plan_removed（SDK UNSTABLE，
//   客户端不认也不出错）；尾沿去抖合并，同一会话只保留一个在途读取。
// - C 子智能体 / D 上下文压缩：session.updated payload 的字段判别（match*Signal）。
//   锚点取自真实 payload：子智能体（core/subagent/runner.ts emitSubagentEvent）
//   Spawned/Stopped 恒带 { agentId, childSessionId, status, description?... }；
//   压缩（contracts/compact compactTimelinePayloadInputSchema，strict）恒带
//   { operationId, messageId, status: 六值闭集, trigger, ... }；同形反例
//   BackgroundTask（contracts/events/session.events.ts BackgroundTaskPayloadBase）
//   带 { taskId, status, childSessionId?, description?, taskKind?... } 但从不带
//   agentId / operationId。故 agentId 是子智能体唯一锚点、operationId + 六值
//   status 是压缩锚点，宁可漏报不误报。

// ===== B：触发判别与快照映射 =====

/** todos 计划在 ACP 侧的固定 planId（一个 ZCode 会话只有一份权威 todos）。 */
export const ZCODE_TODOS_PLAN_ID = "zcode-todos";

/** 尾沿去抖窗口：TodoWrite 连续触发时只保留最后一次之后的拉取。 */
export const PLAN_SYNC_DEBOUNCE_MS = 300;

/** plan 条目 content 的截断长度（净化后）。 */
const PLAN_CONTENT_MAX_CHARS = 500;

/**
 * B 触发判别（纯函数）：tool.updated 且 kind === "result" 且 toolName === "TodoWrite"。
 * 工具名按 contracts/tools/todo.ts 的字面量严格匹配（wire 上恒为 "TodoWrite"；不定
 * 大小写别名，避免把同名前缀的其它工具误判进来）。
 */
export function isTodoWriteResultEvent(event: { type?: string; payload?: unknown }): boolean {
  if (event.type !== "tool.updated") return false;
  const payload = asRecord(event.payload);
  return payload?.kind === "result" && payload.toolName === "TodoWrite";
}

const PLAN_ENTRY_STATUSES = new Set(["pending", "in_progress", "completed"]);
const PLAN_ENTRY_PRIORITIES = new Set(["high", "medium", "low"]);

// 与 session-config.ts 同形的宽松读取小工具（本地持有，不从 session-config 反向
// import：session-events → 本文件 → session-commands 的引用链不能回头成环）。

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * session/read 全量快照 → plan_update / plan_removed 的 update 体。todos 不是数组
 * （键缺失，旧 server）返回 undefined（不发）；空数组发 plan_removed；todos 非空但
 * 全部条目无效时**不发**（与消费端「全坏项不清空分组」的守卫方向一致）；content 用
 * sanitizePlanText（含 \p{Cf}，harnessPlan.ts 同口径）净化截断 500，净化后为空的
 * 条目丢弃。status/priority 越界时**丢弃条目**（ACP PlanEntry 是闭集，脏值会让用
 * 默认 zod 解析的客户端拒收整条通知）——消费端 harnessPlan.ts 对越界 status 按
 * pending 保留，这是两端的有意取舍（发送方严出、接收方宽进），不是遗漏。
 */
export function buildPlanUpdateFromSnapshot(
  snapshot: unknown,
): Record<string, unknown> | undefined {
  const todos = asRecord(snapshot)?.todos;
  if (!Array.isArray(todos)) return undefined;
  const entries: Array<Record<string, unknown>> = [];
  for (const item of todos) {
    const record = asRecord(item);
    const content = sanitizePlanText(record?.content, PLAN_CONTENT_MAX_CHARS).trim();
    const status = record?.status;
    const priority = record?.priority;
    if (!content || typeof status !== "string" || typeof priority !== "string") continue;
    if (!PLAN_ENTRY_STATUSES.has(status) || !PLAN_ENTRY_PRIORITIES.has(priority)) continue;
    entries.push({ content, priority, status });
  }
  if (entries.length === 0) {
    // todos 为空数组 = 用户真的清空了计划 → plan_removed；非空但无有效条目 → 不发。
    return todos.length === 0
      ? { sessionUpdate: "plan_removed", planId: ZCODE_TODOS_PLAN_ID }
      : undefined;
  }
  return {
    sessionUpdate: "plan_update",
    plan: { type: "items", planId: ZCODE_TODOS_PLAN_ID, entries },
  };
}

// ===== B：去抖节流控制器（readSnapshot / sendUpdate 由 index.ts 注入） =====

export interface PlanSyncControllerOptions {
  /** 拉取权威 todos（session/read 全量快照）。reject 只记日志，不影响回合。 */
  readSnapshot(sessionId: string): Promise<unknown>;
  /** 发送 plan_update / plan_removed（调用方自行校验会话/连接仍在）。 */
  sendUpdate(sessionId: string, update: Record<string, unknown>): void;
  /** 诊断日志。 */
  log(message: string): void;
  /** 尾沿去抖窗口毫秒数；缺省 PLAN_SYNC_DEBOUNCE_MS（测试可调小）。 */
  debounceMs?: number;
}

export interface PlanSyncController {
  /** TodoWrite result 到达：安排（或合并）一次 todos 拉取。 */
  schedule(sessionId: string): void;
  /**
   * turn 终态前调用：立即执行挂起的拉取并等待在途读取完成，保证 plan 通知不晚于
   * prompt 的 stopReason 结算（客户端在终态后通常停止消费当轮 update）。调用方
   * 另用超时上限兜住无界挂起的读取（index.ts PLAN_SYNC_FLUSH_TIMEOUT_MS）。
   */
  flush(sessionId: string): Promise<void>;
  /** 是否还有挂起 timer / 在途读取（决定 turn 终态是否需要等待 flush）。 */
  hasPendingWork(sessionId: string): boolean;
  /** 会话关闭时丢弃状态（在途读取仍会完成，但 sendUpdate 侧不再发送）。 */
  forget(sessionId: string): void;
  /** 连接销毁 / app-server 退出时清空全部状态。 */
  forgetAll(): void;
}

interface PlanSyncEntry {
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
  /** 在途读取期间又收到触发：读取完成后按去抖窗口续期一次。 */
  requeued: boolean;
}

export function createPlanSyncController(options: PlanSyncControllerOptions): PlanSyncController {
  const debounceMs = options.debounceMs ?? PLAN_SYNC_DEBOUNCE_MS;
  const entries = new Map<string, PlanSyncEntry>();

  const entryFor = (sessionId: string): PlanSyncEntry => {
    let entry = entries.get(sessionId);
    if (!entry) {
      entry = { requeued: false };
      entries.set(sessionId, entry);
    }
    return entry;
  };

  /** 发起一次读取；读取内部吞错（只记日志），promise 恒 fulfill。 */
  const runRead = (sessionId: string): void => {
    const entry = entryFor(sessionId);
    const read = (async () => {
      try {
        const update = buildPlanUpdateFromSnapshot(await options.readSnapshot(sessionId));
        if (update) options.sendUpdate(sessionId, update);
      } catch (error) {
        options.log(
          `zcode acp: plan sync read failed (ignored): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })();
    entry.inFlight = read;
    void read.then(() => {
      const current = entries.get(sessionId);
      if (current !== entry) return; // forget/forgetAll 已清理：不续期、不重建条目
      entry.inFlight = undefined;
      if (entry.requeued) {
        entry.requeued = false;
        arm(sessionId);
      }
    });
  };

  const arm = (sessionId: string): void => {
    const entry = entryFor(sessionId);
    // 在途读取期间的触发不并发拉取（session/read 是全量快照，开销大），标记续期。
    if (entry.inFlight) {
      entry.requeued = true;
      return;
    }
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      runRead(sessionId);
    }, debounceMs);
  };

  const schedule = (sessionId: string): void => {
    arm(sessionId);
  };

  const flush = async (sessionId: string): Promise<void> => {
    const entry = entries.get(sessionId);
    if (!entry) return;
    if (entry.timer) {
      // 尾沿提前到「终态等待」：取消 timer 立即拉取，runRead 同步段先落 inFlight。
      clearTimeout(entry.timer);
      entry.timer = undefined;
      runRead(sessionId);
    }
    if (entry.inFlight) await entry.inFlight;
  };

  const hasPendingWork = (sessionId: string): boolean => {
    const entry = entries.get(sessionId);
    return entry !== undefined && (entry.timer !== undefined || entry.inFlight !== undefined);
  };

  const forget = (sessionId: string): void => {
    const entry = entries.get(sessionId);
    if (entry?.timer) clearTimeout(entry.timer);
    entries.delete(sessionId);
  };

  const forgetAll = (): void => {
    for (const entry of entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    entries.clear();
  };

  return { schedule, flush, hasPendingWork, forget, forgetAll };
}

// ===== C：子智能体判别 =====

/** 子智能体展示字段的截断长度（title 与 description 同源不同限）。 */
const SUBAGENT_TITLE_MAX_CHARS = 128;
const SUBAGENT_DESCRIPTION_MAX_CHARS = 512;
/** failed 终态 error 文本的截断长度。 */
const SUBAGENT_ERROR_MAX_CHARS = 512;

export interface SubagentSignal {
  /** childSessionId：ACP 侧子会话标识（subagent_update.sessionId）。 */
  sessionId: string;
  title?: string;
  description?: string;
  /**
   * ACP StateUpdate 快照（subagent_update.state）：Spawned → running，Stopped 按
   * status 投影 idle。SDK 语义「省略=不变」，Stopped 缺 state 字段时客户端保留
   * Spawned 的快照。
   */
  state?: Record<string, unknown>;
}

/**
 * SubagentStopped.status → ACP StateUpdate（SDK types.gen.d.ts 3578-3722）：
 * running（Spawned）→ `{ state: "running" }`；completed → `{ state: "idle",
 * stopReason: "end_turn" }`；failed → idle + stopReason "error"，error.code 用
 * JSON-RPC 服务器错误段 -32000（SDK 的 Error.code 是 number 闭集 | number，字符串
 * status 会破坏客户端 zod 解析），原始 status 放 data；其它（防御分支）→ idle +
 * stopReason "cancelled"。
 */
function buildSubagentState(status: string, error: unknown): Record<string, unknown> {
  if (status === "running") return { state: "running" };
  if (status === "completed") return { state: "idle", stopReason: "end_turn" };
  if (status === "failed") {
    const message =
      sanitizeWireText(
        typeof error === "string" ? error : asRecord(error)?.message,
        SUBAGENT_ERROR_MAX_CHARS,
      ).trim() || "subagent failed";
    return {
      state: "idle",
      stopReason: "error",
      error: { code: -32000, message, data: { status } },
    };
  }
  return { state: "idle", stopReason: "cancelled" };
}

/**
 * session.updated payload → 子智能体信号。agentId / childSessionId / status 三者
 * 同时为非空字符串才判为子智能体：agentId 只有 subagent 生命周期事件携带
 * （BackgroundTask 用 taskId、压缩用 operationId，均无 agentId），是唯一可靠锚点；
 * childSessionId 排除掉同带 agentId 的非会话形态，status 排除纯消息类透传。
 * title/description 取自模型生成的 description 文本，净化截断（128 / 512）。
 */
export function matchSubagentSignal(payload: Record<string, unknown>): SubagentSignal | undefined {
  const agentId = optionalString(payload.agentId);
  const childSessionId = optionalString(payload.childSessionId);
  const status = optionalString(payload.status);
  if (!agentId || !childSessionId || !status) return undefined;
  const description = sanitizeWireText(payload.description, SUBAGENT_DESCRIPTION_MAX_CHARS).trim();
  const title = boundedText(description, SUBAGENT_TITLE_MAX_CHARS).trim();
  return {
    sessionId: childSessionId,
    state: buildSubagentState(status, payload.error),
    ...(title ? { title, description } : {}),
  };
}

// ===== D：上下文压缩判别 =====

/** contracts/compact CompactTimelineStatus 的六值闭集。 */
const COMPACT_TIMELINE_STATUSES = new Set([
  "started",
  "retrying",
  "skipped",
  "completed",
  "failed",
  "interrupted",
]);

/**
 * CompactTimelineStatus → ACP CompactionStatus（SDK types.gen.d.ts 3457：
 * "in_progress" | "completed" | "failed" | "cancelled" | string，文档值只有四个）。
 * skipped（上下文健康无需压缩，无压缩发生）与 interrupted（被中止，无结果）都映射
 * cancelled——语义是「该 compaction 没有产出」；retrying 是仍在进行的重试。
 */
const COMPACT_STATUS_TO_ACP: Record<string, string> = {
  started: "in_progress",
  retrying: "in_progress",
  skipped: "cancelled",
  completed: "completed",
  failed: "failed",
  interrupted: "cancelled",
};

export interface CompactionSignal {
  compactionId: string;
  status: string;
}

/**
 * session.updated payload → 压缩信号：operationId（非空字符串）+ 六值 status，且
 * 不满足 C（两者按真实形状无交集，这里显式排除保证 C 优先）。compaction_update 是
 * SDK 能力门禁更新（客户端须声明 ClientSessionCapabilities::compaction），门禁在
 * index.ts 转发循环处理，这里只产纯数据。
 */
export function matchCompactionSignal(
  payload: Record<string, unknown>,
): CompactionSignal | undefined {
  if (matchSubagentSignal(payload) !== undefined) return undefined;
  const operationId = optionalString(payload.operationId);
  const status = payload.status;
  if (!operationId || typeof status !== "string" || !COMPACT_TIMELINE_STATUSES.has(status)) {
    return undefined;
  }
  const acpStatus = COMPACT_STATUS_TO_ACP[status];
  if (!acpStatus) return undefined; // 防御：六值全可表达，新状态未映射前不上报
  return { compactionId: operationId, status: acpStatus };
}
