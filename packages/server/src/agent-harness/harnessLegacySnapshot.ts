/**
 * V4 harness 快照 → 旧协议最小合法快照（ZCodeSessionStateSnapshot）的映射。
 *
 * 目的（阶段 2a R7）：真实 UI 经 task adapter 打开会话时调 readSession/resumeSession，
 * 它们的返回类型是旧协议的 strict schema——harness 会话没有旧协议运行时，这里从 V4
 * 权威快照映射出「能过 schema 的最小合法值」，不伪造对话内容（messages 恒空）。
 *
 * 映射依据（zcodeSessionStateSnapshotSchema 为 strict，字段以 schema 为准）：
 * - session.createdAt/updatedAt：runtime 侧的会话 meta 时间与最近提交时间（args.times，
 *   同一来源）——不再用首/末行时间戳与 Date.now() 兜底（旧实现「空会话每次读取时间
 *   漂移」的修复，fork）。times 缺席时保留旧行为（兼容旧调用方）。
 * - session.harness：快照 config.harness 透传，但剥掉 commands（旧协议 harness schema
 *   是 strict、只认 id/name；commands 是 V4 特有的 `/` 面板扩展，legacy 消费方不需要）。
 * - status：V4 control.phase → 旧协议六值枚举；running 且有待交互 = waiting。
 * - mode：V4 config.mode 是 ACP 模式 id（开放 string），命中旧枚举才透传，否则
 *   兜底 "build"（旧枚举成员）。
 * - settings.model.current：V4 快照没有结构化模型选择（config.model 是 harness 的当前模型名，
 *   不是 {providerId, modelId} 形状）→ 省略，不伪造 ModelSelection（消费方
 *   getTaskModelSelection 对 null 有容忍）。
 * - projection.lastError：V4 control.lastError（source/code/message）同名映射。
 */
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  resolveWorkspaceKey,
  zcodeSessionModeSchema,
  ZCODE_PROTOCOL_NAME,
  ZCODE_PROTOCOL_VERSION,
  type ZCodeSessionStateSnapshot,
} from "@zcode/shared";

/** 旧协议 session.status / projection.status 的类型（同 schema，直接从快照形状派生）。 */
type LegacySessionStatus = ZCodeSessionStateSnapshot["session"]["status"];
type LegacySessionMode = ZCodeSessionStateSnapshot["session"]["mode"];

/** 旧协议 status 枚举中 harness phase 的合法落点；waiting 只在 running + 待交互时取。 */
function legacyStatusOf(snapshot: ConversationSnapshot): LegacySessionStatus {
  switch (snapshot.control.phase) {
    case "draft":
    case "prewarming":
      return "idle";
    case "running":
      return snapshot.pendingInteractions.length > 0 ? "waiting" : "running";
    case "completedSuccess":
    case "completedInterrupted":
      return "completed";
    case "error":
      return "error";
  }
}

function legacyModeOf(snapshot: ConversationSnapshot): LegacySessionMode {
  const parsed = zcodeSessionModeSchema.safeParse(snapshot.config.mode);
  return parsed.success ? parsed.data : "build";
}

export interface HarnessLegacySnapshotArgs {
  snapshot: ConversationSnapshot;
  workspace: { workspacePath: string; workspaceIdentity?: string };
  /**
   * 会话时间（fork：与 runtime 的会话 meta/最近提交时间同一来源）。缺席时退回
   * 旧行为（行时间戳 / 当下时间）——只有修复前的调用方才走该分支。
   */
  times?: { createdAt: number; updatedAt: number };
}

export function buildHarnessLegacySnapshot(
  args: HarnessLegacySnapshotArgs,
): ZCodeSessionStateSnapshot {
  const { snapshot, workspace } = args;
  const status = legacyStatusOf(snapshot);
  const mode = legacyModeOf(snapshot);
  const firstRow = snapshot.rows.window[0];
  const lastRow = snapshot.rows.window.at(-1);
  const now = Date.now();
  const createdAt = args.times?.createdAt ?? firstRow?.createdAt ?? now;
  const updatedAt = args.times?.updatedAt ?? lastRow?.createdAt ?? createdAt;
  const usage = snapshot.usage.cumulative;
  const lastError = snapshot.control.lastError;
  const harness = snapshot.config.harness;
  // strict schema 只认 id/name：config.harness.commands（V4 的 `/` 面板数据）不透传。
  const legacyHarness =
    harness === undefined
      ? undefined
      : { id: harness.id, ...(harness.name !== undefined ? { name: harness.name } : {}) };
  return {
    protocol: { name: ZCODE_PROTOCOL_NAME, version: ZCODE_PROTOCOL_VERSION },
    session: {
      sessionId: snapshot.sessionId,
      workspace: {
        workspacePath: workspace.workspacePath,
        workspaceKey: resolveWorkspaceKey(workspace),
      },
      sessionKind: "interactive",
      title: snapshot.meta.title,
      titleSource: snapshot.meta.titleSource,
      mode,
      status,
      ...(legacyHarness !== undefined ? { harness: legacyHarness } : {}),
      createdAt,
      updatedAt,
    },
    settings: {
      model: { available: [] },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: mode },
    },
    projection: {
      sessionId: snapshot.sessionId,
      status,
      mode,
      turnCount: snapshot.rows.window.filter((row) => row.kind === "turnHeader").length,
      totalTokenCount:
        usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
      contextUsed: snapshot.usage.contextWindow?.usedTokens ?? 0,
      contextWindow: snapshot.usage.contextWindow?.maxTokens ?? 0,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
      ...(lastError !== null
        ? {
            lastError: {
              type: lastError.source,
              ...(lastError.code !== "" ? { code: lastError.code } : {}),
              message: lastError.message,
            },
          }
        : {}),
    },
    runtime: {
      eventSeq: snapshot.seq,
      stateRevision: snapshot.revision,
      pendingRequestIds: [],
    },
    messages: [],
  };
}
