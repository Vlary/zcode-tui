/**
 * ACP `session/update` → V4 行/状态 的映射（投影的「内容」职责）。
 *
 * text/thought chunk → 流式行；tool_call / tool_call_update → 工具行（首次 tool_call
 * 自带的 content/rawOutput/failed 与 update 共用同一收尾，M6）；usage / session_info /
 * current_mode → 状态键；available_commands_update → config.harness.commands（去重
 * 后整键替换）；其余 update 忽略并打 debug 日志。
 * M7：用户显式重命名（custom）后不再被 harness 自动标题覆盖。
 */
import type {
  SessionUpdate,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { ToolCallRow } from "@zcode/shared/zcode-protocol-v4";
import {
  hasExcessHarnessCommands,
  normalizeHarnessCommands,
  sameHarnessCommands,
} from "./harnessCommands.js";
import { applyConfigOptionsToProjection, normalizeHarnessConfigOptions } from "./harnessOptions.js";
import { applyPlanUpdateToProjection } from "./harnessPlan.js";
import type { ProjectionContext } from "./projectionContext.js";
import {
  boundedJson,
  clipForLog,
  createProjectionCore,
  isTerminalToolStatus,
  mapToolStatus,
  rawOutputToText,
  textOfToolCallContent,
  toolDisplayName,
  type ProjectionCore,
} from "./projectionCore.js";

/** harness 自动标题的上界：截断到 500 字符（不可信输入，防长串进快照）。 */
const SESSION_TITLE_MAX_CHARS = 500;

/**
 * chunk 的 content 形状防御：对象且 type=text 且 text 为字符串 → 文本；type 为其它
 * 字符串（image 等非文本块）→ ""（合法但无可映射文本，不改快照）；其余 → null
 * （畸形，忽略）。非字符串 text 不能透传：commit 的 schema 校验会抛错，且流式行
 * 已先立起，会留下一个空的流式行。
 */
function textChunkOf(content: unknown): string | null {
  if (typeof content !== "object" || content === null) return null;
  const record = content as { type?: unknown; text?: unknown };
  if (typeof record.type !== "string") return null;
  if (record.type !== "text") return "";
  return typeof record.text === "string" ? record.text : null;
}

/** usage_update 的 used/size：有限非负数字。 */
function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** tool_call 系的 toolCallId：非空字符串。 */
function hasValidToolCallId(value: unknown): boolean {
  return typeof value === "string" && value !== "";
}

/** tool_call 系的 name/title 净化：字符串保留、null/undefined 原样、其它类型视为 undefined。 */
function sanitizedDisplayName(value: unknown): string | null | undefined {
  if (value === undefined || value === null || typeof value === "string") return value;
  return undefined;
}

/** tool_call 系的 content 净化：非数组（不可迭代值会让收尾 for-of 抛 is not iterable）视为 []。 */
function sanitizedToolCallContent(value: unknown): ToolCallContent[] {
  return Array.isArray(value) ? (value as ToolCallContent[]) : [];
}

export interface AcpUpdateProjection {
  applyAcpUpdate(update: SessionUpdate): void;
}

export function createAcpUpdateProjection(
  ctx: ProjectionContext,
  core: ProjectionCore = createProjectionCore(ctx),
): AcpUpdateProjection {
  const { commit, commitState, findToolCallRow, upsertToolCallRow } = core;

  /** 工具行更新的共用收尾：status/title/name/rawInput/rawOutput/content/endedAt/error。 */
  function applyToolCallPatch(
    rowId: number,
    patch: {
      status?: ToolCallUpdate["status"];
      title?: string | null;
      name?: string | null;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: ToolCallUpdate["content"];
    },
  ): void {
    const row = findToolCallRow(rowId);
    if (row === undefined) return;
    let next: ToolCallRow = { ...row };
    if (patch.status !== undefined && patch.status !== null) {
      next = { ...next, status: mapToolStatus(patch.status) };
      next = isTerminalToolStatus(patch.status)
        ? { ...next, endedAt: ctx.now() }
        : { ...next, endedAt: undefined };
    }
    // tool_call_update 通常不带 title/name（ACP 里只有首次 tool_call 必带）：更新保留原行的
    // 显示名，不能回落成 toolCallId（否则工具完成后名字从 "Read" 变成 "toolu_xxx"）。
    next = { ...next, toolName: toolDisplayName(patch, row.toolName) };
    if (patch.rawInput !== undefined) {
      next = { ...next, input: patch.rawInput, inputText: boundedJson(patch.rawInput) };
    }
    let outputText: string | undefined;
    if (patch.rawOutput !== undefined && patch.rawOutput !== null) {
      outputText = rawOutputToText(patch.rawOutput);
    }
    const contentText = textOfToolCallContent(patch.content ?? null);
    if (patch.status === "failed") {
      next = {
        ...next,
        error: {
          code: "tool_failed",
          message: contentText || `tool call failed: ${String(row.toolCallId)}`,
        },
      };
    }
    if (outputText !== undefined) {
      next = { ...next, output: { text: boundedJson(outputText) } };
    } else if (contentText !== "" && next.output === undefined) {
      // row.delta 只能作用于已存在的 output；content 文本之前必须先立起 output 壳。
      next = { ...next, output: { text: "" } };
    }
    upsertToolCallRow(next);
    if (contentText !== "") {
      commit({ op: "row.delta", rowId, path: "output.text", append: contentText });
    }
  }

  function handleToolCall(update: ToolCall): void {
    if (!hasValidToolCallId(update.toolCallId)) {
      ctx.debugLog("tool_call ignored: malformed toolCallId");
      return;
    }
    // name/title/content 先净化（不可信输入：非字符串名与不可迭代 content 会在
    // 收尾链路抛错或污染显示名）。
    const name = sanitizedDisplayName(update.name);
    const title = sanitizedDisplayName(update.title);
    const content = sanitizedToolCallContent(update.content);
    const existingRowId = ctx.toolCallRows.get(update.toolCallId);
    if (existingRowId !== undefined) {
      // 同 id 重复 tool_call → upserted（状态机迁移走同一收尾）。
      applyToolCallPatch(existingRowId, {
        status: update.status,
        title,
        name,
        rawInput: update.rawInput,
        rawOutput: update.rawOutput,
        content,
      });
      return;
    }
    const turnId = ctx.openTurn?.turnId;
    if (turnId === undefined) {
      ctx.debugLog(
        `tool_call outside of a turn ignored: toolCallId=${clipForLog(update.toolCallId)}`,
      );
      return;
    }
    const rowId = ctx.nextRowId++;
    core.appendRow({
      kind: "toolCall",
      rowId,
      ...core.rowBase(turnId),
      toolCallId: update.toolCallId,
      toolName: toolDisplayName({ name, title }, update.toolCallId),
      status: mapToolStatus(update.status),
      inputText: boundedJson(update.rawInput ?? {}),
      input: update.rawInput,
      startedAt: ctx.now(),
      ...(isTerminalToolStatus(update.status ?? undefined) ? { endedAt: ctx.now() } : {}),
    });
    ctx.toolCallRows.set(update.toolCallId, rowId);
    // 首次 tool_call 自带的 content / rawOutput / failed error 与 update 同一收尾（M6）。
    // append 已落地 status/endedAt/toolName；只有产出或失败语义需要再 upsert 一次。
    const hasFirstCallPayload =
      content.length > 0 ||
      (update.rawOutput !== undefined && update.rawOutput !== null) ||
      update.status === "failed";
    if (hasFirstCallPayload) {
      applyToolCallPatch(rowId, {
        status: update.status,
        title,
        name,
        rawOutput: update.rawOutput,
        content,
      });
    }
  }

  function handleToolCallUpdate(update: ToolCallUpdate): void {
    if (!hasValidToolCallId(update.toolCallId)) {
      ctx.debugLog("tool_call_update ignored: malformed toolCallId");
      return;
    }
    const rowId = ctx.toolCallRows.get(update.toolCallId);
    if (rowId === undefined) {
      ctx.debugLog(
        `tool_call_update without a tracked row ignored: toolCallId=${clipForLog(update.toolCallId)}`,
      );
      return;
    }
    applyToolCallPatch(rowId, {
      status: update.status,
      title: sanitizedDisplayName(update.title),
      name: sanitizedDisplayName(update.name),
      rawInput: update.rawInput,
      rawOutput: update.rawOutput,
      content: sanitizedToolCallContent(update.content),
    });
  }

  return {
    applyAcpUpdate(update): void {
      switch (update.sessionUpdate) {
        case "user_message_chunk":
          // 用户输入行由命令处理器在 beginTurn 自己写，harness 的回显忽略。
          return;
        case "agent_message_chunk": {
          const text = textChunkOf(update.content);
          if (text === null) {
            ctx.debugLog("agent_message_chunk ignored: malformed content");
            return;
          }
          core.applyTextChunk("assistantText", text);
          return;
        }
        case "agent_thought_chunk": {
          const text = textChunkOf(update.content);
          if (text === null) {
            ctx.debugLog("agent_thought_chunk ignored: malformed content");
            return;
          }
          core.applyTextChunk("reasoning", text);
          return;
        }
        case "tool_call":
          handleToolCall(update);
          return;
        case "tool_call_update":
          handleToolCallUpdate(update);
          return;
        case "usage_update":
          if (!isFiniteNonNegative(update.used) || !isFiniteNonNegative(update.size)) {
            ctx.debugLog("usage_update ignored: malformed used/size");
            return;
          }
          commitState({
            usage: {
              contextWindow: {
                usedTokens: update.used,
                maxTokens: update.size,
                autoCompactThresholdTokens: null,
              },
              cumulative: ctx.snapshot.usage.cumulative,
            },
          });
          return;
        case "session_info_update": {
          if (typeof update.title !== "string" || update.title === "") return;
          // M7：用户显式重命名（custom）后不再被 harness 自动标题覆盖。
          if (ctx.snapshot.meta.titleSource === "custom") {
            ctx.debugLog("session_info_update ignored: title is custom");
            return;
          }
          // harness 标题截断到 500 字符（不可信输入；其余分支畸形样本直接忽略，合法
          // 超长标题这里裁剪而非丢弃——标题语义仍在）。
          const title =
            update.title.length > SESSION_TITLE_MAX_CHARS
              ? update.title.slice(0, SESSION_TITLE_MAX_CHARS)
              : update.title;
          commitState({ meta: { title, titleSource: "generated" } });
          return;
        }
        case "current_mode_update": {
          // 模式切换：config.mode 照写；快照带 harness.modes 时同步 currentModeId，
          // 带 category=mode 的选项时同步其 currentValue。内容未变则不提交。
          if (typeof update.currentModeId !== "string" || update.currentModeId === "") {
            ctx.debugLog("current_mode_update ignored: malformed currentModeId");
            return;
          }
          const config = ctx.snapshot.config;
          const harness = config.harness;
          const modes = harness?.modes;
          const nextModes =
            modes !== undefined && modes.currentModeId !== update.currentModeId
              ? { ...modes, currentModeId: update.currentModeId }
              : modes;
          const options = harness?.options;
          const modeOptionIndex =
            options?.findIndex(
              (option) =>
                option.category === "mode" && option.currentValue !== update.currentModeId,
            ) ?? -1;
          const nextOptions =
            options !== undefined && modeOptionIndex >= 0
              ? options.map((option, index) =>
                  index === modeOptionIndex
                    ? { ...option, currentValue: update.currentModeId }
                    : option,
                )
              : options;
          if (
            config.mode === update.currentModeId &&
            nextModes === modes &&
            nextOptions === options
          ) {
            return;
          }
          commitState({
            config: {
              ...config,
              mode: update.currentModeId,
              ...(harness !== undefined && (nextModes !== modes || nextOptions !== options)
                ? {
                    harness: {
                      ...harness,
                      ...(nextModes !== modes && nextModes !== undefined
                        ? { modes: nextModes }
                        : {}),
                      ...(nextOptions !== options && nextOptions !== undefined
                        ? { options: nextOptions }
                        : {}),
                    },
                  }
                : {}),
            },
          });
          return;
        }
        case "config_option_update": {
          // harness 侧的配置变更通知（全量目录）：归一化后走共享应用路径——目录或模型
          // 名变化才提交（config.harness.options 整键替换 + config.model 同步），并经
          // ctx 回调让 runtime 同步 record.meta.configOptions / meta.model。设置请求的
          // 成功响应走同一函数（响应带全量目录，不依赖 harness 的通知）。
          // 非数组与全坏项非空数组（归一化为空）忽略不应用。session/update 改走
          // 自定义 parse 后畸形输入会原样到达（SDK 的 strip 不再挡在前面），此守卫
          // 是真实链路上的防线；显式空数组才是清空语义。
          const rawOptions = update.configOptions;
          if (!Array.isArray(rawOptions)) {
            ctx.debugLog("config_option_update ignored: configOptions is not an array");
            return;
          }
          const options = normalizeHarnessConfigOptions(rawOptions);
          if (rawOptions.length > 0 && options.length === 0) {
            ctx.debugLog(
              `config_option_update ignored: all ${String(rawOptions.length)} entries invalid`,
            );
            return;
          }
          applyConfigOptionsToProjection(ctx, commitState, options);
          return;
        }
        case "available_commands_update": {
          // harness 的斜杠命令目录 → config.harness.commands（UI 的 `/` 面板数据面）。
          // Claude Code 在每条消息开始时重发同一目录（OpenCode 只在建会话后推一次）：
          // 内容未变化时不提交，否则会话文件被无谓膨胀。config.harness 缺席（理论上
          // 不该发生）只记日志。
          const commands = normalizeHarnessCommands(update.availableCommands);
          if (hasExcessHarnessCommands(update.availableCommands)) {
            const raw = update.availableCommands;
            ctx.debugLog(
              `available_commands_update truncated: ${String(raw.length)} -> ${String(commands.length)}`,
            );
          }
          const harness = ctx.snapshot.config.harness;
          if (harness === undefined) {
            ctx.debugLog("available_commands_update ignored: snapshot has no config.harness");
            return;
          }
          if (sameHarnessCommands(harness.commands ?? [], commands)) return;
          commitState({ config: { ...ctx.snapshot.config, harness: { ...harness, commands } } });
          return;
        }
        case "plan":
        case "plan_update":
        case "plan_removed": {
          // harness 推送的计划 → 快照 plan 状态键（待办胶囊数据面，见 harnessPlan.ts）。
          applyPlanUpdateToProjection(ctx, commitState, update);
          return;
        }
        default:
          // notice / compaction / subagent / session_message 等：
          // 本阶段不投影，debug 日志可观测，绝不抛错。
          ctx.debugLog(
            `unmapped sessionUpdate ignored: ${clipForLog((update as { sessionUpdate?: string }).sessionUpdate)}`,
          );
          return;
      }
    },
  };
}
