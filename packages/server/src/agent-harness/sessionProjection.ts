/**
 * 每个会话一份的权威 V4 状态投影 + ACP `session/update` → V4 delta 映射（组装层）。
 *
 * 职责拆分（本文件只剩 turn/control 状态迁移与子模块组装）：
 * - projectionContext.ts：共享可变状态的唯一收口（显式传递，无模块级可变全局）；
 * - projectionCore.ts：commit/commitState 与行级基础操作；
 * - acpUpdateProjection.ts：ACP update → 行/状态的「内容」映射；
 * - interactionProjection.ts：权限与用户输入交互；
 * - replayProjection.ts：冷恢复重放的索引维护。
 *
 * commit 语义（在 projectionCore）：先过 conversationDeltaSchema（非法 delta 抛错），
 * 再 applyConversationDelta，seq 自增挂队列；快照只能经 delta 演化，保证
 * 「实时快照 == 工厂快照 + 重放 delta」（sessionStore 依赖）。
 *
 * running 期 inputRouting 用 reject（ConversationComposer.tsx:1459 只对 reject 禁用
 * 发送按钮），turn 结束恢复 startNow；enqueue/guide 会让 UI 显示可发送按钮而处理器
 * 拒绝一切 running 期发送，语义不一致。
 */
import { randomUUID } from "node:crypto";
import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { ConversationDelta } from "@zcode/shared/zcode-protocol-v4";
import { createAcpUpdateProjection } from "./acpUpdateProjection.js";
import { applyPlanUpdateToProjection } from "./harnessPlan.js";
import {
  applyConfigOptionsToProjection,
  normalizeHarnessModes,
  sameHarnessConfigOptions,
} from "./harnessOptions.js";
import { createInteractionProjection } from "./interactionProjection.js";
import type { ClosedInteraction } from "./sessionProjectionTypes.js";
import { createProjectionContext, type ProjectionContext } from "./projectionContext.js";
import { createProjectionCore } from "./projectionCore.js";
import { createReplayProjection } from "./replayProjection.js";
import type {
  HarnessElicitationAnswer,
  HarnessPermissionInteractionArgs,
  HarnessSessionProjection,
  HarnessSessionProjectionDeps,
} from "./sessionProjectionTypes.js";
import { HARNESS_UNSUPPORTED_AVAILABILITY } from "./snapshotFactory.js";

/** running 期的输入路由：reject 让 composer 明确显示不可发送（含 reasonCode）。 */
const RUNNING_INPUT_ROUTING = {
  mode: "reject" as const,
  reasonCode: "fault.command.turnInProgress",
} as const;

export type {
  HarnessElicitationAnswer,
  HarnessPermissionInteractionArgs,
  HarnessProjectionCallbacks,
  HarnessSessionProjection,
  HarnessSessionProjectionDeps,
} from "./sessionProjectionTypes.js";
export type { ClosedInteraction } from "./sessionProjectionTypes.js";

export function createHarnessSessionProjection(
  deps: HarnessSessionProjectionDeps,
): HarnessSessionProjection {
  const ctx: ProjectionContext = createProjectionContext(deps);
  const core = createProjectionCore(ctx);
  const acpUpdate = createAcpUpdateProjection(ctx, core);
  const interactions = createInteractionProjection(ctx, core);
  const replay = createReplayProjection(ctx);

  /** turn 终态的 control（M3：endTurn 恢复 startNow 让 composer 恢复可发送）。 */
  function endTurnControl(args: {
    stopReason?: StopReason;
    error?: { code: string; message: string };
  }): void {
    if (args.error !== undefined) {
      core.commitState({
        control: {
          phase: "error",
          sessionEnded: false,
          canStop: false,
          stopState: "idle",
          stopTargetKind: "assistant",
          activeWorks: [],
          lastError: {
            code: args.error.code,
            message: args.error.message,
            recoverable: true,
            at: ctx.now(),
            source: "runtime",
          },
          apiRetry: null,
        },
        // turn 结束恢复可发送（reject 只表达 running 期）。
        inputRouting: { mode: "startNow" },
      });
      return;
    }
    // sessionEnded = phase ∈ completed*（snapshot.ts 的派生值约定）；error 相位不算结束。
    const sessionEnded = args.stopReason !== undefined;
    const informationalError =
      args.stopReason === "max_tokens"
        ? {
            code: "harness.maxTokens",
            message: "harness stopped the turn: context window limit reached",
            recoverable: true,
            at: ctx.now(),
            source: "runtime" as const,
          }
        : args.stopReason === "refusal"
          ? {
              code: "harness.refusal",
              message: "harness stopped the turn: model refused",
              recoverable: true,
              at: ctx.now(),
              source: "runtime" as const,
            }
          : null;
    core.commitState({
      control: {
        phase: args.stopReason === "cancelled" ? "completedInterrupted" : "completedSuccess",
        sessionEnded,
        canStop: false,
        stopState: "idle",
        stopTargetKind: "assistant",
        activeWorks: [],
        lastError: informationalError,
        apiRetry: null,
      },
      inputRouting: { mode: "startNow" },
    });
  }

  return {
    sessionId: ctx.sessionId,
    getSnapshot: () => ctx.snapshot,
    takeDeltas(): ConversationDelta[] {
      const taken = ctx.pendingDeltas.slice();
      ctx.pendingDeltas.length = 0;
      return taken;
    },
    nextSeq: () => ctx.snapshot.seq,
    getRevision: () => ctx.snapshot.revision,
    isTurnRunning: () => ctx.openTurn !== null,

    beginTurn({ text, commandId, clientId, inputOrigin }): void {
      if (ctx.openTurn !== null) {
        ctx.log(`beginTurn while a turn is already running; ignoring commandId=${commandId}`);
        return;
      }
      const turnId = randomUUID();
      const headerRowId = ctx.nextRowId++;
      core.appendRow({
        kind: "turnHeader",
        rowId: headerRowId,
        ...core.rowBase(turnId),
        origin: "userInput",
        executionKind: "agent",
        state: "running",
        sourceCommandId: commandId,
        startedAt: ctx.now(),
      });
      core.appendRow({
        kind: "userInput",
        rowId: ctx.nextRowId++,
        ...core.rowBase(turnId),
        text,
        origin: "realUser",
        sourceCommandId: commandId,
        clientId,
        ...(inputOrigin !== undefined ? { inputOrigin } : {}),
      });
      ctx.openTurn = { turnId, headerRowId };
      core.commitState({
        control: {
          phase: "running",
          sessionEnded: false,
          canStop: true,
          stopState: "stoppable",
          // 主轮次的 stop 目标是 assistant 本身。
          stopTargetKind: "assistant",
          activeWorks: [{ kind: "primaryTurn", startedAt: ctx.now(), sourceCommandId: commandId }],
          lastError: null,
          apiRetry: null,
        },
        inputRouting: RUNNING_INPUT_ROUTING,
        availability: HARNESS_UNSUPPORTED_AVAILABILITY,
      });
    },

    endTurn(args): ClosedInteraction[] {
      if (ctx.openTurn === null) {
        ctx.debugLog("endTurn without an open turn ignored");
        return [];
      }
      core.closeOpenStreamRow();
      const interrupted = args.error !== undefined || args.stopReason === "cancelled";
      // M2：error / cancelled 结束时，未走到终态的工具行一律 cancelled 并清审批挂链；
      // end_turn 的非终态行维持原规格的 success 收尾。
      for (const [toolCallId, rowId] of ctx.toolCallRows) {
        const row = core.findToolCallRow(rowId);
        if (row === undefined) {
          ctx.toolCallRows.delete(toolCallId);
          continue;
        }
        if (
          row.status === "running" ||
          row.status === "inputStreaming" ||
          row.status === "pendingApproval"
        ) {
          const { approvalInteractionId: _drop, ...rest } = row;
          void _drop;
          core.upsertToolCallRow({
            ...rest,
            status: interrupted ? "cancelled" : "success",
            endedAt: ctx.now(),
          });
        }
      }
      // M2：残留交互全部关闭；responder 的代答由调用方按返回值执行。
      const closedInteractions: ClosedInteraction[] = ctx.snapshot.pendingInteractions.map(
        (interaction) => ({
          interactionId: interaction.interactionId,
          kind: interaction.kind === "userInput" ? ("userInput" as const) : ("permission" as const),
        }),
      );
      if (closedInteractions.length > 0) {
        ctx.permissionOriginalStatus.clear();
        core.commitState({ pendingInteractions: [] });
      }
      const header = ctx.openTurn.headerRowId;
      const headerRow = core.findRow(header);
      if (headerRow !== undefined && headerRow.kind === "turnHeader") {
        core.commit({
          op: "row.upserted",
          row: {
            ...headerRow,
            state:
              args.error !== undefined
                ? "failed"
                : args.stopReason === "cancelled"
                  ? "completedInterrupted"
                  : "completedSuccess",
            endedAt: ctx.now(),
          },
        });
      }
      ctx.openTurn = null;
      endTurnControl(args);
      return closedInteractions;
    },

    markStopping(): void {
      if (ctx.openTurn === null) return;
      core.commitState({
        control: {
          ...ctx.snapshot.control,
          canStop: false,
          stopState: "stopping",
        },
      });
    },

    applyAcpUpdate(update: SessionUpdate): void {
      acpUpdate.applyAcpUpdate(update);
    },
    applyPlanUpdate(update: SessionUpdate): void {
      applyPlanUpdateToProjection(ctx, (patch) => core.commitState(patch), update);
    },

    setModelName(name: string): void {
      // 幂等守卫：内存值与快照都已是目标值时不再提交（否则重复调用每次都追加一条
      // config 不变的 state.updated 并落盘，冷加载链路会把任务行 updatedAt 推成「上次
      // 打开时间」）。回复行上的 model 与快照 config.model 一起更新：后者是「当前模型」，
      // 此前只记在内存里，快照里一直是工厂快照的占位值（config.model 恒为 "harness"）。
      if (ctx.modelName === name && ctx.snapshot.config.model === name) return;
      ctx.modelName = name;
      core.commitState({ config: { ...ctx.snapshot.config, model: name } });
      ctx.onModelNameChanged(name);
    },
    setHarness(harness): void {
      core.commitState({ config: { ...ctx.snapshot.config, harness } });
    },
    setHarnessOptions(options, modesInput): void {
      // 选项目录/模式目录写进快照 config.harness（幂等：目录与模式都相同不提交）。
      // modesInput 是宽输入（ACP SessionModeState / meta.modes），内部归一化。
      const harness = ctx.snapshot.config.harness;
      if (harness === undefined) return;
      const modes = normalizeHarnessModes(modesInput);
      const modesChanged =
        modes !== undefined && harness.modes?.currentModeId !== modes.currentModeId;
      // 空目录视为「不动 options」：本方法的服务方是创建/冷加载的目录初值补写，空数组
      // 只可能来自「无目录」而不是「清空意图」——否则 modes 缺键补写时会把重放出来的
      // 目录清空。清空目录的语义只走共享应用路径 applyConfigOptionsToProjection。
      // 副作用（可接受）：session/load 返回 configOptions: [] 时快照保留旧目录，与
      // harness 省略该键的既有行为一致。
      const optionsChanged =
        options.length > 0 && !sameHarnessConfigOptions(harness.options ?? [], [...options]);
      if (!modesChanged && !optionsChanged) return;
      core.commitState({
        config: {
          ...ctx.snapshot.config,
          harness: {
            ...harness,
            ...(optionsChanged ? { options: [...options] } : {}),
            ...(modesChanged && modes !== undefined ? { modes } : {}),
          },
        },
      });
    },
    applyHarnessConfigOptions(options): void {
      // 共享路径：去重 → config 键提交（options + model）→ ctx.modelName/onModelNameChanged/
      // onConfigOptionsChanged（runtime 同步 record.meta.configOptions）。
      applyConfigOptionsToProjection(ctx, (patch) => core.commitState(patch), [...options]);
    },
    applyLocalHarnessOptionValue(configId, value): void {
      // set_config_option 响应不带目录时的本地兜底：只更新该选项的 currentValue；
      // category=model 时同步模型名（config.model + ctx.modelName + 回调）。
      const harness = ctx.snapshot.config.harness;
      if (harness === undefined) return;
      const options = harness.options ?? [];
      const index = options.findIndex((option) => option.id === configId);
      if (index < 0) return;
      const target = options[index]!;
      if (target.currentValue === value) return;
      const nextOptions = options.map((option, i) =>
        i === index ? { ...option, currentValue: value } : option,
      );
      const isModel = target.category === "model" && typeof value === "string";
      core.commitState({
        config: {
          ...ctx.snapshot.config,
          harness: { ...harness, options: nextOptions },
          ...(isModel ? { model: value } : {}),
        },
      });
      if (isModel) {
        ctx.modelName = value;
        ctx.onModelNameChanged(value);
      }
      ctx.onConfigOptionsChanged(nextOptions);
    },
    setHarnessCurrentMode(modeId: string): void {
      const harness = ctx.snapshot.config.harness;
      const modes = harness?.modes;
      if (harness === undefined || modes === undefined || modes.currentModeId === modeId) return;
      core.commitState({
        config: {
          ...ctx.snapshot.config,
          harness: { ...harness, modes: { ...modes, currentModeId: modeId } },
        },
      });
    },
    setMode(modeId: string): void {
      core.commitState({ config: { ...ctx.snapshot.config, mode: modeId } });
    },
    setFollowupMode(mode: "queue" | "guide"): void {
      core.commitState({ config: { ...ctx.snapshot.config, followupMode: mode } });
    },
    renameSession(title: string): void {
      core.commitState({ meta: { title, titleSource: "custom" } });
    },

    openPermissionInteraction(args: HarnessPermissionInteractionArgs): number | null {
      return interactions.openPermissionInteraction(args);
    },

    closeInteraction(interactionId: string): void {
      interactions.closeInteraction(interactionId);
    },

    openUserInputInteraction(args: {
      interactionId: string;
      request: { message: string; requestedSchema?: unknown };
    }): void {
      interactions.openUserInputInteraction(args);
    },

    answerToAcpElicitation(interactionId: string, answer: HarnessElicitationAnswer) {
      return interactions.answerToAcpElicitation(interactionId, answer);
    },

    importDeltas(deltas: readonly ConversationDelta[]): void {
      replay.importDeltas(deltas);
    },
  } satisfies HarnessSessionProjection;
}
