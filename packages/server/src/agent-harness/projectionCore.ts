/**
 * 投影的核心提交与行操作（所有子模块共享的基础能力）。
 *
 * commit 是权威状态的唯一出口：先过 conversationDeltaSchema（非法 delta 抛错，绝不
 * 外发），再 applyConversationDelta（协议语义的规范纯函数），然后 seq 自增并挂进待取
 * 队列。快照只能经 delta 演化，保证「实时快照 == 工厂快照 + 重放 delta」（sessionStore
 * 的重放一致性依赖它）。
 */
import type { ToolCallContent, ToolCallStatus } from "@agentclientprotocol/sdk";
import type {
  ConversationDelta,
  ConversationRow,
  StatePatch,
  ToolCallRow,
  WireConversationRow,
} from "@zcode/shared/zcode-protocol-v4";
import { applyConversationDelta, conversationDeltaSchema } from "@zcode/shared/zcode-protocol-v4";
import type { OpenStreamRow, ProjectionContext } from "./projectionContext.js";

const LOG_PREFIX = "[zcode-server:agent-harness]";
/** toolCall inputText 上界：超过截断并加标记，防止 rawInput 失控撑爆快照。 */
const INPUT_TEXT_MAX_CHARS = 16 * 1024;

/** JSON 序列化 input 并做有界截断。 */
export function boundedJson(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "null";
  } catch {
    text = String(value);
  }
  if (text.length > INPUT_TEXT_MAX_CHARS) {
    return `${text.slice(0, INPUT_TEXT_MAX_CHARS)}…[truncated ${text.length} chars]`;
  }
  return text;
}

/** 日志截断：harness 给什么就打什么会刷屏，字符串截到 maxChars（默认 64）再打。 */
export function clipForLog(value: unknown, maxChars = 64): string {
  const text = typeof value === "string" ? value : String(value);
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** 提取 ToolCallContent 中 type=content/text 的文本（循环内窄化联合）。 */
export function textOfToolCallContent(content: ToolCallContent[] | null | undefined): string {
  const texts: string[] = [];
  for (const part of content ?? []) {
    // 非对象元素（harness 坏数组，如 [null]）跳过：读 .type 会抛
    // Cannot read properties of null。
    if (typeof part !== "object" || part === null) continue;
    if (part.type !== "content") continue;
    if (part.content.type !== "text") continue;
    texts.push(part.content.text);
  }
  return texts.join("");
}

export function rawOutputToText(rawOutput: unknown): string {
  if (typeof rawOutput === "string") return rawOutput;
  try {
    return JSON.stringify(rawOutput) ?? "null";
  } catch {
    return String(rawOutput);
  }
}

/** ACP ToolCallStatus → V4 toolCall row status。 */
export function mapToolStatus(status: ToolCallStatus | null | undefined): ToolCallRow["status"] {
  switch (status) {
    case "completed":
      return "success";
    case "failed":
      return "error";
    // pending / in_progress / null 都算运行中；pendingApproval 只由权限交互设置。
    default:
      return "running";
  }
}

export function isTerminalToolStatus(status: ToolCallStatus | null | undefined): boolean {
  return status === "completed" || status === "failed";
}

export function isTerminalRowStatus(status: ToolCallRow["status"]): boolean {
  return status === "success" || status === "error" || status === "cancelled";
}

/** 工具名：程序化 name 优先，title 兜底（M6）。 */
export function toolDisplayName(
  update: { name?: string | null; title?: string | null },
  fallback: string,
): string {
  return update.name ?? update.title ?? fallback;
}

export interface ProjectionCore {
  commit(delta: ConversationDelta): void;
  commitState(patch: Omit<StatePatch, "revision">): void;
  appendRow(row: WireConversationRow): void;
  findRow(rowId: number): ConversationRow | undefined;
  findToolCallRow(rowId: number): ToolCallRow | undefined;
  rowBase(turnId: string): { turnId: string; createdAt: number; createdAtSeq: number };
  upsertToolCallRow(row: ToolCallRow): void;
  closeOpenStreamRow(): void;
  ensureStreamRow(kind: "assistantText" | "reasoning"): number;
  applyTextChunk(kind: "assistantText" | "reasoning", text: string): void;
}

export function createProjectionCore(ctx: ProjectionContext): ProjectionCore {
  function commit(delta: ConversationDelta): void {
    const parsed = conversationDeltaSchema.safeParse(delta);
    if (!parsed.success) {
      // zod 的 message 是多行 JSON：截到 300 字符（log 与抛错的 message 用同一段，
      // 防每次命中连打两条长日志）。
      const reason = clipForLog(parsed.error.message, 300);
      ctx.log(`invalid delta rejected: ${reason}`);
      throw new Error(`${LOG_PREFIX} invalid delta: ${reason}`);
    }
    // 权威状态只经 applyConversationDelta 演化（协议语义的规范实现）。
    const applied = applyConversationDelta(ctx.snapshot, delta);
    // seq/revision 不在 delta 里，投影自管：每条 delta 一格 seq；patch.revision 是绝对值。
    applied.seq = ctx.snapshot.seq + 1;
    if (delta.op === "state.updated" && typeof delta.patch.revision === "number") {
      applied.revision = delta.patch.revision;
    }
    ctx.snapshot = applied;
    ctx.pendingDeltas.push(delta);
    ctx.emit([delta]);
  }

  function commitState(patch: Omit<StatePatch, "revision">): void {
    const revision = ctx.snapshot.revision + 1;
    commit({ op: "state.updated", patch: { ...patch, revision } });
  }

  function appendRow(row: WireConversationRow): void {
    commit({ op: "row.appended", row });
    if (row.rowId >= ctx.nextRowId) ctx.nextRowId = row.rowId + 1;
  }

  function findRow(rowId: number): ConversationRow | undefined {
    // 从尾部线性查找（目标行几乎总在尾部）；server lib=ES2022 无 Array.findLast。
    for (let index = ctx.snapshot.rows.window.length - 1; index >= 0; index -= 1) {
      const row: ConversationRow | undefined = ctx.snapshot.rows.window[index];
      if (row !== undefined && row.rowId === rowId) return row;
    }
    return undefined;
  }

  function findToolCallRow(rowId: number): ToolCallRow | undefined {
    const row = findRow(rowId);
    return row !== undefined && row.kind === "toolCall" ? row : undefined;
  }

  function rowBase(turnId: string) {
    return { turnId, createdAt: ctx.now(), createdAtSeq: ctx.snapshot.seq };
  }

  function upsertToolCallRow(row: ToolCallRow): void {
    commit({ op: "row.upserted", row });
  }

  /** 关闭当前打开的流式行（streaming → complete，整行 upsert）。 */
  function closeOpenStreamRow(): void {
    if (!ctx.openStream) return;
    const row = findRow(ctx.openStream.rowId);
    ctx.openStream = null;
    if (row === undefined || (row.kind !== "assistantText" && row.kind !== "reasoning")) return;
    commit({ op: "row.upserted", row: { ...row, state: "complete" } });
  }

  /** 若当前打开的流式行类型一致则复用，否则关闭旧行并新开一行。 */
  function ensureStreamRow(kind: "assistantText" | "reasoning"): number {
    if (ctx.openStream !== null && ctx.openStream.kind === kind) {
      return ctx.openStream.rowId;
    }
    closeOpenStreamRow();
    if (ctx.openTurn === null) return -1;
    const rowId = ctx.nextRowId++;
    if (kind === "assistantText") {
      appendRow({
        kind: "assistantText",
        rowId,
        ...rowBase(ctx.openTurn.turnId),
        text: "",
        state: "streaming",
        ...(ctx.modelName !== null ? { model: ctx.modelName } : {}),
      });
    } else {
      appendRow({
        kind: "reasoning",
        rowId,
        ...rowBase(ctx.openTurn.turnId),
        text: "",
        state: "streaming",
      });
    }
    ctx.openStream = { rowId, kind } satisfies OpenStreamRow;
    return rowId;
  }

  function applyTextChunk(kind: "assistantText" | "reasoning", text: string): void {
    if (text === "") return;
    const rowId = ensureStreamRow(kind);
    if (rowId === -1) return;
    commit({ op: "row.delta", rowId, path: "text", append: text });
  }

  return {
    commit,
    commitState,
    appendRow,
    findRow,
    findToolCallRow,
    rowBase,
    upsertToolCallRow,
    closeOpenStreamRow,
    ensureStreamRow,
    applyTextChunk,
  };
}
