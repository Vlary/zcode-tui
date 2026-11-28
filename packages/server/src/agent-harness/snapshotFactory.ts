/**
 * harness 会话的工厂快照（V4 必填顶层字段的初值约定）。
 *
 * 从 sessionProjection.ts 拆出：纯构造，无投影状态依赖；max-lines 门禁要求投影模块
 * 保持精简。占位约定：provider 固定 "harness"；model 初值也是 "harness"，会话创建后由
 * setModelName 换成 harness 的当前模型（configOptions 里 category=model 的当前值）。
 */
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { conversationSnapshotSchema } from "@zcode/shared/zcode-protocol-v4";

const LOG_PREFIX = "[zcode-server:agent-harness]";

const HARNESS_UNSUPPORTED_REASON = "fault.command.harnessUnsupported";

/**
 * harness 会话的可用性收紧项：本阶段不支持的命令统一禁用。工厂快照与 turn 开始用同一份——
 * 可用性不随相位变化（界面据此禁用入口，而不是点了才收到 notImplemented）。
 * setFollowupMode 是已实现的命令，保持允许。rewindFiles 缺省按允许处理，必须显式拒绝。
 */
export const HARNESS_UNSUPPORTED_AVAILABILITY = {
  fork: { allowed: false as const, reasonCode: HARNESS_UNSUPPORTED_REASON },
  compact: { allowed: false as const, reasonCode: HARNESS_UNSUPPORTED_REASON },
  switchModelConfig: { allowed: false as const, reasonCode: HARNESS_UNSUPPORTED_REASON },
  setFollowupMode: { allowed: true as const },
  queueEdit: { allowed: false as const, reasonCode: HARNESS_UNSUPPORTED_REASON },
  sendQueuedNow: { allowed: false as const, reasonCode: HARNESS_UNSUPPORTED_REASON },
  pauseGoal: { allowed: false as const, reasonCode: HARNESS_UNSUPPORTED_REASON },
  resumeGoal: { allowed: false as const, reasonCode: HARNESS_UNSUPPORTED_REASON },
  rewindFiles: { allowed: false as const, reasonCode: HARNESS_UNSUPPORTED_REASON },
} as const;

export function buildFactorySnapshot(sessionId: string, logEpoch: string): ConversationSnapshot {
  const draft: ConversationSnapshot = {
    protocolVersion: 1,
    sessionId,
    logEpoch,
    seq: 0,
    revision: 0,
    control: {
      phase: "draft",
      sessionEnded: false,
      canStop: false,
      stopState: "idle",
      // draft 还没有任何执行对象；unknown 表示「无 stop 目标」。
      stopTargetKind: "unknown",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    availability: HARNESS_UNSUPPORTED_AVAILABILITY,
    inputRouting: { mode: "startNow" },
    meta: { title: "", titleSource: "default" },
    config: {
      provider: "harness",
      model: "harness",
      thought: "",
      thoughtLevels: [],
      followupMode: "queue",
      mode: "build",
    },
    modelTransition: null,
    usage: {
      contextWindow: null,
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions: [],
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    workspaceHookAdmission: null,
    rows: { window: [], totalCount: 0, firstRowId: null },
  };
  const parsed = conversationSnapshotSchema.safeParse(draft);
  if (!parsed.success) {
    // 工厂快照是内部构造，失败说明投影代码坏了，快速失败。
    throw new Error(`${LOG_PREFIX} factory snapshot invalid: ${parsed.error.message}`);
  }
  return parsed.data;
}
