/**
 * 任务行的投影辅助（自 harnessTaskIndex 拆出，审查修复中为控制文件行数）。
 *
 * 纯函数集：phase → 行状态/lastOutcome/未读信号的映射、终态判定、行摘要基线与其
 * 广播签名。harnessTaskIndex 的 diff/落库/广播裁决与 ensureRegistered 的行收敛
 * （S5）共用这里的一份形状，避免两处口径漂移。
 */
import type {
  ConversationSnapshot,
  SessionsIndexReconcileResult,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeTaskMeta, ZCodeWorkspaceTaskListChanged } from "@zcode/shared";

export type HarnessPhase = ConversationSnapshot["control"]["phase"];
type TaskListReason = ZCodeWorkspaceTaskListChanged["reason"];
type UnreadSignal = ZCodeWorkspaceTaskListChanged["unreadSignal"];

/** phase → 任务行持久化状态（与上游 sessions-index 的侧栏语义一致）。 */
export function statusOfPhase(phase: HarnessPhase): ZCodeTaskMeta["status"] {
  switch (phase) {
    case "running":
    case "prewarming":
      return "running";
    case "completedSuccess":
    case "completedInterrupted":
      return "completed";
    case "error":
      return "error";
    default:
      return undefined; // draft：无结果状态
  }
}

/** phase → applyCliFacts 的 lastOutcome（completedInterrupted 是被打断的完成）。 */
export function outcomeOfPhase(
  phase: HarnessPhase,
): "completed" | "interrupted" | "error" | undefined {
  switch (phase) {
    case "completedSuccess":
      return "completed";
    case "completedInterrupted":
      return "interrupted";
    case "error":
      return "error";
    default:
      return undefined;
  }
}

export function isTerminalPhase(phase: HarnessPhase): boolean {
  return phase === "completedSuccess" || phase === "completedInterrupted" || phase === "error";
}

/** 终态未读裁决（对齐上游 resolveTerminalUnreadSignal：interrupted 不制造红点）。 */
export function unreadSignalOf(phase: HarnessPhase): UnreadSignal | undefined {
  if (phase === "error" || phase === "completedSuccess") return "background_terminal";
  return undefined;
}

/** 行摘要基线（diff 与广播签名共用一份形状）。 */
export interface RowSummary {
  title: string;
  titleSource: string;
  phase: HarnessPhase;
  hasError: boolean;
  seq: number;
}

export function rowSummaryOf(snapshot: ConversationSnapshot): RowSummary {
  return {
    // 有效标题（含首条用户输入回退）：回退标题的出现/变化同样要走写行与广播。
    title: harnessDisplayTitle(snapshot),
    titleSource: snapshot.meta.titleSource,
    phase: snapshot.control.phase,
    hasError: snapshot.control.lastError !== null,
    seq: snapshot.seq,
  };
}

/** 标题回退的截断长度（字符）。 */
const FALLBACK_TITLE_MAX_CHARS = 60;

/**
 * 任务行标题：harness 自己设了标题（meta.title）就用它；没设时用首条用户输入截取
 * ——与 ZCode 会话「首条消息写 title」同语义（harness 不生成标题，否则侧栏是空行）。
 * 它同时是行摘要基线里的「有效标题」（rowSummaryOf）：首条输入到达让有效标题从空变为
 * 截断文本，走与普通标题变化相同的写行 + task_title_changed 广播；harness 之后设置的
 * 标题会自然覆盖回退值。
 */
export function harnessDisplayTitle(snapshot: ConversationSnapshot): string {
  const title = snapshot.meta.title.trim();
  if (title !== "") return snapshot.meta.title;
  const firstInput = snapshot.rows.window.find((row) => row.kind === "userInput");
  const text = firstInput?.text.replace(/\s+/g, " ").trim() ?? "";
  if (text === "") return "";
  // 按码点截断：slice 按 UTF-16 单元数，会把 emoji 等代理对切成半个。
  const chars = Array.from(text);
  return chars.length > FALLBACK_TITLE_MAX_CHARS
    ? `${chars.slice(0, FALLBACK_TITLE_MAX_CHARS).join("")}…`
    : text;
}

export const summarySig = (summary: RowSummary): string =>
  JSON.stringify([summary.title, summary.titleSource, summary.phase, summary.hasError]);

/**
 * H2：本进程已删 harness ID 的对账事实——sessions-index schema 的 exists:true 分支
 * （deleted:true 让上游 taskFacts 幂等重敲 tombstone；exists:false 会被误标 CLI 孤儿）。
 * 值取 schema 允许的最小合法值：行已 tombstone，标题/时间不再携带内容。
 */
export function deletedSessionReconcileFact(
  sessionId: string,
): SessionsIndexReconcileResult["sessions"][number] {
  return {
    sessionId,
    exists: true,
    deleted: true,
    title: "",
    titleSource: "default",
    createdAt: 0,
    updatedAt: 0,
  };
}

export type { TaskListReason, UnreadSignal };
