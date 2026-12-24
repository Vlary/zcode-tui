import type { StopReason, ToolCallContent } from "@agentclientprotocol/sdk";
import { matchCompactionSignal, matchSubagentSignal } from "./session-signals.js";
import { acpToolKind, buildToolDiffContent, inferToolLocations } from "./tool-call-enrichment.js";
import { extractTurnUsageDetail, type TurnUsageDetail } from "./usage-log.js";

// acpToolKind 的实现落在 tool-call-enrichment.ts（与 locations/diff 同处，避免
// 三个调用点互相 import 造成循环）；这里 re-export 保持既有 import 路径不变。
export { acpToolKind } from "./tool-call-enrichment.js";

// ============================================================
// app-server `session/event` -> ACP `session/update` 的纯折叠
// ============================================================
// zcode-protocol 的事件通知形状是 { method: "session/event", params: envelope }
// （bootstrap zcode-protocol/server-operations.ts sendProtocolSessionEvent），
// envelope = { eventId, sessionId, turnId?, seq, timestamp, deliveryKind?, type,
// payload? }——事件类型在 params.type，业务负载在 params.payload（packages/shared
// zcode-protocol/index.ts zcodeSessionEventSchema）。本文件把一条 envelope 折叠为
// 0..n 条 ACP SessionNotification 参数（纯数据，便于单测断言），桥只做转发与
// prompt 终态处理。
//
// ACP 侧约定：同一 toolCallId 的首条上报必须是 `tool_call`（创建实体），之后全部
// 是 `tool_call_update`（增量）；progress 文本按 500ms 节流避免 stdout 流式刷屏。

/** turn.completed 里可折算进 usage_update 的用量（是否真发由 index.ts 决定）。 */
export interface BridgeTurnUsage {
  /**
   * usage.totalTokens 缺省回落 tokenCount；二者都缺则不发 usage_update。SDK 的
   * UsageUpdate.used 语义是「Tokens currently in context」（types.gen.d.ts:3387-
   * 3390），zcode 的 ZCodeUsage（zcode-task-types-core.ts:779-786）只有 turn 级
   * 累计计数、没有上下文快照——totalTokens 是最接近的可用值，近似而非精确。
   */
  used?: number;
  /** zcode-protocol 的 ZCodeUsage 没有窗口大小；宽松读取 wire 上可能附带的字段。 */
  contextWindowSize?: number;
  /**
   * 完整用量明细（usage-log.ts 的 TurnUsageDetail）：ZCODE_ACP_USAGE_LOG 旁路用。
   * turn.completed 恒携带（wire 缺 usage 时为全零）；turn.failed 不产生本字段，
   * 取消（resultType=cancelled）同样携带并落一行（stop_reason=cancelled）。
   */
  detail?: TurnUsageDetail;
}

/** modelSelectionSchema（packages/shared model-selection.ts）的宽松读取形状。 */
export interface BridgeModelSelection {
  providerId?: string;
  modelId?: string;
  options?: { reasoningLevel?: string };
}

/**
 * app-server 快照里 settings（zcodeSessionSettingsStateSchema，
 * packages/shared zcode-protocol/index.ts 1340 行起）的宽松读取形状。桥只需要
 * mode.current / model.current|available / thoughtLevel.enabled|current|available
 * 构造 ACP modes 与 configOptions，逐字段可选、形状漂移时安全降级。
 */
export interface BridgeSessionSettings {
  model?: {
    current?: BridgeModelSelection;
    lastUsed?: BridgeModelSelection;
    available?: Array<{
      ref?: BridgeModelSelection;
      label?: string;
      contextWindow?: number;
    }>;
  };
  thoughtLevel?: {
    enabled?: boolean;
    current?: string;
    defaultLevel?: string;
    available?: Array<{ value?: string; label?: string }>;
  };
  mode?: { current?: string };
}

/** 桥按会话维护的可变状态（reduceSessionEvent 读写 seenToolCalls/lastProgressAt）。 */
export interface BridgeSessionState {
  /** 已上报过 `tool_call` 的 toolCallId：首条用 tool_call，之后一律 tool_call_update。 */
  readonly seenToolCalls: Set<string>;
  /** toolCallId -> 最近一次 progress 文本上报时间戳（毫秒），用于 500ms 节流。 */
  readonly lastProgressAt: Map<string, number>;
  /** session/cancel 已请求且终态事件未到（index.ts 维护；reduce 不读写）。 */
  cancelRequested: boolean;
  /** 在途 prompt 的终态回调（index.ts 填充；reduce 不读写）。 */
  promptSettle?: (stopReason: StopReason) => void;
  promptReject?: (error: Error) => void;
  /** prompt 兜底 timer（终态 / cancel / dispose / app-server 退出时清理）。 */
  promptTimeout?: ReturnType<typeof setTimeout>;
  /** cancel 兜底 timer（session/cancel 后 10s 无终态则直接按 cancelled 收尾）。 */
  cancelTimeout?: ReturnType<typeof setTimeout>;
  /**
   * R3：当前回合 id（`turn.started` / 终态信封顶层的 turnId；真实 wire 实测同一
   * 回合的 started 与 completed/failed 相同、不同回合互不相同）。reduce 维护。
   */
  turnId?: string;
  /**
   * R3：在途占位绑定的回合 id。占位落下时置 undefined，由本回合的 `turn.started`
   * 绑定。终态信封带 turnId 且它与本字段不等 → 属于被放弃的旧回合，整条忽略
   * （F3 兜底超时后转发 session/stop，app-server 迟到的 cancelled 终态正是这种形态，
   * 不能拿它结算客户端已经重试的新 prompt）。
   */
  promptTurnId?: string;
  /**
   * 最近一次 session/read / setMode / setModel / setThoughtLevel / state.updated
   * 获得的 settings 缓存（index.ts 维护；reduce 不读写）。configOptions、
   * currentModeId 与 thought_level 门禁都从它读；缺省表示从未拿到过 settings。
   */
  settings?: BridgeSessionSettings;
  /**
   * toolCallId -> `model.streaming { kind: "tool_call" }` 的完整 input（M2）：
   * 真实 wire 上随后的 tool.updated(scheduled) 已被剥掉 input
   * （bootstrap server-operations.ts:522-552 omitDuplicateScheduledToolInput，
   * inputOmitted: true / inputRef: "model_stream"），桥构造 tool_call 时用它回填
   * rawInput；result/error 后清除。
   */
  readonly toolInputs: Map<string, unknown>;
  /**
   * toolCallId -> 工具名（wire 原样）。`tool.updated` 的 result / error 事件不带
   * toolName，终态 `tool_call_update` 只能按 id 回查；与 toolInputs 同生命周期，
   * result/error（以及会话关闭）时清除，不泄漏。
   */
  readonly toolNames: Map<string, string>;
  /**
   * toolCallId -> 首条 tool_call 已发出的 diff 条目（Edit / Write / ApplyPatch）。
   * `ToolCallUpdate.content` 是「Replace the content collection.」语义
   * （SDK types.gen.d.ts）：progress / result / error 发文本 content 时必须把这些
   * diff 条目一并重发（放在文本之前），否则客户端会整体替换掉 diff。与 toolInputs /
   * toolNames 同生命周期，result / error 后清除。
   */
  readonly toolDiffs: Map<string, ToolCallContent[]>;
  /**
   * 相对路径的解析基准（tool_call 的 locations / diff 要求绝对路径）。
   * 取值优先级：快照里的会话 cwd（`session.workspace.workspacePath`，回退最后一条
   * assistant 消息的 `info.path.cwd`）→ 请求 cwd → 缺省 undefined（此时相对路径的
   * location / diff 一律不产出）。
   * **已知局限**：core 的 Bash 成功后会把会话 cwd 改到 cd 的项目内目录
   * （core/src/tool/handlers/bash.ts:280-284 → runtime/methods/config.ts:111-114），
   * 而 wire 上没有 cwd 变更信号，桥拿不到，仍按本字段（会话初始 cwd）解析——Bash
   * `cd` 之后模型用相对路径调文件工具时，locations / diff.path 会指到原目录下的
   * 同名路径。
   */
  cwd?: string;
  /**
   * 客户端**加载该会话时请求的 cwd**（session/new|load|resume 的 requested，
   * activateSessionFromSnapshot 记录）。与 `cwd` 不同：`cwd` 是快照里的权威会话
   * 目录（受管 worktree 会话取 worktree，load/resume 在路径不同时会回落到持久化
   * 目录），本字段是客户端自己手里的那个路径。session/fork 需要接受客户端从
   * session/list（返回请求路径）拿到的 cwd 去分叉 worktree 会话，必须同时认这两个
   * 基准，否则「list → load → fork」会被误拒。
   */
  requestedCwd?: string;
}

/**
 * 构造会话状态。`inheritFrom`（F4）：load 回退冷路径要重新激活同一个会话，而
 * `activateSessionFromSnapshot` 在 subscribe 的 await 之前就把新 state 入表——
 * 此窗口内到达的回合终态与工具事件必须落在**同一份**运行时状态上，否则 prompt
 * 句柄与工具名/diff 缓存全部丢失（prompt 只能等兜底超时）。因此五个 readonly
 * 缓存直接沿用同一个 Set/Map 对象（迁移是「同一份状态换个容器」而不是深拷贝），
 * 运行态标量按值复制。
 */
export function createBridgeSessionState(inheritFrom?: BridgeSessionState): BridgeSessionState {
  const state: BridgeSessionState = {
    seenToolCalls: inheritFrom?.seenToolCalls ?? new Set<string>(),
    lastProgressAt: inheritFrom?.lastProgressAt ?? new Map<string, number>(),
    cancelRequested: false,
    toolInputs: inheritFrom?.toolInputs ?? new Map<string, unknown>(),
    toolNames: inheritFrom?.toolNames ?? new Map<string, string>(),
    toolDiffs: inheritFrom?.toolDiffs ?? new Map<string, ToolCallContent[]>(),
  };
  if (inheritFrom) inheritSessionRuntimeState(state, inheritFrom);
  return state;
}

/**
 * 把运行态（在途 prompt 占位、取消标记、两个兜底 timer、回合归属）从 source 复制
 * 到 target。五个按 id 的缓存在继承场景里已共享同一对象，不在本函数范围内。
 *
 * 计时器说明：复制的是同一个 timer id，但计时器回调**闭包捕获的是原 state
 * 对象**。因此回调里必须查表（`ctx.sessions.get(sessionId) ?? state`）再清占位——
 * 否则兜底触发时只清掉旧对象，表里的新条目留着占位，该会话此后每个 prompt 都回
 * "a prompt is already running"。F4 只修「迁移时机」，回调侧的查表约束见 index.ts。
 */
export function inheritSessionRuntimeState(
  target: BridgeSessionState,
  source: BridgeSessionState,
): void {
  target.cancelRequested = source.cancelRequested;
  target.promptSettle = source.promptSettle;
  target.promptReject = source.promptReject;
  target.promptTimeout = source.promptTimeout;
  target.cancelTimeout = source.cancelTimeout;
  target.turnId = source.turnId;
  target.promptTurnId = source.promptTurnId;
}

/** reduceSessionEvent 的纯数据返回：updates 按序发给 ACP 客户端。 */
export interface ReducedSessionEvent {
  /** 完整的 session/update 通知参数（{ sessionId, update: { sessionUpdate, ... } }）。 */
  updates: Array<Record<string, unknown>>;
  /** 当前 turn 的终态信号；缺省表示事件与 prompt 终态无关。 */
  turn?: "completed" | "failed" | "cancelled";
  stopReason?: StopReason;
  /** turn.failed 时给 prompt reject 用的错误描述。 */
  errorText?: string;
  /** turn.completed 的用量数据；index.ts 结合窗口大小决定是否发 usage_update。 */
  usage?: BridgeTurnUsage;
}

/** progress 文本的最小上报间隔：stdout 流式输出高频到达，逐条转发会淹没客户端。 */
const PROGRESS_THROTTLE_MS = 500;
/** result 文本摘要的截断长度。 */
const RESULT_TEXT_MAX_CHARS = 4000;

/** tool result 对象里可读文本的候选字段（按序取第一个非空字符串）。 */
const TOOL_RESULT_TEXT_FIELDS = ["output", "text", "content", "summary"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 从 tool result 对象里取一段可读文本：优先常见字段，缺省序列化并截断。 */
function toolResultText(result: unknown): string | undefined {
  const record = asRecord(result);
  if (record) {
    for (const field of TOOL_RESULT_TEXT_FIELDS) {
      const text = optionalString(record[field]);
      if (text) return text;
    }
  }
  const serialized = JSON.stringify(result);
  return serialized ? truncate(serialized, RESULT_TEXT_MAX_CHARS) : undefined;
}

/** zcodeProtocolErrorDetailSchema.error 的 message，缺省序列化截断。 */
function errorDetailText(error: unknown): string {
  const message = optionalString(asRecord(error)?.message);
  if (message) return message;
  const serialized = JSON.stringify(error);
  return serialized ? truncate(serialized, RESULT_TEXT_MAX_CHARS) : "";
}

function sessionUpdate(
  sessionId: string,
  update: Record<string, unknown>,
): Record<string, unknown> {
  return { sessionId, update };
}

/**
 * progress / result / error 的文本 content 更新。SDK 对 `ToolCallUpdate.content`
 * 的语义是 **「Replace the content collection.」**（types.gen.d.ts ToolCallUpdate
 * 注释）：直接发 `[text]` 会把首条 tool_call 的 diff 整体替换掉，客户端就再也
 * 看不到改动。因此有 diff 的调用要把已发出的 diff 条目保留在前面（替换时 =
 * 原 diff + 新文本），没有 diff 的调用保持原样。
 */
function textContentUpdate(
  state: BridgeSessionState,
  toolCallId: string,
  update: Record<string, unknown>,
  text: string,
): Record<string, unknown> {
  const diffs = state.toolDiffs.get(toolCallId) ?? [];
  return {
    ...update,
    content: [...diffs, { type: "content", content: { type: "text", text } }],
  };
}

/** tool_call/tool_call_update 的标题：description 优先，回落 toolName，再回落 id。 */
function toolCallTitle(payload: Record<string, unknown>): string {
  return (
    optionalString(payload.description) ??
    optionalString(payload.toolName) ??
    optionalString(payload.toolCallId) ??
    "tool"
  );
}

/** progress 事件的可显示文本：stdoutTail 优先，其次 outputPreview.text。 */
function toolProgressText(payload: Record<string, unknown>): string | undefined {
  return (
    optionalString(payload.stdoutTail) ?? optionalString(asRecord(payload.outputPreview)?.text)
  );
}

/**
 * 首条 tool_call 的可选字段：name（工具程序名）、locations（受影响文件）与
 * content（Edit/Write/ApplyPatch 的 diff）。input 在 result 之前就已知，diff 只在
 * 创建实体时发一次即可（客户端按 toolCallId 归并增量）。
 */
function toolCallEnrichment(
  state: BridgeSessionState,
  toolCallId: string,
  toolName: string | undefined,
  input: unknown,
): Record<string, unknown> {
  const name = optionalString(toolName);
  const locations = inferToolLocations(toolName, input, state.cwd);
  const diff = buildToolDiffContent(toolName, input, { cwd: state.cwd });
  // 首条 content 一旦发出，后续 tool_call_update.content 是「替换」语义，必须把
  // 这些 diff 条目跟着带上（见 textContentUpdate）；缓存与 toolInputs/toolNames
  // 同生命周期。
  if (diff.length > 0) state.toolDiffs.set(toolCallId, diff);
  return {
    ...(name ? { name } : {}),
    ...(locations.length > 0 ? { locations } : {}),
    ...(diff.length > 0 ? { content: diff } : {}),
  };
}

function reduceToolUpdated(
  state: BridgeSessionState,
  sessionId: string,
  payload: Record<string, unknown>,
  updates: Array<Record<string, unknown>>,
): void {
  const toolCallId = optionalString(payload.toolCallId);
  if (!toolCallId) return;
  const seen = state.seenToolCalls.has(toolCallId);
  // result/error 不带 toolName：终态按 id 回查（缓存写入只在创建阶段的分支里做，
  // 见下——乱序到达的终态不得留下无人清理的缓存条目）。
  const wireToolName = optionalString(payload.toolName);
  const toolName = wireToolName ?? state.toolNames.get(toolCallId);
  const kind = acpToolKind(toolName);
  const title = toolCallTitle(payload);
  // rawInput 优先取 wire 自带（冷恢复/旧序列），否则回填 model.streaming(tool_call)
  // 缓存的完整 input（真实 live wire 的 scheduled 不带 input，见 M2）。
  const input =
    payload.input !== undefined ? payload.input : (state.toolInputs.get(toolCallId) ?? undefined);
  const rawInput = input !== undefined ? { rawInput: input } : {};

  switch (payload.kind) {
    case "scheduled": {
      state.seenToolCalls.add(toolCallId);
      if (wireToolName) state.toolNames.set(toolCallId, wireToolName);
      updates.push(
        sessionUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId,
          title,
          kind,
          status: "pending",
          ...rawInput,
          ...toolCallEnrichment(state, toolCallId, toolName, input),
        }),
      );
      return;
    }
    case "started": {
      if (!seen) {
        state.seenToolCalls.add(toolCallId);
        if (wireToolName) state.toolNames.set(toolCallId, wireToolName);
        updates.push(
          sessionUpdate(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId,
            title,
            kind,
            status: "in_progress",
            ...rawInput,
            ...toolCallEnrichment(state, toolCallId, toolName, input),
          }),
        );
        return;
      }
      updates.push(
        sessionUpdate(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
        }),
      );
      return;
    }
    case "progress": {
      const text = toolProgressText(payload);
      if (!text) return;
      const now = Date.now();
      const last = state.lastProgressAt.get(toolCallId);
      if (last !== undefined && now - last < PROGRESS_THROTTLE_MS) return;
      state.lastProgressAt.set(toolCallId, now);
      updates.push(
        sessionUpdate(
          sessionId,
          textContentUpdate(
            state,
            toolCallId,
            { sessionUpdate: "tool_call_update", toolCallId },
            text,
          ),
        ),
      );
      return;
    }
    case "result": {
      const text = toolResultText(payload.result);
      const update: Record<string, unknown> = {
        sessionUpdate: "tool_call_update",
        toolCallId,
        // 事件本身没有 toolName，用缓存补上（客户端按 name 更新图标/展示）。
        ...(toolName ? { name: toolName } : {}),
        status: "completed",
        rawOutput: payload.result,
      };
      // 生命周期结束：清掉 model.streaming(tool_call) 的 input 与工具名缓存。
      const completed = text ? textContentUpdate(state, toolCallId, update, text) : update;
      // 生命周期结束：清掉 model.streaming(tool_call) 的 input、工具名与 diff 缓存。
      state.toolInputs.delete(toolCallId);
      state.toolNames.delete(toolCallId);
      state.toolDiffs.delete(toolCallId);
      updates.push(sessionUpdate(sessionId, completed));
      return;
    }
    case "error": {
      const text = errorDetailText(payload.error);
      const update: Record<string, unknown> = {
        sessionUpdate: "tool_call_update",
        toolCallId,
        ...(toolName ? { name: toolName } : {}),
        status: "failed",
        rawOutput: payload.error,
      };
      const failed = text ? textContentUpdate(state, toolCallId, update, text) : update;
      state.toolInputs.delete(toolCallId);
      state.toolNames.delete(toolCallId);
      state.toolDiffs.delete(toolCallId);
      updates.push(sessionUpdate(sessionId, failed));
      return;
    }
    default:
      // batch / raw / 未知 kind：没有 ACP 对应表达，忽略。
      return;
  }
}

/**
 * turn 终态清空按 id 的缓存。一个 turn 结束时它的所有工具调用都已结束或被取消
 * （没有终态的工具调用不会再有事件），这些条目不再需要；不清的话乱序事件
 * （result → scheduled）与缺失终态（被取消）都会留下无人回收的条目。晚到的事件
 * 即使重新写入，也会在下一次 turn 终态被清掉，不会跨 turn 累积。
 * 只清四个按 id 的缓存，不动 seenToolCalls（它表达「已发过 tool_call」，与缓存
 * 生命周期不同：清了会让后到的事件重发第二条 tool_call）。
 */
function clearTurnCaches(state: BridgeSessionState): void {
  state.toolInputs.clear();
  state.toolNames.clear();
  state.toolDiffs.clear();
  state.lastProgressAt.clear();
}

/**
 * R3：终态归属判定——信封带 turnId 且它不属于在途占位所在的那个回合时，这条终态
 * 属于被放弃的旧回合（典型：F3 兜底超时转发 session/stop 后 app-server 迟到的
 * turn.completed{cancelled}），必须整条忽略。没有 turnId 时维持旧行为。
 *
 * 前提是**有在途占位**（promptSettle / promptReject 至少一个有值）：归属判定保护的是
 * 在途 prompt 不被别的回合的终态结算。没有在途占位时直接不陈旧——终态不对应任何
 * 在途 prompt，没有可被误结算的对象，照常处理（清 turn 缓存、产出 usage 与
 * turn.failed 的 notice）。典型：兜底超时清掉占位后客户端**没有**重试，app-server
 * 迟到的 turn.completed{cancelled}（带旧 turnId）；或 app-server 自发的回合。旧实现
 * 在没有占位时仍走下面的「占位未绑定」规则，而此时 state.turnId 恒等于当前回合的
 * id，每一条带 turnId 的终态都被整条忽略（缓存不清、notice 不发、usage 丢失）。
 *
 * 有在途占位时的两种判定形态：
 * - 占位**已绑定**（promptTurnId 有值）：turnId 与它不等即陈旧（既有规则）。
 * - 占位**未绑定**（promptTurnId 为 undefined）：此时若 `state.turnId === eventTurnId`
 *   同样判为陈旧。依据：本回合的 `turn.started` 恒先于它的终态到达（真实 wire 实测），
 *   而占位落下之后到达的 `turn.started` 会立即绑定占位；所以「占位未绑定」蕴含
 *   「占位落下后没见过 turn.started」，此时 state.turnId 记的是**占位落下之前**
 *   开始的某个回合——终态的 turnId 等于它，就只能是那个旧回合迟到的终态。
 *   典型时序：兜底超时 → 客户端立刻重试（新占位落下，promptTurnId=undefined）→
 *   app-server 先补发旧回合的 cancelled 终态 → 新回合的 turn.started 还没到；
 *   旧规则会拿这条终态把新 prompt 结算成 cancelled。
 *   事件流里没有 turn.started 时 state.turnId 恒为 undefined（不等于任何 turnId），
 *   仍是旧行为。
 */
function isStaleTurnTerminal(state: BridgeSessionState, eventTurnId: string | undefined): boolean {
  if (!eventTurnId) return false;
  if (state.promptSettle === undefined && state.promptReject === undefined) return false;
  if (state.promptTurnId === undefined) return state.turnId === eventTurnId;
  return state.promptTurnId !== eventTurnId;
}

/** zcodeTurnCompletedEventPayloadSchema.resultType -> ACP StopReason。 */
const RESULT_TYPE_STOP_REASON: Record<string, StopReason> = {
  success: "end_turn",
  cancelled: "cancelled",
  error_max_turns: "max_turn_requests",
  error_max_budget: "end_turn",
  error_during_execution: "end_turn",
  error_max_tool_calls: "end_turn",
};

function reduceTurnCompleted(
  sessionId: string,
  payload: Record<string, unknown>,
  updates: Array<Record<string, unknown>>,
): ReducedSessionEvent {
  const resultType = optionalString(payload.resultType) ?? "success";
  const stopReason = RESULT_TYPE_STOP_REASON[resultType] ?? "end_turn";
  const turn = resultType === "cancelled" ? ("cancelled" as const) : ("completed" as const);
  if (turn === "completed" && resultType !== "success" && resultType !== "error_max_turns") {
    // error_*（error_max_turns 已由 stopReason=max_turn_requests 表达，不重复打扰）
    // 补一条 notice 说明原因。
    updates.push(
      sessionUpdate(sessionId, {
        sessionUpdate: "notice",
        severity: "error",
        title: resultType,
        description: `zcode turn completed with ${resultType}`,
      }),
    );
  }
  const usageRecord = asRecord(payload.usage);
  const used =
    typeof usageRecord?.totalTokens === "number"
      ? usageRecord.totalTokens
      : typeof payload.tokenCount === "number"
        ? payload.tokenCount
        : undefined;
  const contextWindowSize =
    typeof usageRecord?.contextWindowSize === "number" ? usageRecord.contextWindowSize : undefined;
  return {
    updates,
    turn,
    stopReason,
    // usage 恒携带（detail 至少是全零）：ZCODE_ACP_USAGE_LOG 旁路要求每个
    // turn.completed 都有一行，wire 缺 usage 时用 0 而不是跳过。
    usage: { used, contextWindowSize, detail: extractTurnUsageDetail(payload.usage) },
  };
}

/**
 * session.updated（mapper 的 default 落点，payload 原样透传、原事件名丢失）按字段
 * 判别为子智能体 / 压缩信号（session-signals.ts 纯函数，宁可漏报不误报：BackgroundTask
 * 等同形事件不会命中）。判别失败的 payload 静默忽略——没有 ACP 对应表达。
 */
function reduceSessionUpdated(
  sessionId: string,
  payload: Record<string, unknown>,
  updates: Array<Record<string, unknown>>,
): void {
  const subagent = matchSubagentSignal(payload);
  if (subagent) {
    updates.push(
      sessionUpdate(sessionId, {
        sessionUpdate: "subagent_update",
        sessionId: subagent.sessionId,
        ...(subagent.title ? { title: subagent.title } : {}),
        ...(subagent.description ? { description: subagent.description } : {}),
        ...(subagent.state ? { state: subagent.state } : {}),
      }),
    );
    return;
  }
  const compaction = matchCompactionSignal(payload);
  if (compaction) {
    updates.push(
      sessionUpdate(sessionId, {
        sessionUpdate: "compaction_update",
        compactionId: compaction.compactionId,
        status: compaction.status,
      }),
    );
  }
}

/**
 * 把一条 app-server `session/event` envelope 折叠为 ACP session/update 列表与
 * prompt 终态信号。所有字段缺省都要安全（wire 上字段都是 optional）。
 */
export function reduceSessionEvent(
  state: BridgeSessionState,
  event: { sessionId?: string; type?: string; payload?: unknown; turnId?: string },
): ReducedSessionEvent {
  const sessionId = optionalString(event.sessionId) ?? "";
  const payload = asRecord(event.payload) ?? {};
  const updates: Array<Record<string, unknown>> = [];
  const empty: ReducedSessionEvent = { updates };
  const eventTurnId = optionalString(event.turnId);

  switch (event.type) {
    case "model.streaming": {
      // M2：tool_call 流事件是完整 input 的唯一交付点（真实 wire 上随后的
      // tool.updated(scheduled) 已被 omitDuplicateScheduledToolInput 剥掉 input，
      // bootstrap server-operations.ts:522-552），这里按 toolCallId 缓存供
      // reduceToolUpdated 回填 rawInput；不产生 ACP 更新。
      if (payload.kind === "tool_call") {
        const toolCallId = optionalString(payload.toolCallId);
        if (toolCallId && payload.input !== undefined) {
          state.toolInputs.set(toolCallId, payload.input);
        }
        // 工具名同样在这里先记（scheduled 也可能晚到/缺失，终态只能按 id 回查）。
        const streamedName = optionalString(payload.toolName);
        if (toolCallId && streamedName) state.toolNames.set(toolCallId, streamedName);
        return empty;
      }
      const delta = optionalString(payload.delta);
      if (!delta) return empty;
      if (payload.kind === "text_delta") {
        updates.push(
          sessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: delta },
          }),
        );
      } else if (payload.kind === "reasoning_delta") {
        updates.push(
          sessionUpdate(sessionId, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: delta },
          }),
        );
      }
      return empty;
    }
    case "tool.updated": {
      reduceToolUpdated(state, sessionId, payload, updates);
      return empty;
    }
    case "turn.started": {
      // R3：记录当前回合 id，并给「已落占位但还没绑定」的在途 prompt 绑定它。
      // `turn.started` 恒先于终态到达（真实 wire 实测，入口失败也先发），因此绑定
      // 发生在任何终态之前；反之，占位未绑定且终态的 turnId 等于 state.turnId 时，
      // 那条终态只能来自占位落下之前的旧回合（见 isStaleTurnTerminal 的推理）。
      // 本事件不产出 update（保持既有行为）。
      if (!eventTurnId) return empty;
      state.turnId = eventTurnId;
      const hasPending = state.promptSettle !== undefined || state.promptReject !== undefined;
      if (hasPending && state.promptTurnId === undefined) {
        state.promptTurnId = eventTurnId;
      }
      return empty;
    }
    case "turn.completed": {
      // R3：归属判定必须在 clearTurnCaches 之前——旧回合迟到的终态若先清了缓存，
      // 新回合的 tool_call 增量会丢工具名/diff。
      if (isStaleTurnTerminal(state, eventTurnId)) return empty;
      // 终态（含 cancelled）：本 turn 的工具调用缓存全部作废（见 clearTurnCaches）。
      clearTurnCaches(state);
      return reduceTurnCompleted(sessionId, payload, updates);
    }
    case "turn.failed": {
      if (isStaleTurnTerminal(state, eventTurnId)) return empty;
      clearTurnCaches(state);
      const text = errorDetailText(payload.error);
      updates.push(
        sessionUpdate(sessionId, {
          sessionUpdate: "notice",
          severity: "error",
          title: "turn failed",
          description: text || "zcode turn failed",
        }),
      );
      return { updates, turn: "failed", errorText: text || "unknown error" };
    }
    case "session.titleUpdated": {
      const title = optionalString(payload.title);
      if (title) {
        updates.push(
          sessionUpdate(sessionId, {
            sessionUpdate: "session_info_update",
            title,
          }),
        );
      }
      return empty;
    }
    default:
      if (event.type === "session.updated") {
        reduceSessionUpdated(sessionId, payload, updates);
      }
      return empty;
  }
}
