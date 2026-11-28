import type { ZCodeTaskRuntimeStatus } from "@zcode/shared";

type ChatPlaceholderMessageKey =
  | "chat.placeholder.newTask"
  | "chat.placeholder.newTaskMobile"
  | "chat.placeholder.harness"
  | "chat.placeholder.harnessMobile"
  | "chat.placeholder.followUpAsk"
  | "chat.placeholder.followUpQueue";

export function resolveChatPlaceholderKey(options: {
  hasHistoryMessages: boolean;
  isTaskProcessing: boolean;
  compactNewTask?: boolean;
  /** harness 草稿所选 harness 的名称；null/缺省 = ZCode 本体路径，文案不变。 */
  harnessName?: string | null;
}): ChatPlaceholderMessageKey {
  const {
    compactNewTask = false,
    harnessName = null,
    hasHistoryMessages,
    isTaskProcessing,
  } = options;

  // 首发已提交但消息投影尚未到达时仍是处理态，不能因空历史闪回新任务提示。
  if (isTaskProcessing) return "chat.placeholder.followUpQueue";
  if (!hasHistoryMessages) {
    if (harnessName !== null) {
      // 单行输入框放不下完整文案，与 ZCode 的 compact 档同口径换短版。
      return compactNewTask ? "chat.placeholder.harnessMobile" : "chat.placeholder.harness";
    }
    return compactNewTask ? "chat.placeholder.newTaskMobile" : "chat.placeholder.newTask";
  }

  return "chat.placeholder.followUpAsk";
}

export function shouldDeferChatPlaceholder(options: {
  hasBoundTask: boolean;
  taskStatus: ZCodeTaskRuntimeStatus;
}): boolean {
  const { hasBoundTask, taskStatus } = options;

  // Bugfix: 切换历史 task 时会先经历 creating/restoring，再补齐消息和运行态。
  // 这段过渡期如果继续渲染 placeholder，会出现“追问 -> 新任务 -> 追问”的闪变。
  // 这里在任务进入可交互态前先隐藏 placeholder，等 runtime 就绪后再显示。
  return hasBoundTask && (taskStatus === "creating" || taskStatus === "restoring");
}
