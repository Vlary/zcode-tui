/**
 * harness 会话投影的对外类型（跨模块共享的 API 形状）。
 *
 * 独立成文件的原因：投影按职责拆成多个工厂模块，它们都要引用这些类型；
 * 放在实现文件里会造成类型层面的循环依赖。
 */
import type {
  CreateElicitationResponse,
  PermissionOption,
  SessionUpdate,
  StopReason,
} from "@agentclientprotocol/sdk";
import type {
  ConversationDelta,
  ConversationSnapshot,
  HarnessConfigOption,
} from "@zcode/shared/zcode-protocol-v4";

export interface HarnessProjectionCallbacks {
  onCommit?(deltas: readonly ConversationDelta[]): void;
  /**
   * 「当前模型」变化（setModelName / config_option_update）的旁路通知：runtime 据此
   * 同步 record.meta.model（meta 行不重写，只保证下次冷加载前的内存一致）。
   */
  onModelNameChanged?(name: string): void;
  /**
   * 选项目录变化（config_option_update / set_config_option 响应）的旁路通知：runtime
   * 据此同步 record.meta.configOptions（归一化后的形状，与快照一致）。
   */
  onConfigOptionsChanged?(options: HarnessConfigOption[]): void;
}

export interface HarnessSessionProjectionDeps {
  sessionId: string;
  logEpoch?: string;
  now?: () => number;
  log?(message: string): void;
  callbacks?: HarnessProjectionCallbacks;
}

export interface HarnessPermissionInteractionArgs {
  interactionId: string;
  toolCall: { toolCallId: string; title?: string | null; rawInput?: unknown };
  options: readonly PermissionOption[];
}

export interface HarnessElicitationAnswer {
  action?: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

/** endTurn 关闭的交互（调用方据此让挂起的 responder 代答 cancelled/decline）。 */
export interface ClosedInteraction {
  interactionId: string;
  kind: "permission" | "userInput";
}

export interface HarnessSessionProjection {
  readonly sessionId: string;
  getSnapshot(): ConversationSnapshot;
  /** 取走并清空自上次调用以来产生的 delta。 */
  takeDeltas(): ConversationDelta[];
  nextSeq(): number;
  getRevision(): number;
  isTurnRunning(): boolean;
  /** turn 开始：turnHeader + userInput 行 + control/inputRouting/availability 状态。 */
  beginTurn(args: {
    text: string;
    commandId: string;
    clientId: string;
    inputOrigin?: "desktop" | "mobile";
  }): void;
  /**
   * turn 结束：关流式行、收尾 toolCall/turnHeader 行、终态 control、关闭残留交互。
   * 返回被关闭的交互列表（调用方让挂起的 responder 代答 cancelled/decline）。
   */
  endTurn(args: {
    stopReason?: StopReason;
    error?: { code: string; message: string };
  }): ClosedInteraction[];
  /** stop 命令的中间态：stopping + 不可再点（turn 最终相位仍由 prompt 收尾）。 */
  markStopping(): void;
  applyAcpUpdate(update: SessionUpdate): void;
  /** harness 推送的计划（plan/plan_update/plan_removed）直投入口（命令路径预留）。 */
  applyPlanUpdate(update: SessionUpdate): void;
  /** harness 侧模型名（assistantText 行 model 字段）。 */
  setModelName(name: string): void;
  /**
   * 外部 agent harness 身份（config.harness，会话创建后固定）：走 state.updated delta
   * 落盘，保证「实时快照 == 工厂快照 + 重放 delta」的重放一致纪律不被破坏。
   * options/modes（会话选项目录）可随同一键一起写入。
   */
  setHarness(harness: { id: string; name?: string }): void;
  /**
   * 会话选项目录（归一化后）与模式目录写进快照 config.harness（幂等：相同不提交）。
   * session/new / session/load / set_config_option 响应的目录经这里进快照；
   * config_option_update 通知走 applyHarnessConfigOptions（共享去重 + 模型名同步）。
   */
  setHarnessOptions(options: readonly HarnessConfigOption[], modesInput?: unknown): void;
  /**
   * 「归一化目录 → 去重 → 提交 → 模型名/回调同步」的共享应用路径
   * （config_option_update 与 set_config_option 成功响应共用）。
   */
  applyHarnessConfigOptions(options: readonly HarnessConfigOption[]): void;
  /** 响应不带目录时的本地兜底：只更新该选项 currentValue（category=model 时同步模型名）。 */
  applyLocalHarnessOptionValue(configId: string, value: string | boolean): void;
  /**
   * 快照带 modes 时同步 currentModeId（config.harness.modes 与 config.mode 的快照自洽；
   * 没带 modes 或已同步则 no-op）。
   */
  setHarnessCurrentMode(modeId: string): void;
  setMode(modeId: string): void;
  setFollowupMode(mode: "queue" | "guide"): void;
  renameSession(title: string): void;
  /** 权限交互：返回 anchorRowId（找不到工具行为 null）。 */
  openPermissionInteraction(args: HarnessPermissionInteractionArgs): number | null;
  closeInteraction(interactionId: string): void;
  openUserInputInteraction(args: {
    interactionId: string;
    request: { message: string; requestedSchema?: unknown };
  }): void;
  /** V4 交互应答折回 ACP elicitation 响应。 */
  answerToAcpElicitation(
    interactionId: string,
    answer: HarnessElicitationAnswer,
  ): CreateElicitationResponse;
  /** 冷恢复重放：逐条 apply，重建内部索引；不进待取队列、不触发 onCommit。 */
  importDeltas(deltas: readonly ConversationDelta[]): void;
}
