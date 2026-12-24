/**
 * 阻塞交互（权限 / 用户输入）的投影（投影的「交互」职责）。
 *
 * H3：V4 交互应答折回 ACP elicitation 时按 UI 的 buildElicitationResponseContent
 * 形状读取（answers[question] / answer_<i> / 单题 answer）；
 * H4：空表单也给 accept/decline 两个选项，避免全屏模态无按钮可点。
 */
import type { CreateElicitationResponse } from "@agentclientprotocol/sdk";
import type { ProjectionContext } from "./projectionContext.js";
import {
  createProjectionCore,
  isTerminalRowStatus,
  type ProjectionCore,
} from "./projectionCore.js";
import {
  acpPermissionOptionsToV4,
  foldAnswersToAcpContent,
  mapElicitationForm,
} from "./mapping.js";
import type {
  HarnessElicitationAnswer,
  HarnessPermissionInteractionArgs,
} from "./sessionProjectionTypes.js";

export interface InteractionProjection {
  openPermissionInteraction(args: HarnessPermissionInteractionArgs): number | null;
  closeInteraction(interactionId: string): void;
  openUserInputInteraction(args: {
    interactionId: string;
    request: { message: string; requestedSchema?: unknown };
  }): void;
  answerToAcpElicitation(
    interactionId: string,
    answer: HarnessElicitationAnswer,
  ): CreateElicitationResponse;
}

export function createInteractionProjection(
  ctx: ProjectionContext,
  core: ProjectionCore = createProjectionCore(ctx),
): InteractionProjection {
  const { commitState, findToolCallRow, upsertToolCallRow } = core;

  return {
    openPermissionInteraction({ interactionId, toolCall, options }): number | null {
      const rowId = ctx.toolCallRows.get(toolCall.toolCallId) ?? null;
      const row = rowId !== null ? findToolCallRow(rowId) : undefined;
      if (row !== undefined) {
        ctx.permissionOriginalStatus.set(interactionId, row.status);
        upsertToolCallRow({
          ...row,
          status: "pendingApproval",
          approvalInteractionId: interactionId,
        });
      }
      commitState({
        pendingInteractions: [
          ...ctx.snapshot.pendingInteractions,
          {
            interactionId,
            kind: "permission",
            anchorRowId: rowId,
            createdAt: ctx.now(),
            payload: {
              kind: "permission",
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.title ?? toolCall.toolCallId,
              summary: toolCall.title ?? toolCall.toolCallId,
              detail: toolCall.rawInput ?? {},
              options: acpPermissionOptionsToV4(options),
            },
          },
        ],
      });
      return rowId;
    },

    closeInteraction(interactionId: string): void {
      const closing = ctx.snapshot.pendingInteractions.find(
        (interaction) => interaction.interactionId === interactionId,
      );
      if (closing === undefined) {
        ctx.debugLog(`closeInteraction for unknown interaction ignored: ${interactionId}`);
        return;
      }
      commitState({
        pendingInteractions: ctx.snapshot.pendingInteractions.filter(
          (interaction) => interaction.interactionId !== interactionId,
        ),
      });
      const payload = closing.payload;
      if (payload.kind !== "permission") return;
      const rowId = ctx.toolCallRows.get(payload.toolCallId);
      const row = rowId !== undefined ? findToolCallRow(rowId) : undefined;
      if (row === undefined || row.approvalInteractionId !== interactionId) return;
      const originalStatus = ctx.permissionOriginalStatus.get(interactionId);
      ctx.permissionOriginalStatus.delete(interactionId);
      const { approvalInteractionId: _drop, ...rest } = row;
      void _drop;
      // 恢复打开前的状态：终态保持原值（工具在等审批前已完成），否则回 running。
      const restoredStatus =
        originalStatus !== undefined && isTerminalRowStatus(originalStatus)
          ? originalStatus
          : "running";
      upsertToolCallRow({ ...rest, status: restoredStatus });
    },

    openUserInputInteraction({ interactionId, request }): void {
      const { questions, mapping } = mapElicitationForm(request.requestedSchema);
      ctx.elicitationQuestions.set(interactionId, mapping);
      commitState({
        pendingInteractions: [
          ...ctx.snapshot.pendingInteractions,
          {
            interactionId,
            kind: "userInput",
            anchorRowId: null,
            createdAt: ctx.now(),
            payload: {
              kind: "userInput",
              prompt: request.message,
              freeText: false,
              // M4/H4：空表单（无 properties）也必须给可点击选项，否则
              // V4UserInputDialog 不渲染任何按钮/输入框，全屏模态卡死。
              ...(questions.length > 0
                ? { questions }
                : {
                    options: [
                      { optionId: "accept", label: "Continue" },
                      { optionId: "decline", label: "Decline" },
                    ] satisfies Array<{ optionId: string; label: string }>,
                  }),
            },
          },
        ],
      });
    },

    answerToAcpElicitation(interactionId, answer): CreateElicitationResponse {
      if (answer.action === "decline" || answer.action === "cancel") {
        return { action: answer.action };
      }
      // UI 的 buildElicitationResponseContent 提交 answers[question] / answer_<i> /
      // answer（ElicitationDialog.tsx:272-303），按同一形状读取并折回属性键。
      const content = foldAnswersToAcpContent(
        ctx.elicitationQuestions.get(interactionId) ?? [],
        answer.content,
      );
      return { action: "accept", content };
    },
  };
}
