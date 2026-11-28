/**
 * 冷恢复重放（投影的「重放索引维护」职责）。
 *
 * 逐条 applyConversationDelta（H1：row.upserted 与 row.appended 同样驱动索引——重放
 * 完整一轮后 openTurn/openStream 必须清空，否则 sendText 被 turnInProgress 误拒、
 * 迟到 chunk 落进 complete 行）；不进待取队列、不触发 onCommit（重放没有订阅者）。
 * 损坏 delta 跳过继续重放：停在损坏点会让之后全部历史永久读不回。
 */
import type { ConversationDelta } from "@zcode/shared/zcode-protocol-v4";
import { applyConversationDelta, conversationDeltaSchema } from "@zcode/shared/zcode-protocol-v4";
import type { ProjectionContext } from "./projectionContext.js";

export interface ReplayProjection {
  importDeltas(deltas: readonly ConversationDelta[]): void;
}

export function createReplayProjection(ctx: ProjectionContext): ReplayProjection {
  return {
    importDeltas(deltas): void {
      for (const delta of deltas) {
        const parsed = conversationDeltaSchema.safeParse(delta);
        if (!parsed.success) {
          ctx.log(`replay skipped an invalid delta: ${parsed.error.message}`);
          continue;
        }
        const applied = applyConversationDelta(ctx.snapshot, delta);
        applied.seq = ctx.snapshot.seq + 1;
        if (delta.op === "state.updated" && typeof delta.patch.revision === "number") {
          applied.revision = delta.patch.revision;
        }
        ctx.snapshot = applied;
        // 重建投影内部索引（不含待取队列、不触发 onCommit——重放没有订阅者）。
        if (delta.op === "row.appended") {
          if (delta.row.rowId >= ctx.nextRowId) ctx.nextRowId = delta.row.rowId + 1;
          if (delta.row.kind === "toolCall") {
            ctx.toolCallRows.set(delta.row.toolCallId, delta.row.rowId);
          }
          if (delta.row.kind === "turnHeader" && delta.row.state === "running") {
            ctx.openTurn = { turnId: delta.row.turnId, headerRowId: delta.row.rowId };
          }
          if (
            (delta.row.kind === "assistantText" || delta.row.kind === "reasoning") &&
            delta.row.state === "streaming"
          ) {
            ctx.openStream = { rowId: delta.row.rowId, kind: delta.row.kind };
          }
          continue;
        }
        if (delta.op === "row.upserted") {
          if (delta.row.rowId >= ctx.nextRowId) ctx.nextRowId = delta.row.rowId + 1;
          if (delta.row.kind === "toolCall") {
            ctx.toolCallRows.set(delta.row.toolCallId, delta.row.rowId);
          }
          if (delta.row.kind === "turnHeader") {
            if (
              ctx.openTurn !== null &&
              ctx.openTurn.headerRowId === delta.row.rowId &&
              delta.row.state !== "running"
            ) {
              ctx.openTurn = null;
            }
          }
          if (
            ctx.openStream !== null &&
            ctx.openStream.rowId === delta.row.rowId &&
            (delta.row.kind === "assistantText" || delta.row.kind === "reasoning") &&
            delta.row.state !== "streaming"
          ) {
            ctx.openStream = null;
          }
        }
      }
      // 冷恢复回填 ctx.modelName：setModelName 写下的 config.model 已随 state.updated
      // 重放进快照，但重放不经过 setModelName（ctx.modelName 恒为 null）——不回填的话
      // 冷恢复后新回复行会缺 model 字段。快照仍是工厂占位值（旧文件没有 model delta）
      // 时不动，让 loadPersisted 的 meta.model 兜底照常生效。
      if (ctx.snapshot.config.model !== "harness") {
        ctx.modelName = ctx.snapshot.config.model;
      }
    },
  };
}
