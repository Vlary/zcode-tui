import type { ToolKind } from "@agentclientprotocol/sdk";
import { sanitizeWireText } from "./session-commands.js";
import { acpToolKind, buildToolDiffContent, inferToolLocations } from "./tool-call-enrichment.js";
import { buildPlanUpdateFromSnapshot } from "./session-signals.js";

// ============================================================
// session/load 历史回放：快照 -> ACP session/update 列表（纯函数）
// ============================================================
// Zed 等 ACP 客户端本地只保存线程元数据，不保存消息/工具调用/思考；重新打开旧
// 线程时完全依赖 agent 在 session/load 响应之前推送的 session/update 重建整段
// 历史。本文件把 app-server 快照（zcodeSessionStateSnapshotSchema：messages[]
// 为 MessageWithParts 的 wire 形状、todos[] 可选，见 packages/shared
// zcode-protocol-legacy-types.ts zcodeMessagePartSchema）折叠为回放 update 列表，
// 不做任何 IO；发送侧（session-lifecycle.ts）逐条 notify，保证先于 load 响应。
//
// 与实时路径（session-events.ts reduceSessionEvent → reduceToolUpdated）共用
// acpToolKind 的 kind 投影与「title 回落链」；差异：实时路径的 title 优先事件
// description，回放里没有该字段，改用持久化 tool part 的 state.title。
// ContentChunk.messageId 可选（SDK types.gen.d.ts ContentChunk）：回放 chunk 带
// 上 info.messageId，客户端按 id 精确归组，避免与实时流误合并。

/** 单个回放文本块（chunk 文本 / 工具输出 content / rawInput 序列化长度）的字符上限。 */
export const REPLAY_TEXT_MAX_CHARS = 20000;
/**
 * 单次回放的 update 条数上限：防止超大历史撑爆客户端，也防同步逐条写阻塞共享的
 * 事件循环（Web 宿主多连接同循环；探针实测 20000 条同步写阻塞约 325ms，5000 条
 * 在可接受量级）。
 */
export const REPLAY_MAX_UPDATES = 5000;

/** 截断标记：追加在超限文本的净化结果之后。 */
const TRUNCATION_MARKER = "…[zcode acp: replay truncated]";

/**
 * 超过 REPLAY_MAX_UPDATES 时插在回放第一条之前的 notice（保留**最近** N 条、丢弃
 * 最早的历史；发送侧按 session.notices 能力门禁决定是否发出）。
 */
export const REPLAY_TRUNCATED_NOTICE: Record<string, unknown> = {
  sessionUpdate: "notice",
  severity: "info",
  title: "history truncated",
  description: `zcode acp: replay exceeded ${REPLAY_MAX_UPDATES} updates; the earliest history was not sent`,
};

export interface SessionReplayPlan {
  /** 按序发送的 update 体（不含外层 sessionId；发送侧包装为 {sessionId, update}）。 */
  updates: Array<Record<string, unknown>>;
  /**
   * true = 回放 update 超过 REPLAY_MAX_UPDATES 被截断：保留最近 N 条，最早的历史
   * 未发送，updates[0] 是 REPLAY_TRUNCATED_NOTICE（客户端未声明 notices 时发送侧
   * 丢弃该条，其余照发）。
   */
  truncated: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 回放文本块：先按上限截断、再按 available_commands 同口径净化控制字符，超限加标记。 */
function replayText(text: string): string {
  if (text.length === 0) return "";
  const truncated = text.length > REPLAY_TEXT_MAX_CHARS;
  const sanitized = sanitizeWireText(text, REPLAY_TEXT_MAX_CHARS);
  return truncated ? `${sanitized}${TRUNCATION_MARKER}` : sanitized;
}

/**
 * ContentChunk 构造：text 块 + 可选 messageId（info.messageId，客户端按 id 归组；
 * wire 缺 messageId 时不带该字段）。
 */
function textChunk(
  kind: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk",
  text: string,
  messageId: string,
): Record<string, unknown> {
  return {
    sessionUpdate: kind,
    content: { type: "text", text },
    ...(messageId ? { messageId } : {}),
  };
}

/**
 * file part 的图片附件 → image ContentBlock。url 必须已是 data URL
 * （bootstrap session-mapper.ts hydrateSnapshotFilePartUrl 出协议前回填；取不到
 * 数据（artifact 引用/超限未回填/非图片）返回 undefined，调用方跳过）。
 */
function imageDataBlock(part: Record<string, unknown>): Record<string, unknown> | undefined {
  const mime = optionalString(part.mime);
  const url = optionalString(part.url);
  if (!mime || !mime.startsWith("image/")) return undefined;
  const match = /^data:[^;,]*;base64,([A-Za-z0-9+/=]+)$/u.exec(url ?? "");
  const data = match?.[1];
  if (!data) return undefined;
  return { type: "image", mimeType: mime, data };
}

/**
 * rawInput 截断：序列化后超上限 → 可解析的占位对象（保持 JSON 可解析，不塞半截
 * 文本；一次写入大文件的工具调用输入可达数 MB，原样透传会撑大单条通知）。
 */
function boundedRawInput(input: unknown): unknown {
  if (input === undefined || input === null) return input;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(input);
  } catch {
    return { truncated: true }; // 循环引用等序列化失败：只报截断事实
  }
  if (serialized === undefined || serialized.length <= REPLAY_TEXT_MAX_CHARS) return input;
  return { truncated: true, originalChars: serialized.length };
}

/**
 * 回放用的 tool part → 一条 tool_call（终态再补一条 tool_call_update）。与实时
 * 路径的对应关系（session-events.ts reduceToolUpdated）：kind 共用 acpToolKind；
 * title 的回落链改为 state.title ?? tool ?? toolCallId（实时路径优先事件
 * description，回放里没有）；rawInput 序列化截断（见 boundedRawInput）、rawOutput
 * 取 output/error 字符串截断——超大历史不得打爆 wire。toolCallId 用历史调用 ID
 * （part.callId）；历史里同一 ID 重复或为空时退化 `${messageId}:${partIndex}`，
 * 保证唯一且稳定。
 * name / locations / diff 与实时路径共用 tool-call-enrichment 的纯函数：快照的
 * tool part 字段名与 wire 不同（工具名是 `part.tool`、输入在 `part.state.input`），
 * 这里显式取出来再交给纯函数，不把 part 整体当 wire payload 用。
 * cwd 以**所属消息**的 `info.path.cwd` 为准：历史快照为每条 assistant 消息都记了
 * 当轮执行 cwd（core 的 Bash 成功后会把会话 cwd 改到 cd 的目录，逐消息记录因此
 * 比会话级 cwd 更准）；缺省回退会话级 cwd。
 */
function toolPartUpdates(
  part: Record<string, unknown>,
  messageId: string,
  partIndex: number,
  seenToolCallIds: Set<string>,
  messageCwd: string | undefined,
  sessionCwd: string | undefined,
): Array<Record<string, unknown>> {
  const cwd = messageCwd ?? sessionCwd;
  const historyCallId = optionalString(part.callId);
  const toolCallId =
    historyCallId && !seenToolCallIds.has(historyCallId)
      ? historyCallId
      : `${messageId}:${partIndex}`;
  seenToolCallIds.add(toolCallId);
  const toolName = optionalString(part.tool);
  const kind: ToolKind = acpToolKind(toolName);
  const title = optionalString(asRecord(part.state)?.title) ?? toolName ?? toolCallId;
  const status = optionalString(asRecord(part.state)?.status);
  const input = asRecord(part.state)?.input;
  const rawOutput =
    status === "error"
      ? optionalString(asRecord(part.state)?.error)
      : status === "completed"
        ? optionalString(asRecord(part.state)?.output)
        : undefined;
  const locations = inferToolLocations(toolName, input, cwd);
  // 回放是单条通知体积受限的路径（同文件 boundedRawInput 超 REPLAY_TEXT_MAX_CHARS
  // 就把 rawInput 换成占位对象）：diff 也按回放上限截断，否则一次 200KB 的 Write
  // 会让单条 tool_call 撑到 64KiB 以上、多文件 ApplyPatch 进一步翻倍。
  // 注意口径：REPLAY_TEXT_MAX_CHARS 是字符数、maxBytes 是 UTF-8 字节数——取更严的
  // 字节口径（多字节字符下字符上限会更宽松，这里按字节收口）。
  const diff = buildToolDiffContent(toolName, input, {
    cwd,
    maxBytes: REPLAY_TEXT_MAX_CHARS,
  });

  const call: Record<string, unknown> = {
    sessionUpdate: "tool_call",
    toolCallId,
    title,
    ...(toolName ? { name: toolName } : {}),
    kind,
    // 历史快照没有中间态：终态直接落 completed/failed，其余（pending/running）
    // 一律 in_progress。
    status: status === "completed" ? "completed" : status === "error" ? "failed" : "in_progress",
    ...(input !== undefined ? { rawInput: boundedRawInput(input) } : {}),
    ...(rawOutput !== undefined ? { rawOutput: replayText(rawOutput) } : {}),
    ...(locations.length > 0 ? { locations } : {}),
    ...(diff.length > 0 ? { content: diff } : {}),
  };
  const updates = [call];
  if (status !== "completed" && status !== "error") return updates;

  const outputText = replayText(rawOutput ?? "");
  // `ToolCallUpdate.content` 是「替换」语义：终态 update 的文本 content 必须把
  // 首条 tool_call 的 diff 条目一并带上（放在文本之前），否则客户端看不到改动。
  updates.push({
    sessionUpdate: "tool_call_update",
    toolCallId,
    ...(toolName ? { name: toolName } : {}),
    status: status === "completed" ? "completed" : "failed",
    ...(outputText
      ? {
          content: [...diff, { type: "content", content: { type: "text", text: outputText } }],
        }
      : {}),
  });
  return updates;
}

/**
 * 快照 → 回放 update 列表。映射规则：
 * - 用户 text part（非 ignored；synthetic part 仅在工作流启动轮放行，见下）→
 *   user_message_chunk；
 * - 用户图片附件（file part，data URL 已回填）→ user_message_chunk(image)；
 * - 助手 text / reasoning → agent_message_chunk / agent_thought_chunk；
 * - tool part → tool_call（终态再补 tool_call_update）；
 * - 快照 todos 非空 → 末尾补一条 plan_update（空数组 → plan_removed 清掉客户端
 *   残留的旧计划；键缺失 → 不发），加载后的线程直接有待办状态；
 * - 其余 part（step-start/step-finish/compaction/subagent/patch/timeline/
 *   snapshot/retry/agent/subtask、非图片 file）没有 ACP 对应表达，忽略；
 * - 既无可回放 part 的消息自然不产生输出（空消息跳过）。
 * synthetic 的跳过按 semantics.origin 收紧：`synthetic:true` 且 origin 非
 * "real_user" 的用户消息（工具结果注入等合成输入）整条跳过；中枢工作流启动轮
 * （core control-only-turn.ts persistWorkflowLaunchUserMessage）是 synthetic:true
 * 但 origin:"real_user"——用户真实动作，整条回放（其 text part 同为 synthetic，
 * 也随消息放行）。
 * 逐 part 原子折叠（tool 的 call+update 成对产出）；全部折叠完后若超过
 * REPLAY_MAX_UPDATES，保留最近 N 条、丢弃最早的历史，并把截断 notice 插在第一条
 * 之前（加载后的线程看到的是最近一段对话 + 一条说明）。
 *
 * cwd（可选）是会话工作目录：历史 tool 输入里的相对路径按它转成绝对路径，供
 * locations / diff 使用（ACP 要求绝对路径）；缺省时相对路径的 location 直接不发。
 */
export function buildSessionReplayPlan(
  snapshot: unknown,
  options?: { cwd?: string },
): SessionReplayPlan {
  const cwd = options?.cwd;
  const record = asRecord(snapshot);
  const messages = Array.isArray(record?.messages) ? record.messages : [];
  const produced: Array<Record<string, unknown>> = [];
  const seenToolCallIds = new Set<string>();
  for (const message of messages) {
    const messageRecord = asRecord(message);
    const info = asRecord(messageRecord?.info);
    if (!messageRecord || !info) continue;
    const role = optionalString(info.role);
    if (role !== "user" && role !== "assistant") continue;
    const messageId = optionalString(info.messageId) ?? "";
    // 工作流启动轮：synthetic 但语义上是用户真实动作（origin:"real_user"），必须回放。
    const syntheticRealUser =
      role === "user" &&
      info.synthetic === true &&
      optionalString(asRecord(info.semantics)?.origin) === "real_user";
    if (role === "user" && info.synthetic === true && !syntheticRealUser) continue;
    const parts = Array.isArray(messageRecord.parts) ? messageRecord.parts : [];
    for (let index = 0; index < parts.length; index += 1) {
      const part = asRecord(parts[index]);
      const type = optionalString(part?.type);
      if (!part || !type) continue;
      if (
        type === "text" &&
        part.ignored !== true &&
        (role === "assistant" || part.synthetic !== true || syntheticRealUser)
      ) {
        const chunk = replayText(typeof part.text === "string" ? part.text : "");
        if (chunk) {
          produced.push(
            textChunk(
              role === "user" ? "user_message_chunk" : "agent_message_chunk",
              chunk,
              messageId,
            ),
          );
        }
        continue;
      }
      if (type === "reasoning" && role === "assistant") {
        const chunk = replayText(typeof part.text === "string" ? part.text : "");
        if (chunk) produced.push(textChunk("agent_thought_chunk", chunk, messageId));
        continue;
      }
      if (type === "tool") {
        // 逐消息 cwd：assistant 消息的 info.path.cwd 记的是当轮执行目录。
        const messageCwd = optionalString(asRecord(info.path)?.cwd);
        produced.push(...toolPartUpdates(part, messageId, index, seenToolCallIds, messageCwd, cwd));
        continue;
      }
      if (type === "file" && role === "user") {
        const image = imageDataBlock(part);
        if (image) {
          // messageId 与 content 平级（SDK ContentChunk：{ content, messageId? }）。
          produced.push({
            sessionUpdate: "user_message_chunk",
            content: image,
            ...(messageId ? { messageId } : {}),
          });
        }
      }
    }
  }
  // 计划补回：todos 非空 → plan_update；空数组 → plan_removed；键缺失 → 不发。
  const planUpdate = buildPlanUpdateFromSnapshot(record);
  if (planUpdate) produced.push(planUpdate);
  let updates = produced;
  let truncated = false;
  if (produced.length > REPLAY_MAX_UPDATES) {
    truncated = true;
    let kept = produced.slice(produced.length - REPLAY_MAX_UPDATES);
    // slice 按条截、不感知配对：保留段首条可能是 tool_call_update（对应的
    // tool_call 已被截掉），客户端会收到 id 不存在的更新（Zed 插失败卡片）——
    // 孤儿 update 连带丢掉。
    while (kept.length > 0 && kept[0]?.sessionUpdate === "tool_call_update") {
      kept = kept.slice(1);
    }
    updates = [{ ...REPLAY_TRUNCATED_NOTICE }, ...kept];
  }
  return { updates, truncated };
}
