/**
 * V4 命令 → harness ACP 调用的语义裁决。
 *
 * ACK 纪律：
 * - sendText 先回 ACK 再调 harness（上游对未 ACK 命令有 3 分钟 watchdog）；
 * - 幂等（对齐上游 command-inbox.ts:552-599 的形态）：按 sessionId 分桶、总上限 512
 *   条（最旧淘汰）、在途表（同 commandId 并发只执行一次，后到者等同一个 Promise）；
 *   `failed`/`rejected`/`stale` 是终态事实，重试原样返回，不得改报 duplicate 让 UI
 *   误判为成功；
 * - COMMANDS_REQUIRING_BASE_REVISION 的命令先做 CAS（baseRevision !== projection.revision
 *   → stale），会话不存在 → failed（fault.command.sessionNotFound）；
 * - 所有 ACK 都带 revisionAtDecision（会话缺席时为 0）。
 *
 * 对外会话 ID 由 runtime 生成（D1）；createSession 的 payload.cwd 一律忽略（D2：
 * command.ts:96-99 要求 Host 拒绝 renderer 带来的 cwd）。
 *
 * 穷举纪律：switch 的 default 分支对 envelope.type 做 never 检查——未来 commandPayloadSchemas
 * 新增命令而这里未显式裁决时直接编译失败，杜绝「漏网命令被静默接受」。
 *
 * 冷会话按需加载（M1）：会话寻址命令（sendText/renameSession/switchCollaborationMode/
 * setFollowupMode/resolveInteraction 与全部 CAS 命令）经 harnessCommandGuards 的
 * requireSessionRecord——内存未命中但属本 runtime 的冷会话先 loadPersisted 再裁决；
 * 真正未知的 ID 仍回 sessionNotFound。
 */
import type {
  CommandAck,
  CommandEnvelope,
  CommandPayloadMap,
} from "@zcode/shared/zcode-protocol-v4";
import { COMMANDS_REQUIRING_BASE_REVISION } from "@zcode/shared/zcode-protocol-v4";
import type {
  CreateElicitationResponse,
  RequestPermissionResponse,
  StopReason,
} from "@agentclientprotocol/sdk";
import type { ClosedInteraction } from "./sessionProjection.js";
import { isAllowedHarnessOptionValue, normalizeHarnessConfigOptions } from "./harnessOptions.js";
import { requireSessionRecord } from "./harnessCommandGuards.js";
import {
  HARNESS_INIT_INTERRUPTED_PREFIX,
  type HarnessCommandRuntime,
  type HarnessSessionRecord,
} from "./harnessRuntime.js";

// 日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（审查修复 S3），内层透传。

const NOT_IMPLEMENTED_MESSAGE =
  "command not supported for harness sessions (stage 1): only createSession/sendText/stop/resolveInteraction/switchCollaborationMode/setFollowupMode/renameSession/deleteSession are implemented";

/** 幂等表总上限：超限淘汰最旧（LRU 语义，Map 迭代序 = 插入序）。 */
const IDEMPOTENCY_TABLE_LIMIT = 512;

/** harnessSessionGone 系错误消息的共同前缀（初始化中断 / session/load 失败 / harness 已删除）。 */
const HARNESS_SESSION_GONE_PREFIX = "fault.command.harnessSessionGone";

/** 初始化期间连接被关闭的人读文案（不含机器码前缀；横幅按「<agent>：<原话>」展示）。 */
const HARNESS_INIT_INTERRUPTED_MESSAGE =
  "harness configuration changed while connecting; please retry（该智能体的配置在连接期间发生了变更，请重试）";

/** 会话恢复失败的人读文案：重试永远失败，提示新建任务（不含机器码前缀）。 */
const HARNESS_SESSION_RESTORE_FAILED_MESSAGE =
  "harness session could not be restored; please create a new task（会话无法恢复，请新建任务）";

/**
 * harnessSessionGone 系错误的分类（runPromptTurn 收尾、sendTextFlow 恢复分支与
 * createSession 的 reasonCode 识别共用）。返回 null = 不是该系错误。顺序敏感：先精确
 * 前缀（恢复失败 / 初始化中断），其余 harnessSessionGone（如 harness 已删除）归恢复
 * 失败——不可重试，不要误导成「请重试」。
 */
export function classifyHarnessFailure(
  rawMessage: string,
): { code: string; message: string } | null {
  if (!rawMessage.startsWith(HARNESS_SESSION_GONE_PREFIX)) return null;
  if (rawMessage.startsWith(`${HARNESS_SESSION_GONE_PREFIX}: session/load failed`)) {
    return {
      code: "fault.command.sessionRestoreFailed",
      message: HARNESS_SESSION_RESTORE_FAILED_MESSAGE,
    };
  }
  if (rawMessage.startsWith(HARNESS_INIT_INTERRUPTED_PREFIX)) {
    return { code: HARNESS_SESSION_GONE_PREFIX, message: HARNESS_INIT_INTERRUPTED_MESSAGE };
  }
  return {
    code: "fault.command.sessionRestoreFailed",
    message: HARNESS_SESSION_RESTORE_FAILED_MESSAGE,
  };
}

export interface HarnessCommandHandlerDeps {
  runtime: HarnessCommandRuntime;
}

export interface HarnessCommandHandler {
  handleCommand(envelope: CommandEnvelope): Promise<CommandAck>;
  /**
   * 已落定 ACK 查询（幂等表只读视角）：查不到 = undefined = 「无法确认」。
   * 路由层的 commands/query 据此构造 result:"unknown"，不伪造成功。
   */
  queryAck(sessionId: string | null, commandId: string): CommandAck | undefined;
}

/** ACP StopReason → endTurn 入参（投影侧消费）。 */
function endTurnArgsForStopReason(stopReason: string): { stopReason: StopReason } {
  // session/prompt resolve 的 stopReason 是 ACP 闭集；透传给投影做相位映射。
  return { stopReason: stopReason as StopReason };
}

export function createHarnessCommandHandler(
  deps: HarnessCommandHandlerDeps,
): HarnessCommandHandler {
  const runtime = deps.runtime;
  const log = (message: string): void => runtime.log(message);
  // 幂等表（M8）：bucket = sessionId ?? 全局；value = 原始 ACK。Map 迭代序 = 插入序。
  const settledAcks = new Map<string, CommandAck>();
  // 在途表：同 commandId 并发只执行一次，后到者等同一个 Promise。
  const inFlight = new Map<string, Promise<CommandAck>>();

  function bucketKeyOf(sessionId: string | null | undefined): string {
    return sessionId ?? "__global__";
  }

  function cacheKeyOf(sessionId: string | null | undefined, commandId: string): string {
    return `${bucketKeyOf(sessionId)}\u0000${commandId}`;
  }

  function rememberSettled(key: string, ack: CommandAck): void {
    settledAcks.delete(key);
    settledAcks.set(key, ack);
    while (settledAcks.size > IDEMPOTENCY_TABLE_LIMIT) {
      const oldest = settledAcks.keys().next().value;
      if (oldest === undefined) break;
      settledAcks.delete(oldest);
    }
  }

  /**
   * 已落定 ACK 的重放规则：failed/rejected/stale 原样返回（终态事实，重试保真）；
   * 其余标 duplicate（result 原样保留）。
   */
  function replayAck(key: string, envelope: CommandEnvelope): Promise<CommandAck> {
    const cached = settledAcks.get(key);
    if (cached === undefined) return decideCommand(envelope);
    rememberSettled(key, cached);
    if (cached.status === "failed" || cached.status === "rejected" || cached.status === "stale") {
      return Promise.resolve(cached);
    }
    const record = runtime.getSession(envelope.sessionId ?? "");
    return Promise.resolve({
      ...cached,
      status: "duplicate",
      revisionAtDecision: record?.projection.getRevision() ?? 0,
    });
  }

  function revisionAtDecision(record: HarnessSessionRecord | undefined): number {
    return record?.projection.getRevision() ?? 0;
  }

  function ack(
    envelope: CommandEnvelope,
    revision: number,
    extra: Omit<CommandAck, "commandId" | "revisionAtDecision">,
  ): CommandAck {
    return { commandId: envelope.commandId, revisionAtDecision: revision, ...extra };
  }

  function acceptedAck(
    envelope: CommandEnvelope,
    record: HarnessSessionRecord | undefined,
    result?: CommandAck["result"],
  ): CommandAck {
    return ack(envelope, revisionAtDecision(record), {
      status: "accepted",
      ...(result !== undefined ? { result } : {}),
    });
  }

  function failedAck(
    envelope: CommandEnvelope,
    record: HarnessSessionRecord | undefined,
    reasonCode: string,
    message: string,
  ): CommandAck {
    return ack(envelope, revisionAtDecision(record), {
      status: "failed",
      reasonCode,
      message,
    });
  }

  function noopAck(
    envelope: CommandEnvelope,
    record: HarnessSessionRecord | undefined,
    reasonCode: string,
  ): CommandAck {
    return ack(envelope, revisionAtDecision(record), { status: "noop", reasonCode });
  }

  /** endTurn 关闭的交互由调用方代答：permission→cancelled、userInput→decline（M2）。 */
  function respondClosedInteractions(
    record: HarnessSessionRecord,
    closed: ClosedInteraction[],
  ): void {
    for (const interaction of closed) {
      const responder = record.responders.get(interaction.interactionId);
      if (responder === undefined) continue;
      if (interaction.kind === "permission") {
        responder.respond({ outcome: { outcome: "cancelled" } });
      } else {
        responder.respond({ action: "decline" });
      }
      record.responders.delete(interaction.interactionId);
    }
  }

  /** sendText 语义（createSession.firstInput 复用）：恢复连接 → 裁决 → beginTurn → ACK → 异步 prompt。 */
  async function sendTextFlow(
    envelope: CommandEnvelope,
    record: HarnessSessionRecord,
    text: string,
  ): Promise<CommandAck> {
    if (record.projection.isTurnRunning()) {
      return ack(envelope, record.projection.getRevision(), {
        status: "rejected",
        reasonCode: "fault.command.turnInProgress",
        message: "a turn is already running in this session",
      });
    }
    if (record.connectionGone) {
      // 连接已亡：先按 harness 能力尝试重建 + session/load；恢复失败不起 turn，
      // 直接 ACK failed（message 提示「请新建任务」）。
      try {
        await runtime.ensureUsableConnection(record);
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        log(`session restore failed for ${record.acpSessionId}: ${rawMessage}`);
        // 该分支只在恢复失败时进入：classifyHarnessFailure 分类（harnessSessionGone 系
        // → 恢复失败/初始化中断的人读文案）；null 兜底保持既有固定「请新建任务」文案。
        const classified = classifyHarnessFailure(rawMessage);
        return failedAck(
          envelope,
          record,
          classified?.code ?? "fault.command.harnessSessionGone",
          classified?.message ?? "harness session is gone; please create a new task（请新建任务）",
        );
      }
    }
    record.projection.beginTurn({
      text,
      commandId: envelope.commandId,
      clientId: envelope.clientId,
      ...(envelope.inputOrigin !== undefined ? { inputOrigin: envelope.inputOrigin } : {}),
    });
    const pendingAck = ack(envelope, record.projection.getRevision(), {
      status: "accepted",
      result: { type: "inputAccepted", delivery: "startNow", inputId: envelope.commandId },
    });
    // ACK 已构造完毕；prompt 异步执行，resolve/reject 由投影 endTurn 收尾。
    void runPromptTurn(record, envelope.commandId, text);
    return pendingAck;
  }

  async function runPromptTurn(
    record: HarnessSessionRecord,
    commandId: string,
    text: string,
  ): Promise<void> {
    let closed: ClosedInteraction[] = [];
    try {
      const connection = await runtime.ensureUsableConnection(record);
      const response = await connection.requestSessionPrompt(record.acpSessionId, text);
      closed = record.projection.endTurn(endTurnArgsForStopReason(response.stopReason));
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      log(`session/prompt failed for ${record.acpSessionId} (command ${commandId}): ${rawMessage}`);
      // harnessSessionGone 系按语义分类（恢复失败提示新建任务、初始化中断提示重试），
      // 机器码前缀不进 control.lastError.message（横幅按「<agent>：<原话>」展示原文）；
      // 这里的 code 是 fault.command.sessionRestoreFailed / fault.command.harnessSessionGone
      // 时，UI 的 isHarnessTurnFailureCode 同样按 harness 回合失败包装横幅。其余保持
      // 原话 + promptFailed。
      const classified = classifyHarnessFailure(rawMessage);
      closed = record.projection.endTurn({
        error: classified ?? {
          code: "fault.harness.promptFailed",
          message: rawMessage,
        },
      });
    }
    // M2：turn 收尾关闭的残留交互，由挂起的 responder 代答 cancelled/decline。
    respondClosedInteractions(record, closed);
  }

  /** createSession 失败的错误前缀 → reasonCode（harness 未登录时在 session/new 被拒的情况在此识别）。 */
  function reasonCodeForCreateError(error: unknown): { reasonCode: string; message: string } {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("fault.command.harnessNotFound")) {
      // 未知 harness id：ACK message 必须指出是哪个 id（用户要知道配置缺了谁）；
      // runtime 抛的 message 已带 id（"harness not registered: <id>"），摘掉前缀原样透出。
      return {
        reasonCode: "fault.command.harnessNotFound",
        message: message.slice("fault.command.harnessNotFound: ".length),
      };
    }
    // harnessSessionGone 系（初始化中断/恢复失败）：机器码前缀不暴露给用户，用分类结果。
    const classified = classifyHarnessFailure(message);
    if (classified !== null) {
      return { reasonCode: classified.code, message: classified.message };
    }
    if (message.startsWith("fault.harness.sessionNewFailed")) {
      // harness 在新建会话时拒绝（未登录的 Gemini CLI「API key is missing」、Codex
      // 「Authentication required」）：原因原文给用户，界面据此提示去登录该工具。
      return {
        reasonCode: "fault.harness.sessionNewFailed",
        message: message.slice("fault.harness.sessionNewFailed: ".length),
      };
    }
    return { reasonCode: "fault.command.executionFailed", message };
  }

  async function handleCreateSession(
    envelope: CommandEnvelope,
    payload: CommandPayloadMap["createSession"],
  ): Promise<CommandAck> {
    let record: HarnessSessionRecord;
    try {
      // D2：payload.cwd 忽略，cwd 固定 defaultCwd（runtime 内部决定）。
      // 外部 harness 身份：payload.config.harness 交给 runtime 解析 harness 并写进快照 config.harness。
      record = await runtime.createHarnessSession({
        sessionId: payload.sessionId,
        ...(payload.config?.harness !== undefined ? { harness: payload.config.harness } : {}),
      });
    } catch (error) {
      const { reasonCode, message } = reasonCodeForCreateError(error);
      return failedAck(envelope, undefined, reasonCode, message);
    }
    // D1：ACK result.sessionId = 运行时生成的对外 ID；harness 的返回值只在 record 内部。
    if (payload.firstInput === undefined) {
      return acceptedAck(envelope, record, {
        type: "createSession",
        sessionId: record.sessionId,
      });
    }
    const firstInputAck = await sendTextFlow(envelope, record, payload.firstInput.text);
    if (firstInputAck.status !== "accepted") {
      // firstInput 被拒（理论不可达：新建会话不可能 turn running）也要如实回 ACK。
      return firstInputAck;
    }
    return acceptedAck(envelope, record, {
      type: "createSession",
      sessionId: record.sessionId,
      input: { delivery: "startNow", inputId: envelope.commandId },
    });
  }

  async function handleResolveInteraction(
    envelope: CommandEnvelope,
    payload: CommandPayloadMap["resolveInteraction"],
    record: HarnessSessionRecord,
  ): Promise<CommandAck> {
    const interactionId = payload.interactionId;
    const interaction = record.projection
      .getSnapshot()
      .pendingInteractions.find((item) => item.interactionId === interactionId);
    if (interaction === undefined) {
      return noopAck(envelope, record, "proto.alreadyResolved");
    }
    const responder = record.responders.get(interactionId);
    if (interaction.kind === "permission") {
      // RequestPermissionResponse 形状：outcome 的 selected/cancelled 分支在 Response.outcome 下。
      const response: RequestPermissionResponse =
        payload.answer.optionId !== undefined
          ? { outcome: { outcome: "selected", optionId: payload.answer.optionId } }
          : { outcome: { outcome: "cancelled" } };
      responder?.respond(response);
    } else if (interaction.kind === "userInput") {
      const response: CreateElicitationResponse = record.projection.answerToAcpElicitation(
        interactionId,
        payload.answer,
      );
      responder?.respond(response);
    } else {
      // workspaceHookReview / pluginInstall 交互不可能出现在 harness 投影；防御性回 cancelled。
      responder?.respond(undefined);
    }
    record.responders.delete(interactionId);
    record.projection.closeInteraction(interactionId);
    return ack(envelope, record.projection.getRevision(), {
      status: "accepted",
      result: {
        type: "resolveInteraction",
        resolvedBy: {
          clientId: envelope.clientId,
          ...(payload.answer.optionId !== undefined ? { optionId: payload.answer.optionId } : {}),
        },
      },
    });
  }

  async function handleCommandDispatch(envelope: CommandEnvelope): Promise<CommandAck> {
    switch (envelope.type) {
      case "createSession":
        return handleCreateSession(
          envelope,
          envelope.payload as CommandPayloadMap["createSession"],
        );

      case "sendText": {
        const payload = envelope.payload as CommandPayloadMap["sendText"];
        // 冷加载护栏（M1）：重启后未打开过的冷会话先 loadPersisted 再裁决。
        const record = await requireSessionRecord(runtime, envelope.sessionId ?? "");
        if (record === undefined) {
          return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
        }
        if ((payload.attachments ?? []).length > 0) {
          return ack(envelope, record.projection.getRevision(), {
            status: "rejected",
            reasonCode: "fault.command.harnessUnsupported",
            message: "attachments are not supported for harness sessions yet",
          });
        }
        return await sendTextFlow(envelope, record, payload.text);
      }

      case "stop": {
        const payload = envelope.payload as CommandPayloadMap["stop"];
        // expectedForegroundExecutionId 是 ZCode 原生 activeWorks 的身份（防误杀迟到
        // stop）；harness 会话只有一个主轮次、无 executionId 体系，明确忽略并在此注释。
        void payload;
        const record = runtime.getSession(envelope.sessionId ?? "");
        if (record === undefined) {
          // 会话不存在 / 已删除：stop 幂等 accepted。
          return acceptedAck(envelope, undefined);
        }
        // stop 的中间态：stopping + 不可再点；turn 最终相位仍由 prompt reject/resolve 收尾。
        record.projection.markStopping();
        try {
          await runtime.notifyCancel(record);
        } catch (error) {
          // 取消失败不改变 ACK（turn 的最终相位由 prompt reject/resolve 收尾）。
          log(
            `session/cancel failed for ${record.acpSessionId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        return acceptedAck(envelope, record);
      }

      case "resolveInteraction": {
        // 冷加载护栏（M1）：冷会话没有待决交互，加载后自然回 proto.alreadyResolved。
        const record = await requireSessionRecord(runtime, envelope.sessionId ?? "");
        if (record === undefined) {
          return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
        }
        return handleResolveInteraction(
          envelope,
          envelope.payload as CommandPayloadMap["resolveInteraction"],
          record,
        );
      }

      case "switchCollaborationMode": {
        const payload = envelope.payload as CommandPayloadMap["switchCollaborationMode"];
        // 冷加载护栏（M1）；CAS 判定已在 decideCommand 里先加载过，此处命中内存表。
        const record = await requireSessionRecord(runtime, envelope.sessionId ?? "");
        if (record === undefined) {
          return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
        }
        const modes = record.meta.modes as
          | { currentModeId?: string; availableModes?: Array<{ id?: string }> }
          | undefined;
        const known = (modes?.availableModes ?? []).some((mode) => mode.id === payload.mode);
        if (!known) {
          return noopAck(envelope, record, "fault.command.harnessUnsupported");
        }
        try {
          const connection = await runtime.ensureUsableConnection(record);
          await connection.requestSessionSetMode(record.acpSessionId, payload.mode);
        } catch (error) {
          return failedAck(
            envelope,
            record,
            "fault.command.executionFailed",
            error instanceof Error ? error.message : String(error),
          );
        }
        // harness 若发 current_mode_update 会再次幂等覆盖；不发则本地值兜底。
        record.projection.setMode(payload.mode);
        return acceptedAck(envelope, record);
      }

      case "setHarnessConfigOption": {
        // harness 会话选项切换（模型/推理档位/速度/模式等）：快照 config.harness.options
        // 是值域权威（configId 未知 / 值非法都在本地拒绝，不惊动 harness）。CAS 已由
        // decideCommand 统一处理；成功以设置请求的响应目录为准（不依赖 harness 的通知）。
        const payload = envelope.payload as CommandPayloadMap["setHarnessConfigOption"];
        const record = await requireSessionRecord(runtime, envelope.sessionId ?? "");
        if (record === undefined) {
          return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
        }
        const option = record.projection
          .getSnapshot()
          .config.harness?.options?.find((entry) => entry.id === payload.configId);
        if (option === undefined) {
          return noopAck(envelope, record, "fault.command.harnessUnsupported");
        }
        // 协议面允许 number，但 ACP 1.9 的 set_config_option 只接受 string|boolean。
        if (
          typeof payload.value === "number" ||
          !isAllowedHarnessOptionValue(option, payload.value)
        ) {
          return failedAck(
            envelope,
            record,
            "fault.command.executionFailed",
            `unsupported value for ${payload.configId}`,
          );
        }
        try {
          const connection = await runtime.ensureUsableConnection(record);
          const rawOptions = await connection.requestSessionSetConfigOption(
            record.acpSessionId,
            payload.configId,
            payload.value,
          );
          const options = normalizeHarnessConfigOptions(rawOptions);
          if (options.length > 0) {
            // 响应带全量新目录：走与 config_option_update 相同的归一化提交路径。
            record.projection.applyHarnessConfigOptions(options);
          } else {
            // 响应无目录（旧版 harness）：本地兜底，只更新该选项 currentValue。
            record.projection.applyLocalHarnessOptionValue(payload.configId, payload.value);
          }
        } catch (error) {
          return failedAck(
            envelope,
            record,
            "fault.command.executionFailed",
            error instanceof Error ? error.message : String(error),
          );
        }
        // category=mode 的选项：本地同步 config.mode 与 config.harness.modes.currentModeId
        //（快照自洽；harness 随后推 current_mode_update 会幂等覆盖）；模型名在共享应用
        // 路径 / 本地兜底里已同步。
        if (option.category === "mode" && typeof payload.value === "string") {
          record.projection.setMode(payload.value);
          record.projection.setHarnessCurrentMode(payload.value);
        }
        return acceptedAck(envelope, record);
      }

      case "setFollowupMode": {
        const payload = envelope.payload as CommandPayloadMap["setFollowupMode"];
        // 冷加载护栏（M1）；CAS 判定已在 decideCommand 里先加载过，此处命中内存表。
        const record = await requireSessionRecord(runtime, envelope.sessionId ?? "");
        if (record === undefined) {
          return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
        }
        record.projection.setFollowupMode(payload.mode);
        return acceptedAck(envelope, record);
      }

      case "renameSession": {
        const payload = envelope.payload as CommandPayloadMap["renameSession"];
        // 冷加载护栏（M1）：重启后重命名未打开过的 harness 任务不再 sessionNotFound。
        const record = await requireSessionRecord(runtime, envelope.sessionId ?? "");
        if (record === undefined) {
          return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
        }
        record.projection.renameSession(payload.title);
        record.meta = {
          ...record.meta,
          title: payload.title,
          titleSource: "custom",
        };
        await runtime.persistMeta(record);
        return acceptedAck(envelope, record);
      }

      case "deleteSession": {
        const sessionId = envelope.sessionId ?? "";
        const record = runtime.getSession(sessionId);
        // 会话不存在也 accepted（幂等）。修复（fork）：冷会话（已持久化、未加载进
        // 内存）同样要走 deleteSessionRecord——否则持久化文件不删、ID 永远留在已知
        // 集合里，任务行删除后重启又「复活」为无法删除的幽灵会话。
        // deleteSessionRecord 对内存表/已知集合/文件全部幂等，重复调用无害。
        await runtime.deleteSessionRecord(sessionId);
        return acceptedAck(envelope, record);
      }

      case "switchModelConfig":
      case "setAssistantFeedback": {
        const record = runtime.getSession(envelope.sessionId ?? "");
        if (record === undefined) {
          return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
        }
        return noopAck(envelope, record, "fault.command.harnessUnsupported");
      }

      case "snoozeInteractionAutoResolution": {
        const record = runtime.getSession(envelope.sessionId ?? "");
        if (record === undefined) {
          return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
        }
        return noopAck(envelope, record, "fault.command.harnessUnsupported");
      }

      // ── 未实现命令（显式穷举，编译期防止漏网）──
      case "createSelectionSideSession":
      case "sendGoalCommand":
      case "stopSubagent":
      case "compact":
      case "forkAssistant":
      case "applyFileRewind":
      case "editUserQuery":
      case "retryTurn":
      case "setHighspeedMetrics":
      case "sendQueuedNow":
      case "lockQueueItemEdit":
      case "releaseQueueItemEdit":
      case "editQueueItem":
      case "applyQueueItemsConfig":
      case "reorderQueueItem":
      case "deleteQueueItem":
      case "setAutoDrain":
      case "respondWorkspaceHookReview":
      case "toggleWorkspaceHookReviewItem":
      case "revokeWorkspaceHookTrust":
      case "requestWorkspaceHookReview":
      case "pauseGoal":
      case "resumeGoal":
      case "cancelBackgroundWork":
      case "resumeWorkflowRun":
      case "startSavedWorkflow":
      case "amendWorkflowRunSettings":
      case "discardSharedContext": {
        const record = runtime.getSession(envelope.sessionId ?? "");
        return failedAck(envelope, record, "fault.command.notImplemented", NOT_IMPLEMENTED_MESSAGE);
      }

      default: {
        // 编译期穷举检查：上面显式 case 必须覆盖 CommandType 全集。
        const unhandled: never = envelope.type;
        log(`unhandled command type reached fallback: ${String(unhandled)}`);
        return failedAck(
          envelope,
          undefined,
          "fault.command.notImplemented",
          NOT_IMPLEMENTED_MESSAGE,
        );
      }
    }
  }

  async function decideCommand(envelope: CommandEnvelope): Promise<CommandAck> {
    // CAS 通用裁决（会话存在性 + revision 对比），先于语义分组。会话查找走冷加载
    // 护栏（M1）：重启后未打开过的冷会话也要能过 CAS（switchCollaborationMode 等
    // CAS 命令的门必须在这里，语义分组之前）。
    if (COMMANDS_REQUIRING_BASE_REVISION.has(envelope.type)) {
      const record = await requireSessionRecord(runtime, envelope.sessionId ?? "");
      if (record === undefined) {
        return failedAck(envelope, undefined, "fault.command.sessionNotFound", "unknown session");
      }
      if (envelope.baseRevision !== record.projection.getRevision()) {
        return ack(envelope, record.projection.getRevision(), {
          status: "stale",
          reasonCode: "proto.staleRevision",
        });
      }
    }
    // 语义裁决。
    return handleCommandDispatch(envelope);
  }

  return {
    queryAck(sessionId, commandId): CommandAck | undefined {
      return settledAcks.get(cacheKeyOf(sessionId, commandId));
    },

    handleCommand(envelope: CommandEnvelope): Promise<CommandAck> {
      const key = cacheKeyOf(envelope.sessionId, envelope.commandId);
      // 1) 已落定：按重放规则（failed/rejected/stale 原样，其余 duplicate）。
      if (settledAcks.has(key)) return replayAck(key, envelope);
      // 2) 在途：同 commandId 并发等同一个 Promise，只执行一次。
      const pending = inFlight.get(key);
      if (pending !== undefined) return pending.then(() => replayAck(key, envelope));
      // 3) 首次执行：落定后清在途并记缓存。
      const task = decideCommand(envelope)
        .then((decided) => {
          rememberSettled(key, decided);
          return decided;
        })
        .finally(() => {
          inFlight.delete(key);
        });
      inFlight.set(key, task);
      return task;
    },
  };
}
