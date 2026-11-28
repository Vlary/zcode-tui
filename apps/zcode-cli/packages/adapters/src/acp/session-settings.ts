import type { AcpBridgeRuntimeContext } from "./bridge-context.js";
import { buildConfigOptions, optionalString, readSnapshotSettings } from "./session-config.js";
import type {
  BridgeModelSelection,
  BridgeSessionSettings,
  BridgeSessionState,
} from "./session-events.js";

// ============================================================
// settings 缓存合并 / usage 窗口 / M0 模型绑定（从 index.ts 按职责拆出，行为不变）
// ============================================================

export interface SessionSettingsOps {
  /**
   * 把 wire 快照/patch 的 settings 合并进会话缓存。真实链路的 setMode/setModel/
   * setThoughtLevel 与 state.updated 的快照带 modelAvailability:"current"
   * （bootstrap session-mapper.ts:236-252）：model.available 只有当前模型 1 项，
   * **绝不能覆盖** new/load 时建立的全量 available（M0 回归点）；thoughtLevel
   * 的 available 在 current profile 下仍是全量档位（session-mapper.ts:264-267），
   * 可用 incoming 覆盖。返回变更信号供通知去重。
   */
  mergeSessionSettingsSnapshot(
    state: BridgeSessionState,
    snapshot: unknown,
  ): { modeChanged: boolean; configChanged: boolean };
  /**
   * usage_update 的 size 优先取缓存 model.available 里当前模型的 contextWindow
   * （全量列表携带，zcodeModelOptionSchema，packages/shared zcode-protocol/
   * index.ts:1241），其次 env / wire 宽松读取。
   */
  cacheContextWindowSize(state: BridgeSessionState): number | undefined;
  /**
   * M0：agent 侧对未绑定模型的会话在执行入口直接抛错（core/runtime/methods/
   * runtime-model.ts:39 "Select a model before continuing"），Web UI 能用是因
   * 为 host 每次发消息都带 modelSelection——桥必须自己绑定。候选顺序：model.
   * lastUsed → available 里的默认项（zcodeModelOptionSchema 无默认/推荐标记，
   * packages/shared zcode-protocol/index.ts:1235-1247，退化为取首个合法项）→
   * available[0]。绑定失败只记日志不影响 new/load；无候选（用户没配置任何模型）
   * 不绑定照常返回，configOptions.model.options 为空。
   */
  bindSessionModelIfUnbound(sessionId: string, state: BridgeSessionState): Promise<void>;
}

export function createSessionSettingsOps(ctx: AcpBridgeRuntimeContext): SessionSettingsOps {
  const mergeSessionSettingsSnapshot = (
    state: BridgeSessionState,
    snapshot: unknown,
  ): { modeChanged: boolean; configChanged: boolean } => {
    const incoming = readSnapshotSettings(snapshot);
    if (!incoming) return { modeChanged: false, configChanged: false };
    const previousMode = optionalString(state.settings?.mode?.current);
    const previousSettings = state.settings;
    const merged: BridgeSessionSettings = { ...state.settings };
    if (incoming.mode) merged.mode = { ...merged.mode, ...incoming.mode };
    if (incoming.model) {
      merged.model = {
        ...merged.model,
        ...(incoming.model.current !== undefined ? { current: incoming.model.current } : {}),
        ...(incoming.model.lastUsed !== undefined ? { lastUsed: incoming.model.lastUsed } : {}),
        // 缓存还没有全量列表时（首次），才从快照补 available；current 快照的
        // available 只有 1 项，覆盖全量会丢模型市场。
        ...(merged.model?.available === undefined && incoming.model.available !== undefined
          ? { available: incoming.model.available }
          : {}),
      };
    }
    if (incoming.thoughtLevel) {
      merged.thoughtLevel = { ...merged.thoughtLevel, ...incoming.thoughtLevel };
    }
    state.settings = merged;
    const currentMode = optionalString(merged.mode?.current);
    return {
      modeChanged: currentMode !== undefined && currentMode !== previousMode,
      // 「配置变了」按客户端可见的配置项是否真的不同来判断：wire 上的 state.updated
      // 恒带完整 settings（afterStateMutation 传整份 settings），只看键是否出现会把
      // turn 收尾这类与配置无关的通知也当成变更，向客户端重复下发同一份 configOptions。
      configChanged:
        JSON.stringify(buildConfigOptions(merged)) !==
        JSON.stringify(buildConfigOptions(previousSettings)),
    };
  };

  const cacheContextWindowSize = (state: BridgeSessionState): number | undefined => {
    const current = state.settings?.model?.current;
    if (!current?.providerId || !current?.modelId) return undefined;
    const matched = (state.settings?.model?.available ?? []).find(
      (option) =>
        option.ref?.providerId === current.providerId && option.ref?.modelId === current.modelId,
    );
    return matched?.contextWindow;
  };

  const bindSessionModelIfUnbound = async (
    sessionId: string,
    state: BridgeSessionState,
  ): Promise<void> => {
    const current = ctx.server;
    if (!current) return;
    const model = state.settings?.model;
    if (model?.current?.providerId && model?.current?.modelId) return;
    const candidate: BridgeModelSelection | undefined =
      model?.lastUsed?.providerId && model?.lastUsed?.modelId
        ? model.lastUsed
        : (model?.available ?? []).find((option) => option.ref?.providerId && option.ref?.modelId)
            ?.ref;
    if (!candidate?.providerId || !candidate?.modelId) return;
    try {
      const snapshot = (await current.request("session/setModel", {
        sessionId,
        model: {
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          ...(candidate.options?.reasoningLevel
            ? { options: { reasoningLevel: candidate.options.reasoningLevel } }
            : {}),
        },
        persistAsWorkspaceLastUsed: false,
      })) as unknown;
      // setModel 响应是 current 快照（available 只有 1 项）：合并只更新
      // current/lastUsed，不覆盖全量 available。
      mergeSessionSettingsSnapshot(state, snapshot);
    } catch (error) {
      ctx.deps.log(
        `zcode acp: session model bind failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return { mergeSessionSettingsSnapshot, cacheContextWindowSize, bindSessionModelIfUnbound };
}
