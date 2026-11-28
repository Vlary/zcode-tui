/**
 * 投影共享可变状态的唯一收口（context 对象，显式传递）。
 *
 * sessionProjection 按职责拆成多个工厂模块（core / acpUpdate / interaction / replay），
 * 它们共享的运行时可变状态——快照引用、待取队列、行索引、turn/流式行指针——全部住在
 * 这里，经 createProjectionContext 一次性构造并逐模块传递；没有模块级可变全局。
 * snapshot 以可变属性持有：commit 后整体替换引用（applyConversationDelta 语义）。
 */
import type {
  ConversationDelta,
  ConversationSnapshot,
  HarnessConfigOption,
  ToolCallRow,
} from "@zcode/shared/zcode-protocol-v4";
import type { mapElicitationForm } from "./mapping.js";
import { buildFactorySnapshot } from "./snapshotFactory.js";
import type { HarnessSessionProjectionDeps } from "./sessionProjectionTypes.js";

// 日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（审查修复 S3），内层透传。
export const DEFAULT_LOG_EPOCH = "harness";

/** 当前打开的流式行（assistantText / reasoning 的 streaming 行）。 */
export interface OpenStreamRow {
  rowId: number;
  kind: "assistantText" | "reasoning";
}

/** 当前打开的 turn（turnHeader 行仍在 running）。 */
export interface OpenTurn {
  turnId: string;
  headerRowId: number;
}

export interface ProjectionContext {
  readonly sessionId: string;
  readonly logEpoch: string;
  readonly now: () => number;
  readonly log: (message: string) => void;
  readonly debugLog: (message: string) => void;
  /** 权威快照（可变引用：commit 后整体替换）。 */
  snapshot: ConversationSnapshot;
  /** 自上次 takeDeltas 以来的 delta（投影唯一出口的暂存区）。 */
  readonly pendingDeltas: ConversationDelta[];
  /** 下一行的 rowId（session 内单调、永不复用）。 */
  nextRowId: number;
  /** 当前 running 的 turn（null = 可发起新 turn）。 */
  openTurn: OpenTurn | null;
  /** 当前打开的流式行。 */
  openStream: OpenStreamRow | null;
  /** toolCallId → rowId（tool_call / tool_call_update 的行定位）。 */
  readonly toolCallRows: Map<string, number>;
  /** 权限交互打开前行 toolCall 的状态（closeInteraction 恢复终态用）。 */
  readonly permissionOriginalStatus: Map<string, ToolCallRow["status"]>;
  /** interactionId → elicitation 问题映射（折回应答用）。 */
  readonly elicitationQuestions: Map<string, ReturnType<typeof mapElicitationForm>["mapping"]>;
  /** harness 侧模型名（assistantText 行 model 字段）。 */
  modelName: string | null;
  /** 「当前模型」变化的旁路通知（callbacks.onModelNameChanged；runtime 同步 meta.model 用）。 */
  readonly onModelNameChanged: (name: string) => void;
  /** 选项目录变化的旁路通知（callbacks.onConfigOptionsChanged；runtime 同步 meta.configOptions 用）。 */
  readonly onConfigOptionsChanged: (options: HarnessConfigOption[]) => void;
  /** commit 出口（onCommit 回调；重放路径不接）。 */
  emit(deltas: readonly ConversationDelta[]): void;
}

export function createProjectionContext(deps: HarnessSessionProjectionDeps): ProjectionContext {
  const sessionId = deps.sessionId;
  const logEpoch = deps.logEpoch ?? DEFAULT_LOG_EPOCH;
  const now = deps.now ?? (() => Date.now());
  const log = (message: string): void => deps.log?.(message);
  const debugLog = (message: string): void => {
    // debug 级别：未映射 update / 可忽略路径的可观测出口，接入 runtime 的 log。
    log(`[debug] ${message}`);
  };
  const emitFn = deps.callbacks?.onCommit;
  const onModelNameChangedFn = deps.callbacks?.onModelNameChanged;
  const onConfigOptionsChangedFn = deps.callbacks?.onConfigOptionsChanged;
  return {
    sessionId,
    logEpoch,
    now,
    log,
    debugLog,
    snapshot: buildFactorySnapshot(sessionId, logEpoch),
    pendingDeltas: [],
    nextRowId: 1,
    openTurn: null,
    openStream: null,
    toolCallRows: new Map(),
    permissionOriginalStatus: new Map(),
    elicitationQuestions: new Map(),
    modelName: null,
    onModelNameChanged: (name) => onModelNameChangedFn?.(name),
    onConfigOptionsChanged: (options) => onConfigOptionsChangedFn?.(options),
    emit: (deltas) => emitFn?.(deltas),
  };
}
