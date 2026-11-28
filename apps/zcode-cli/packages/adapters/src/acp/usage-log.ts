import { closeSync, constants as fsConstants, fstatSync, openSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";

// ============================================================
// 逐 turn 用量旁路（ZCODE_ACP_USAGE_LOG）
// ============================================================
// 评测框架（ClawBench）需要逐 turn 的 token 消耗，而 ACP 的 usage_update 只有
// 上下文占用（used/size）。turn.completed 的 wire payload.usage 是
// ModelUsageSummary（packages/contracts model/index.ts：inputTokens / outputTokens /
// totalTokens / cacheReadTokens / cacheWriteTokens / reasoningTokens，turn 内累计，
// 可为 undefined），本模块把它展开成 snake_case 的 NDJSON 行追加到环境变量指定
// 的文件。ZCodeUsage（packages/shared zcode-task-types-core.ts，TUI/telemetry 层）
// 用 cachedInputTokens / cachedWriteInputTokens 命名，作为兜底别名读取。
//
// 纪律：旁路是纯观测——任何失败（路径非法、非普通文件、磁盘满、权限）只告警一次
// 并禁用，绝不让 session/prompt 失败；未启用时 recordTurn 直接返回（不构造行、
// 不开文件）。

/** 启用旁路的环境变量：绝对路径。未设 / 空 → 禁用；相对路径 → 忽略并告警一次。 */
export const ACP_USAGE_LOG_ENV = "ZCODE_ACP_USAGE_LOG";

/** 一个 turn 的完整用量（全部字段恒为数字，缺省补 0）。 */
export interface TurnUsageDetail {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

/** 全零用量：wire 上 usage 缺失时的安全缺省。 */
export const EMPTY_TURN_USAGE_DETAIL: TurnUsageDetail = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 宽松取数：非数字 / 缺失 / NaN 一律按 0（wire 字段全部 optional）。 */
function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 主名优先、别名兜底（别名是不同 wire 版本/宿主对同一计数的叫法）。 */
function pickNumber(record: Record<string, unknown>, primary: string, alias?: string): number {
  if (typeof record[primary] === "number") return numberOrZero(record[primary]);
  if (alias !== undefined && typeof record[alias] === "number") return numberOrZero(record[alias]);
  return 0;
}

/**
 * 从 turn.completed 的 payload.usage 提取完整用量。真实 wire 是
 * ModelUsageSummary（cacheReadTokens / cacheWriteTokens）——按主名读取；
 * ZCodeUsage 的 cachedInputTokens / cachedWriteInputTokens 只在主名缺失时兜底。
 */
export function extractTurnUsageDetail(raw: unknown): TurnUsageDetail {
  const record = asRecord(raw);
  if (!record) return { ...EMPTY_TURN_USAGE_DETAIL };
  return {
    inputTokens: pickNumber(record, "inputTokens"),
    outputTokens: pickNumber(record, "outputTokens"),
    cacheReadTokens: pickNumber(record, "cacheReadTokens", "cachedInputTokens"),
    cacheWriteTokens: pickNumber(record, "cacheWriteTokens", "cachedWriteInputTokens"),
    reasoningTokens: pickNumber(record, "reasoningTokens"),
    totalTokens: pickNumber(record, "totalTokens"),
  };
}

/** 环境变量解析结果：enabled 时 path 必有值。 */
export type UsageLogTarget =
  | { enabled: true; path: string }
  | { enabled: false; reason: "unset" | "relative"; raw?: string };

/**
 * 解析 ZCODE_ACP_USAGE_LOG：未设/空 → 禁用（reason=unset）；相对路径 → 禁用
 * （reason=relative，调用方负责告警一次）——相对路径会随进程 cwd 漂移，评测框架
 * 读不到，静默写到别处比不写更糟。
 */
export function resolveUsageLogTarget(raw: string | undefined): UsageLogTarget {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return { enabled: false, reason: "unset" };
  if (!isAbsolute(trimmed)) return { enabled: false, reason: "relative", raw: trimmed };
  return { enabled: true, path: trimmed };
}

/** 追加一行的打开标志：O_APPEND 保序、O_CREAT 首次创建、O_NONBLOCK 让坏 FIFO 立即失败。 */
const APPEND_OPEN_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NONBLOCK;
/** 新建文件的权限（仅 O_CREAT 时生效；已有文件不受影响）。 */
const APPEND_OPEN_MODE = 0o600;

/**
 * 打开 → 校验普通文件 → 写完整行 → 关闭。每次都重新打开：文件可能被轮转/删除，
 * 缓存 fd 会写到已被 unlink 的 inode（行静默丢失）。
 *
 * O_NONBLOCK 是必须的：无读端的 FIFO 上同步 open(O_WRONLY) 会**永久阻塞**，
 * try/catch 接不住（进程冻结在该系统调用里），整个桥的所有会话一起卡死。带
 * O_NONBLOCK 时打开立即 ENXIO。fstat 再拦一道：/dev/stdout、socket、设备等非
 * 普通文件即便能打开也不写——用量行混进 ACP 的 NDJSON 协议通道会打崩客户端。
 * fstat 跟随符号链接，指向普通文件的链接照常可用。
 *
 * writeSync 处理短写（循环写剩余部分）；closeSync 的错误不能覆盖已成功的写入
 * （行已经落盘，关 fd 失败只影响资源回收）。
 */
function appendLine(logPath: string, line: string): void {
  const fd = openSync(logPath, APPEND_OPEN_FLAGS, APPEND_OPEN_MODE);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("target is not a regular file");
    }
    const buffer = Buffer.from(line, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // 行已写出：关 fd 失败（EINTR 等）不改变写入结果，也不得覆盖上面的错误/成功。
    }
  }
}

/** 旁路句柄：recordTurn 永不抛错（内部吞掉并禁用）。 */
export interface UsageLogSidecar {
  recordTurn(sessionId: string, stopReason: string, detail: TurnUsageDetail): void;
}

export interface UsageLogSidecarOptions {
  /** 诊断写入通道（stdio 宿主传 process.stderr；server 端点为该进程的 stderr）。 */
  warn(message: string): void;
  /** 时钟注入（测试断言 timestamp 形状用）。 */
  now?: () => Date;
  /** 环境变量读取注入（缺省 process.env）。 */
  rawEnvValue?: string;
}

/**
 * 创建旁路句柄。逐行 open/write/close（不做异步串行队列：进程被 kill 时会丢行，
 * 评测统计不能丢；也不缓存 fd，文件可能被轮转/删除）。单行写入失败即告警一次并
 * 永久禁用，不让同一个坏路径每回合刷屏。
 */
export function createUsageLogSidecar(options: UsageLogSidecarOptions): UsageLogSidecar {
  const target = resolveUsageLogTarget(options.rawEnvValue ?? process.env[ACP_USAGE_LOG_ENV]);
  // 每个 sessionId 独立的行序号（1 起）：id/call_id = `<sessionId>#<n>` 保证唯一。
  const sequenceBySession = new Map<string, number>();
  const logPath = target.enabled ? target.path : undefined;
  let disabled = logPath === undefined;
  let warned = false;

  const warnOnce = (message: string): void => {
    if (warned) return;
    warned = true;
    try {
      options.warn(message);
    } catch {
      // 诊断通道自己抛错（ws 宿主的 log 实现、已销毁的 stream 等）不得打断
      // recordTurn：它跑在 finalizeTurn 里，抛出去会让 settleTurn 不执行、
      // 客户端的 session/prompt 永不结算——旁路故障不能升级成协议故障。
    }
  };

  if (target.enabled === false && target.reason === "relative") {
    warnOnce(
      `zcode acp: ignoring ${ACP_USAGE_LOG_ENV}="${target.raw}" (expected an absolute path); ` +
        `usage log disabled`,
    );
  }

  return {
    recordTurn(sessionId, stopReason, detail) {
      if (disabled || logPath === undefined) return;
      const sequence = (sequenceBySession.get(sessionId) ?? 0) + 1;
      sequenceBySession.set(sessionId, sequence);
      const callId = `${sessionId}#${sequence}`;
      const timestamp = (options.now ?? (() => new Date()))().toISOString();
      const line = JSON.stringify({
        type: "usage",
        // id 与 call_id 同值：兼容两种去重键读取方式。
        id: callId,
        call_id: callId,
        timestamp,
        session_id: sessionId,
        stop_reason: stopReason,
        usage: {
          input_tokens: detail.inputTokens,
          output_tokens: detail.outputTokens,
          cache_read_tokens: detail.cacheReadTokens,
          cache_write_tokens: detail.cacheWriteTokens,
          reasoning_tokens: detail.reasoningTokens,
          total_tokens: detail.totalTokens,
        },
      });
      try {
        appendLine(logPath, `${line}\n`);
      } catch (error) {
        disabled = true;
        warnOnce(
          `zcode acp: ${ACP_USAGE_LOG_ENV} write failed (${
            error instanceof Error ? error.message : String(error)
          }); usage log disabled`,
        );
      }
    },
  };
}
