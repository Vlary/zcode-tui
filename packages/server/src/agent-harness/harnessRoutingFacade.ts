/**
 * Agent Harness 路由层：把 IZCodeAgentService 包成「会话属于 harness 时交给运行时、
 * 否则原样透传 base」的 Proxy facade。
 *
 * 装配位置：本 facade 由 createLocalServices 的 wrapAgentService 钩子包在 base 之外、
 * connection scope 之内——scope 的归属登记/帧过滤与最外层的 host-only 封堵
 * （http.ts scopeAgentServiceForRpc）都照常生效，本层不绕过它们。
 *
 * 运行时解析（阶段 2b-1）：deps 注入 HarnessRuntimeResolver 而不是单个 runtime——
 * 生产装配（harnessHostAssembly → harnessRuntimePool）按工作区懒建运行时实例，
 * 每个工作区一个实例（各自的 harness 子进程与会话表）；命令按信封所属工作区
 * （createSession）或会话归属（其余）解析实例，解析不到一律透传 base。
 * 兼容面：阶段 2a 的 { runtime, isHarnessSession } 形状仍可传入（内部经
 * singleRuntimeResolver 包装），现有单测/e2e 零改动。
 *
 * envelope 解析：base 的 sendConversationCommandV4 不做整信封 parse（只对 createSession/
 * sendText 的 payload 做 zod parse），connection scope 也只透传。因此路由层对「要交给
 * runtime」的命令自行 parseCommandEnvelope，失败按上游同款（ZodError）抛出；透传 base
 * 的命令不做任何 parse（零行为变化）。
 */
import { randomUUID } from "node:crypto";
import { ZCODE_AGENT_SERVICE_UNWRAP, type IZCodeAgentService } from "@zcode/services";
import {
  resolveWorkspaceKey,
  type ZCodeMessageWithParts,
  type ZCodeSessionStateSnapshot,
} from "@zcode/shared";
import {
  emptyInputPredictionResult,
  parseCommandEnvelope,
  type CommandAck,
  type CommandEnvelope,
  type CommandsQueryResult,
  type ConversationSnapshot,
} from "@zcode/shared/zcode-protocol-v4";
import { createHarnessFrameEmitter, type HarnessFrameHandle } from "./harnessFrameEmitter.js";
import { buildHarnessLegacySnapshot } from "./harnessLegacySnapshot.js";
import type { HarnessRuntime } from "./harnessRuntime.js";

const UNSUPPORTED_PREFIX = "harness session does not support";
/** R4：订阅加载失败（文件缺失/损坏）的固定错误前缀，调用方可据此识别。 */
export const LOAD_FAILED_PREFIX = "harness session load failed";

/**
 * facade 返回类型：IZCodeAgentService 之外附加生命周期与观测面（S2/R6-e2e）。
 * 交叉类型不影响它作为 IZCodeAgentService 使用。注意：这些附加方法挂在 Proxy 上，
 * 而 agent service 经 ProxyChannel.fromService 暴露时没有方法白名单——它们**会**经
 * RPC 可达，因此 `dispose` 与 `detachHarness` 已列入 packages/server/src/http.ts 的
 * HOST_ONLY_AGENT_SERVICE_METHODS（拒绝桩）；harnessSubscriptionCount 只读无害。
 */
export interface HarnessRoutingFacade extends IZCodeAgentService {
  /** 停机清理：先摘全部 harness 订阅与 emitter，再调 base.disposeAll。 */
  dispose(): void;
  /**
   * 只摘 harness 订阅与帧 emitter，不触碰 base。生产装配件的停机清理用它：
   * standalone server 的信号处理路径原本不 dispose agent service（直接走默认终止），
   * harness 的收尾不能顺带引入「停机时 dispose 全部 agent」这个新行为。
   */
  detachHarness(): void;
  /** 某会话在 facade 侧的活跃订阅数（e2e 断连清理断言用）。 */
  harnessSubscriptionCount(sessionId: string): number;
}

/**
 * 运行时解析器（阶段 2b-1）：facade 不再持有单个 runtime，而是按工作区/会话解析
 * 实例。harnessRuntimePool 的返回对象结构化满足本接口（可直接作为 resolver 注入）。
 */
export interface HarnessRuntimeResolver {
  /**
   * 命令按信封所属工作区解析（createSession 用）；非 harness 工作区或未配置
   * harness 时返回 undefined（该命令透传 base）。
   */
  forWorkspace(workspace: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): HarnessRuntime | undefined;
  /** 会话寻址类方法用；冷会话也要能解析（订阅回看 / loadPersisted）。 */
  forSession(sessionId: string): HarnessRuntime | undefined;
  /** 会话归属判定（含冷会话）；undefined/null 一律按非 harness 处理。 */
  isHarnessSession(sessionId: string | null | undefined): boolean;
  /** 跨实例 ACK 查询（commands/query；null 键查各实例全局桶）。 */
  queryAck(sessionId: string | null, commandId: string): CommandAck | undefined;
  /** 冷会话预热是全局的（池聚合各实例）。 */
  warmup(): Promise<void>;
  hasWarmupSettled(): boolean;
  /**
   * S1（可选，仅实例池实现）：createSession 失败且实例无任何会话时回收该实例。
   * 单实例适配（singleRuntimeResolver）不提供——缺省不回收。
   */
  releaseIfEmpty?(workspacePath: string): Promise<boolean>;
}

/**
 * 单实例适配（兼容面）：阶段 2a 的单 runtime 装配照旧可用——所有工作区/会话都解析
 * 到同一实例。isHarnessSession 缺省用 runtime 自己的判定；显式注入时优先（保留
 * 2a 测试「伪造归属」的能力）。
 */
export function singleRuntimeResolver(
  runtime: HarnessRuntime,
  isHarnessSession?: (sessionId: string | null | undefined) => boolean,
): HarnessRuntimeResolver {
  return {
    forWorkspace: () => runtime,
    forSession: () => runtime,
    isHarnessSession: (sessionId) =>
      typeof sessionId === "string" && sessionId.length > 0
        ? isHarnessSession !== undefined
          ? isHarnessSession(sessionId)
          : runtime.isHarnessSession(sessionId)
        : false,
    queryAck: (sessionId, commandId) => runtime.queryAck(sessionId, commandId),
    warmup: () => runtime.warmup(),
    hasWarmupSettled: () => runtime.hasWarmupSettled(),
  };
}

export interface HarnessRoutingFacadeDeps {
  base: IZCodeAgentService;
  /** 新式注入（阶段 2b-1 生产装配）：按工作区/会话解析运行时实例的池。 */
  resolver?: HarnessRuntimeResolver;
  /**
   * 兼容注入（阶段 2a 形状）：与 isHarnessSession 一起传入时内部包成单实例解析器；
   * 与 resolver 二选一，都缺省时抛错（装配错误必须立即暴露）。
   */
  runtime?: HarnessRuntime;
  /**
   * 会话归属判定（兼容注入时用；基于 runtime 会话表与持久化 meta）。undefined/null
   * 一律按非 harness 处理。
   */
  isHarnessSession?(sessionId: string | null | undefined): boolean;
  log?(message: string): void;
}

/** createSession payload 里的外部 harness 选择（形状级检查；zod 校验在 parseCommandEnvelope）。 */
function requestedHarnessId(payload: unknown): { id: string } | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const config = (payload as { config?: { harness?: { id?: unknown } } }).config;
  const harness = config?.harness;
  if (typeof harness !== "object" || harness === null) return undefined;
  return typeof harness.id === "string" ? { id: harness.id } : undefined;
}

/** 抛错组返回 rejected promise：函数保持非 async，透传分支原样返回 base 的结果。 */
function unsupported(method: string): Promise<never> {
  return Promise.reject(new Error(`${UNSUPPORTED_PREFIX} ${method}`));
}

/** deps → resolver：新式 resolver 优先；兼容形状（runtime + isHarnessSession）包单实例；装配错误立即抛。 */
function resolveRuntimeResolver(deps: HarnessRoutingFacadeDeps): HarnessRuntimeResolver {
  if (deps.resolver !== undefined) return deps.resolver;
  if (deps.runtime !== undefined) {
    return singleRuntimeResolver(deps.runtime, deps.isHarnessSession);
  }
  throw new Error("createHarnessRoutingFacade requires resolver or runtime");
}

export function createHarnessRoutingFacade(deps: HarnessRoutingFacadeDeps): HarnessRoutingFacade {
  const base = deps.base;
  const resolver = resolveRuntimeResolver(deps);
  const isHarness = (sessionId: string | null | undefined): boolean =>
    typeof sessionId === "string" && sessionId.length > 0 && resolver.isHarnessSession(sessionId);
  // 日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（审查修复 S3），内层透传。
  const log = (message: string): void => deps.log?.(message);
  const frames: HarnessFrameHandle = createHarnessFrameEmitter({
    runtimeFor: (sessionId) => resolver.forSession(sessionId),
    log,
  });

  const overrides: Partial<IZCodeAgentService> = {
    sendConversationCommandV4(params) {
      const envelope: CommandEnvelope = params.envelope;
      if (envelope.type === "createSession") {
        // 带外部 harness 选择 → 按信封所属工作区解析实例；未带/解析不到（未配置
        // harness 的工作区）→ 透传 base（零行为变化）。
        if (requestedHarnessId(envelope.payload) === undefined) {
          return base.sendConversationCommandV4(params);
        }
        // M3/S1：池的 forWorkspace 会校验 workspacePath（绝对路径 + 已存在目录）并
        // 在实例超限时抛错——这里转成明确失败的 ACK，不让 RPC 层裸抛。
        let runtime: HarnessRuntime | undefined;
        try {
          runtime = resolver.forWorkspace(params);
        } catch (error) {
          return Promise.resolve({
            commandId: envelope.commandId,
            revisionAtDecision: 0,
            status: "failed" as const,
            reasonCode: "fault.command.executionFailed",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        if (runtime === undefined) return base.sendConversationCommandV4(params);
        return handleHarnessCommand(runtime, envelope, params);
      }
      if (!isHarness(envelope.sessionId)) return base.sendConversationCommandV4(params);
      const runtime = resolver.forSession(envelope.sessionId ?? "");
      if (runtime === undefined) return base.sendConversationCommandV4(params);
      return handleHarnessCommand(runtime, envelope, undefined);
    },

    subscribeConversationV4(params) {
      if (!isHarness(params.sessionId)) return base.subscribeConversationV4(params);
      return subscribeHarness(params.sessionId, params);
    },

    resyncConversationV4(params) {
      // resync 入参无 sessionId：按订阅登记反查；查到 = harness 订阅。
      if (frames.resync(params.subscriptionId)) {
        const sessionId = frames.sessionIdOf(params.subscriptionId);
        const snapshot =
          sessionId !== undefined
            ? resolver.forSession(sessionId)?.getSnapshot(sessionId)
            : undefined;
        return Promise.resolve({
          ack: {
            subscriptionId: params.subscriptionId,
            mode: "snapshot",
            logEpoch: snapshot?.logEpoch ?? "",
          },
        });
      }
      return base.resyncConversationV4(params);
    },

    unsubscribeConversationV4(params) {
      if (frames.release(params.subscriptionId)) return Promise.resolve();
      return base.unsubscribeConversationV4(params);
    },

    onDynamicConversationFrame(params) {
      const baseEvent = base.onDynamicConversationFrame(params);
      // 合并事件：base 帧（ZCode agent 会话，base emitter 自带 per-workspace 语义）+
      // harness 帧（frames emitter 是全局合并流）按到达序转发；harness 帧按登记时的
      // workspace 键过滤（S6：workspace A 的监听者不得收到 workspace B 的 harness 帧）。
      const workspaceKey = resolveWorkspaceKey(params);
      return (listener) => {
        const baseDisposable = baseEvent(listener);
        const harnessDisposable = frames.event((wire) => {
          if (frames.workspaceKeyOf(wire.subscriptionId) !== workspaceKey) return;
          listener(wire);
        });
        return {
          dispose: () => {
            harnessDisposable.dispose();
            baseDisposable.dispose();
          },
        };
      };
    },

    reconcileSessionsIndexV4(params) {
      // 对账拦截：harness 会话绝不能出现在送往 base 的 ID 里（否则会被 markCliOrphan）。
      // 无 harness ID（含入参本就是空数组）时保持 base 原行为透传（S3：空数组短路
      // 只发生在「确实剔除了 ID」时）。
      type ReconcileResult = ReturnType<
        NonNullable<IZCodeAgentService["reconcileSessionsIndexV4"]>
      >;
      const forward = (): ReconcileResult => {
        const remaining = params.sessionIds.filter((sessionId) => !isHarness(sessionId));
        if (remaining.length === params.sessionIds.length) {
          return base.reconcileSessionsIndexV4!(params);
        }
        if (remaining.length === 0) return Promise.resolve({ sessions: [] });
        return base.reconcileSessionsIndexV4!({ ...params, sessionIds: remaining });
      };
      // 预热落定后保持同步路径（透传分支的返回值原样返回，不被 Promise 包装）；
      // 启动窗口内（冷会话还不在已知集合里）先等预热落定再判定——对账是唯一会把
      // 未命中的 ID 送去 base 并被 markCliOrphan 的入口。预热是全局的（池聚合）。
      if (resolver.hasWarmupSettled()) return forward();
      return resolver.warmup().then(forward);
    },

    conversationRowsRangeV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationRowsRangeV4(params);
      const snapshot = requireSnapshot(params.sessionId);
      const window = snapshot.rows.window;
      const eligible =
        params.beforeRowId === undefined
          ? window
          : window.filter((row) => row.rowId < params.beforeRowId!);
      const rows = eligible.slice(-params.limit);
      return Promise.resolve({
        rows,
        atSeq: snapshot.seq,
        atRevision: snapshot.revision,
        atLogEpoch: snapshot.logEpoch,
        hasMore: rows.length < eligible.length,
      });
    },

    queryConversationCommandsV4(params) {
      // 全部键都与 runtime 无关（非 harness 会话键；null 键在各实例全局桶也未命中）
      // 时原样透传 base（workspace 绑定语义不变）；否则进入混合查询并严格按请求序合并。
      const needsRuntime = params.commands.some(
        (key) =>
          isHarness(key.sessionId) || resolver.queryAck(key.sessionId, key.commandId) !== undefined,
      );
      if (!needsRuntime) return base.queryConversationCommandsV4(params);
      return queryHarnessCommands(params);
    },

    getSessionLifecycle(params) {
      // 合法空值：null = 「该会话没有运行实例生命周期」（UI 连接链路容忍 null 并继续 subscribe）。
      if (!isHarness(params.sessionId)) return base.getSessionLifecycle(params);
      return Promise.resolve(null);
    },
    ensureSessionReady(params) {
      if (!isHarness(params.sessionId)) return base.ensureSessionReady(params);
      return Promise.resolve();
    },
    stopSessionRuntime(params) {
      if (!isHarness(params.sessionId)) return base.stopSessionRuntime(params);
      return Promise.resolve();
    },
    restartSessionRuntime(params) {
      if (!isHarness(params.sessionId)) return base.restartSessionRuntime(params);
      return Promise.resolve();
    },

    getContextComposition(params) {
      // existing-only 语义：base 未实现（旧 CLI 形态）按协议回 null，不抛。
      if (!isHarness(params.sessionId)) return base.getContextComposition!(params);
      return Promise.resolve(null);
    },

    // ── 协议空值组（harness 会话没有这些对象，返回 schema 合法空值）──
    conversationPlansV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationPlansV4(params);
      const snapshot = requireSnapshot(params.sessionId);
      return Promise.resolve({ plans: [], atSeq: snapshot.seq, atLogEpoch: snapshot.logEpoch });
    },
    conversationInputPredictionV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationInputPredictionV4(params);
      return Promise.resolve(emptyInputPredictionResult("unavailable", params.requestId));
    },
    conversationFileChangesV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationFileChangesV4(params);
      return Promise.resolve({ files: 0, additions: 0, deletions: 0, items: [] });
    },
    conversationFileRewindPreviewV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationFileRewindPreviewV4(params);
      return Promise.resolve({ canApply: false, ignoredFiles: [], safeFiles: [], unsafeFiles: [] });
    },
    conversationWorkflowRunEventsV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationWorkflowRunEventsV4(params);
      return Promise.resolve({ events: [], hasMore: false });
    },
    conversationWorkflowRunsV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationWorkflowRunsV4(params);
      return Promise.resolve({ runs: [] });
    },
    conversationWorkflowRunArtifactsV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationWorkflowRunArtifactsV4(params);
      return Promise.resolve({ artifacts: [] });
    },
    conversationWorkflowRunArtifactDataV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationWorkflowRunArtifactDataV4(params);
      return Promise.resolve({ items: [], hasMore: false });
    },
    conversationWorkflowRunArtifactReadV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationWorkflowRunArtifactReadV4(params);
      return Promise.resolve({
        dataBase64: "",
        mediaType: "application/octet-stream",
        totalBytes: 0,
        nextOffset: null,
      });
    },
    conversationWorkflowRunWorkspaceV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationWorkflowRunWorkspaceV4(params);
      return Promise.resolve({ nodes: [] });
    },
    conversationWorkflowRunNodeResultV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationWorkflowRunNodeResultV4(params);
      return Promise.resolve({ status: "failed", truncated: false, totalBytes: 0 });
    },
    backgroundBashOutputV4(params) {
      if (!isHarness(params.sessionId)) return base.backgroundBashOutputV4(params);
      return Promise.resolve({ kind: "unavailable", workId: params.workId });
    },
    conversationAttachmentReadV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationAttachmentReadV4(params);
      return Promise.resolve({
        dataBase64: "",
        mediaType: "application/octet-stream",
        totalBytes: 0,
        nextOffset: null,
      });
    },
    conversationAttachmentStatV4(params) {
      if (!isHarness(params.sessionId)) return base.conversationAttachmentStatV4(params);
      return Promise.resolve({ mediaType: "application/octet-stream", totalBytes: 0 });
    },

    // ── 附件上行事务：harness 不支持（sendText 附件已在命令层 rejected），无合法空值 → 抛错 ──
    attachmentBeginV4(params) {
      if (!isHarness(params.sessionId)) return base.attachmentBeginV4(params);
      return unsupported("attachmentBeginV4");
    },
    attachmentChunkV4(params) {
      if (!isHarness(params.sessionId)) return base.attachmentChunkV4(params);
      return unsupported("attachmentChunkV4");
    },
    attachmentCommitV4(params) {
      if (!isHarness(params.sessionId)) return base.attachmentCommitV4(params);
      return unsupported("attachmentCommitV4");
    },
    attachmentAbortV4(params) {
      if (!isHarness(params.sessionId)) return base.attachmentAbortV4(params);
      return unsupported("attachmentAbortV4");
    },
    attachmentPreviewSourceV4(params) {
      if (!isHarness(params.sessionId)) return base.attachmentPreviewSourceV4(params);
      return unsupported("attachmentPreviewSourceV4");
    },
    attachmentReadV4(params) {
      if (!isHarness(params.sessionId)) return base.attachmentReadV4(params);
      return unsupported("attachmentReadV4");
    },

    // ── 打开会话链路（R7）：真实 UI 经 task adapter 打开会话时会调用下列方法，
    // 逐个返回旧协议/各自 result schema 的合法值（最小空值，不伪造内容）──
    listSessionSubagents(params) {
      if (!isHarness(params.sessionId)) return base.listSessionSubagents(params);
      // UI 对任何会话打开都会调用（useSessionSubagents）；harness 无子代理投影，回空表。
      return Promise.resolve({
        revision: 0,
        childSessionIds: [],
        running: [],
        ended: { total: 0, items: [] },
      });
    },
    getTaskTokenUsage(params) {
      if (!isHarness(params.sessionId)) return base.getTaskTokenUsage(params);
      // harness 会话的 token 事实在 V4 usage（不是本接口的旧协议计量）；零值 = 无数据。
      return Promise.resolve({
        sessionId: params.sessionId,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        modelRequestCount: 0,
        modelErrorCount: 0,
        inputBaselineBySource: {},
      });
    },
    readSession(params) {
      // 非 harness 透传必须保持同步返回（上游对透传结果做同一性断言）；harness 分支
      // 才走异步加载。
      if (!isHarness(params.sessionId)) return base.readSession(params);
      return readHarnessSession(params);
    },
    resumeSession(params) {
      // 打开历史 harness 会话 = 读同一投影；必要时先 loadPersisted 进内存。
      if (!isHarness(params.sessionId)) return base.resumeSession(params);
      return readHarnessSession(params);
    },
    readSessionMessages(params) {
      if (!isHarness(params.sessionId)) return base.readSessionMessages(params);
      // 旧协议消息分页：harness 对话经 V4 rows 呈现，这里恒空（分页起点即终点）。
      return Promise.resolve<Array<ZCodeMessageWithParts>>([]);
    },
    readSessionDebug(params) {
      if (!isHarness(params.sessionId)) return base.readSessionDebug(params);
      return Promise.resolve({
        sessionId: params.sessionId,
        rounds: [],
        networkEntries: [],
        cache: null,
      });
    },
    readSessionEvents(params) {
      if (!isHarness(params.sessionId)) return base.readSessionEvents(params);
      return unsupported("readSessionEvents");
    },
    closeSession(params) {
      if (!isHarness(params.sessionId)) return base.closeSession(params);
      // no-op：上游 close 只释放 CLI 进程资源，harness 会话持久化可读、仍可 subscribe。
      return Promise.resolve(true);
    },
    // 删除/测量组：单会话参数按 sessionId 判；批量参数任一 harness ID 即抛错（不许把
    // harness 会话交给 CLI 侧删除链路），批内全非 harness 原样透传。
    previewSessionDeletion(params) {
      if (isHarness(params.sessionId)) return unsupported("previewSessionDeletion");
      return base.previewSessionDeletion!(params);
    },
    previewSessionDeletions(params) {
      if (params.items.some((item) => isHarness(item.sessionId))) {
        return unsupported("previewSessionDeletions");
      }
      return base.previewSessionDeletions!(params);
    },
    executeSessionDeletion(params) {
      if (isHarness(params.sessionId)) return unsupported("executeSessionDeletion");
      return base.executeSessionDeletion!(params);
    },
    measureSessionData(params) {
      if (params.sessionIds.some((sessionId) => isHarness(sessionId))) {
        return unsupported("measureSessionData");
      }
      return base.measureSessionData!(params);
    },
    purgeSessionData(params) {
      if (params.sessionIds.some((sessionId) => isHarness(sessionId))) {
        return unsupported("purgeSessionData");
      }
      return base.purgeSessionData!(params);
    },

    disposeAll() {
      // S2：facade 生命周期——停机先摘自己的订阅与 emitter（幂等），再交 base。
      disposeFacade();
      base.disposeAll();
    },
  };

  let disposed = false;
  /** 幂等地摘掉全部 harness 订阅与帧 emitter（只清 facade 自己的资源）。 */
  function disposeFacade(): void {
    if (disposed) return;
    disposed = true;
    frames.dispose();
  }

  /** harness 命令路径（信封 parse 失败按上游同款 ZodError 抛出）。 */
  async function handleHarnessCommand(
    runtime: HarnessRuntime,
    envelope: CommandEnvelope,
    workspace: { workspacePath: string } | undefined,
  ): Promise<CommandAck> {
    const parsed = parseCommandEnvelope(envelope);
    if (!parsed.ok) throw parsed.error;
    const ack = await runtime.handleCommand(parsed.envelope);
    // S1：createSession 失败（ACK 非 accepted）且该实例没有任何会话时，回收刚建的
    // 工作区实例——防「失败的工作区路径各留一个实例 + 一次全量 store.list()」的
    // 只增不减。仅池实现提供 releaseIfEmpty；单实例适配缺省不回收。
    if (ack.status !== "accepted" && envelope.type === "createSession") {
      await resolver.releaseIfEmpty?.(workspace?.workspacePath ?? "");
    }
    return ack;
  }

  /**
   * harness 订阅路径：subscribeAckSchema 必填 subscriptionId/mode/logEpoch，harness
   * 订阅总发 snapshot；冷会话先 loadPersisted 进内存（订阅即恢复）。加载失败（会话
   * 不存在/文件损坏）时 reject（R4）：不发 ACK——空 logEpoch 也过不了 UI 的 resync
   * 参数 schema（min(1)），静默成功只会让 UI 永久 loading。
   */
  async function subscribeHarness(
    sessionId: string,
    workspace: { workspacePath: string; workspaceIdentity?: string },
  ) {
    const runtime = resolver.forSession(sessionId);
    const snapshot = runtime?.getSnapshot(sessionId) ?? (await runtime?.loadPersisted(sessionId));
    if (snapshot === undefined) {
      throw new Error(`${LOAD_FAILED_PREFIX}: ${sessionId}`);
    }
    const subscriptionId = randomUUID();
    frames.track({ subscriptionId, sessionId, workspaceKey: resolveWorkspaceKey(workspace) });
    frames.scheduleInitialFrame(subscriptionId);
    return {
      ack: {
        subscriptionId,
        mode: "snapshot" as const,
        // ack.logEpoch 来自快照（订阅首帧 snapshot 的同一权威值），不得为空。
        logEpoch: snapshot.logEpoch,
      },
    };
  }

  /**
   * harness commands/query：每个键先问 runtime（会话键查会话桶、null 键查全局桶——
   * createSession 的 ACK 就在全局桶），runtime 未命中且非 harness 会话键再交 base；
   * 结果严格按请求顺序合并（上游按 key 对齐结果，顺序错位会让 UI 拿错命令状态）。
   */
  async function queryHarnessCommands(
    params: Parameters<IZCodeAgentService["queryConversationCommandsV4"]>[0],
  ): Promise<CommandsQueryResult> {
    const results: CommandsQueryResult["results"] = [];
    const baseIndexes: number[] = [];
    const baseKeys: Array<{ sessionId: string | null; commandId: string }> = [];
    for (const key of params.commands) {
      const ack = resolver.queryAck(key.sessionId, key.commandId);
      if (ack !== undefined) {
        results.push({ key, result: ack });
        continue;
      }
      if (isHarness(key.sessionId)) {
        // harness 键查不到 = undefined =「无法确认」；按 commands/query 语义回
        // "unknown"，不伪造成功。
        results.push({ key, result: "unknown" });
        continue;
      }
      results.push({ key, result: "unknown" });
      baseIndexes.push(results.length - 1);
      baseKeys.push(key);
    }
    if (baseKeys.length === 0) return { results };
    const baseResult = await base.queryConversationCommandsV4({ ...params, commands: baseKeys });
    for (let index = 0; index < baseResult.results.length; index += 1) {
      const slot = baseIndexes[index];
      const item = baseResult.results[index];
      if (slot === undefined || item === undefined) break;
      results[slot] = item;
    }
    return { results };
  }

  /** harness 会话的 V4 快照；冷会话先 loadPersisted（打开链路的各读取方法共用）。 */
  async function harnessSnapshot(sessionId: string): Promise<ConversationSnapshot> {
    const runtime = resolver.forSession(sessionId);
    const snapshot = runtime?.getSnapshot(sessionId) ?? (await runtime?.loadPersisted(sessionId));
    if (snapshot === undefined) throw new Error("fault.command.sessionNotFound");
    return snapshot;
  }

  /** readSession/resumeSession 的 harness 分支：V4 快照 → 旧协议最小合法快照。 */
  async function readHarnessSession(
    params: Parameters<IZCodeAgentService["readSession"]>[0],
  ): Promise<ZCodeSessionStateSnapshot> {
    const runtime = resolver.forSession(params.sessionId);
    const snapshot = await harnessSnapshot(params.sessionId);
    // 会话时间与 runtime 同一来源（meta.createdAt / 最近提交时间）；读不到 meta
    // （理论上快照在即 record 在）才退回行时间戳兜底，不再用 Date.now() 漂移值。
    const meta = runtime?.getSessionMeta(params.sessionId);
    const lastActivityAt = runtime?.getLastActivityAt(params.sessionId);
    const times =
      meta !== undefined
        ? {
            createdAt: meta.createdAt,
            updatedAt: lastActivityAt ?? meta.createdAt,
          }
        : undefined;
    return buildHarnessLegacySnapshot({ snapshot, workspace: params, times });
  }

  function requireSnapshot(sessionId: string): ConversationSnapshot {
    const snapshot = resolver.forSession(sessionId)?.getSnapshot(sessionId);
    if (snapshot === undefined) throw new Error("fault.command.sessionNotFound");
    return snapshot;
  }

  const facade = new Proxy(base, {
    get(target, property) {
      // 以 service 对象身份为键的进程内登记表（空闲回收器、连接关闭后的路由清理器）经此
      // 解到原对象；本层只是透传，真正的条目仍登记在 base 上。symbol 不进 RPC 暴露面。
      if (property === ZCODE_AGENT_SERVICE_UNWRAP) return base;
      if (typeof property !== "string") return Reflect.get(target, property, target);
      if (property === "dispose") {
        return (): void => {
          disposeFacade();
          base.disposeAll();
        };
      }
      if (property === "detachHarness") {
        return (): void => disposeFacade();
      }
      if (property === "disposeAllAndWait") {
        // 真实的停机路径（node.ts 的 services 收尾、task adapter）走 disposeAllAndWait
        // 而不是 disposeAll；它不在 IZCodeAgentService 接口上，按结构化可选属性访问。
        return async (): Promise<void> => {
          disposeFacade();
          await (base as { disposeAllAndWait?: () => Promise<void> }).disposeAllAndWait?.();
        };
      }
      if (property === "harnessSubscriptionCount") {
        return (sessionId: string): number => frames.subscriptionsOf(sessionId).length;
      }
      const override = Object.hasOwn(overrides, property)
        ? overrides[property as keyof IZCodeAgentService]
        : undefined;
      if (override !== undefined) {
        return typeof override === "function"
          ? (override as (...args: unknown[]) => unknown).bind(overrides)
          : override;
      }
      const value = Reflect.get(target, property, target);
      // pass：this 必须是 base（与 connection scope 的 Proxy 同款 bind）。
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as HarnessRoutingFacade;
  return facade;
}

export { UNSUPPORTED_PREFIX };
