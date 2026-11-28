/**
 * Agent Harness 任务索引同步器（阶段 2b-2）。
 *
 * 职责：让 harness 会话成为任务列表里的一等任务。包装在路由层**外面**（装配次序：
 * RPC 封堵 → 任务索引同步器 → 路由层 → base）——它必须能拦到 sendConversationCommandV4
 * （createSession/renameSession/deleteSession 的 ACK）与 subscribeConversationV4
 * （冷会话首次打开登记），其余方法透传路由层；路由层的 dispose/detachHarness/
 * harnessSubscriptionCount 等附加方法经 Proxy 未拦截属性自动穿透。
 *
 * 数据面：任务行写入走 TaskIndexRepo.applyCliFacts / applyCliDeletion（CLI 事实唯一
 * 入口；titleSource='custom' 的标题保护由 repo 的 SQL 语义承担——用户手动改名后，
 * default/generated 来源的后续写行不会覆盖标题）。广播复用上游 syncer 的
 * emitWorkspaceTaskListChanged（同一 workspace emitter，UI 收同一份事件流）；手机端
 * 命令队列的续发边界经 syncer.notifyExternalSessionTerminal（复用内部 ready/terminal
 * emitter，不做 CLI 会话回源）。
 *
 * 去抖：per-session 写链串行 + pending 合并（同一周转内多次 listener 触发只读写一次）；
 * 摘要（title/titleSource/phase/lastError 有无）与 seq 组成基线——无内容变化且非终态
 * 的纯 seq 推进只写行刷 updatedAt 不广播；广播再按签名去重，renameSession 的 ACK
 * 写行与 listener 路径落在同一会话上时不会产生重复广播。
 *
 * 对账拦截（审查修复 H2）：本进程内删除过的 harness ID 从 reconcileSessionsIndexV4
 * 的 sessionIds 里剔除并直接回「已删」事实——删除后 isHarnessSession 变 false，路由层
 * 剔除失效，base 的对账在无 ZCode runtime 的工作区会抛错，让已成功的删除对外表现为
 * 失败。删除收尾同时移除该会话的写链项（S4）；createSession ACK 路径**要**广播
 * task_created——Web 界面草稿首发是直发 V4 createSession、不经过 task adapter，新任务
 * 进侧栏全靠这次广播（经 adapter 的 createTask 路径会再多一次创建事件，UI 对重复的
 * task_created 按「重排已存在项」处理，无害）；冷会话登记收敛 turn 中断的行状态
 * （S5）。日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（S3）。
 */
import type { IZCodeAgentService } from "@zcode/services";
import {
  generateTraceId,
  ZCODE_AGENT_PROVIDER,
  type ZCodeTaskMeta,
  type ZCodeWorkspaceTaskListChanged,
} from "@zcode/shared";
import type {
  CommandAck,
  CommandEnvelope,
  ConversationSnapshot,
  SessionsIndexReconcileResult,
  V4SessionDeletionPreviewBatchItem,
  V4SessionDeletionResult,
} from "@zcode/shared/zcode-protocol-v4";
import {
  createDeletedSessionRegistry,
  type DeletedSessionRegistry,
} from "./harnessDeletedSessions.js";
import type { HarnessRuntime } from "./harnessRuntime.js";
import type { HarnessInternalListenerHost } from "./harnessRuntimePool.js";
import {
  deletedSessionReconcileFact,
  harnessDisplayTitle,
  isTerminalPhase,
  outcomeOfPhase,
  rowSummaryOf,
  statusOfPhase,
  summarySig,
  unreadSignalOf,
  type RowSummary,
  type TaskListReason,
} from "./harnessTaskRow.js";

/** 流式期间「纯 seq 推进」写行的最小间隔（见 syncRow）。 */
const SEQ_FLUSH_INTERVAL_MS = 2_000;

/** harness 身份（meta_json 里持久化的 additive 字段；provider 是闭集不承载身份）。 */
export interface HarnessTaskIdentity {
  id: string;
  name?: string;
}

export interface HarnessTaskIndexWorkspace {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** TaskIndexRepo 的结构化窄面（生产直接传 repo 实例；测试可传记录调用的假对象）。 */
export interface HarnessTaskIndexStore {
  applyCliFacts(params: {
    meta: ZCodeTaskMeta;
    titleSource?: string;
    lastOutcome?: "completed" | "interrupted" | "error";
    deleted?: boolean;
  }): Promise<ZCodeTaskMeta>;
  applyCliDeletion(target: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<void>;
  getTaskMeta(target: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<ZCodeTaskMeta | null>;
}

/** 上游 syncer 的结构化窄面（行事件广播 + 手机端续发边界）。 */
export interface HarnessTaskIndexEvents {
  emitWorkspaceTaskListChanged(
    target: { workspacePath: string; workspaceIdentity?: string; taskId?: string },
    meta: ZCodeTaskMeta | undefined,
    reason: TaskListReason,
    options?: Pick<ZCodeWorkspaceTaskListChanged, "unreadSignal">,
  ): void;
  notifyExternalSessionTerminal(
    target: { workspacePath: string; workspaceIdentity?: string; sessionId: string },
    outcome: { failed: boolean },
  ): void;
}

export interface HarnessTaskIndexPool {
  /** 会话寻址（含冷会话；listener 挂在对应工作区实例上）。 */
  forSession(sessionId: string): HarnessRuntime | undefined;
  /** 归属判定；undefined/null 一律按非 harness 处理（透传分支零行为变化）。 */
  isHarnessSession(sessionId: string | null | undefined): boolean;
}

export interface HarnessTaskIndexSyncDeps {
  pool: HarnessTaskIndexPool;
  /** 被包装对象（生产装配里是路由层 facade）。 */
  inner: IZCodeAgentService;
  taskIndexRepo: HarnessTaskIndexStore;
  emitChanged: HarnessTaskIndexEvents["emitWorkspaceTaskListChanged"];
  notifyReady: HarnessTaskIndexEvents["notifyExternalSessionTerminal"];
  /** 流式期间纯 seq 推进写行的最小间隔（毫秒，缺省 2000；测试用）。 */
  seqFlushIntervalMs?: number;
  log?(message: string): void;
}

// 行投影辅助（statusOfPhase/outcomeOfPhase/isTerminalPhase/unreadSignalOf/RowSummary/
// rowSummaryOf/summarySig）拆到 harnessTaskRow.ts，此处按导入使用。

interface RegistryEntry {
  workspace: HarnessTaskIndexWorkspace;
  harness: HarnessTaskIdentity;
  lastSummary: RowSummary;
  lastBroadcastSig: string;
  /** 最近一次「纯 seq 推进」写行的时刻（Date.now）；0 = 尚未写过，首次立即写。 */
  lastSeqFlushAt: number;
  /** 链上有待执行的 diff 同步时置位（合并同一周转内的多次 listener 触发）。 */
  pendingSync: boolean;
  /** 合并窗口内又有触发（可能含终态）；链步骤结束后必须补一次同步，绝不丢弃。 */
  needsResync: boolean;
}

const workspaceTarget = (
  workspace: HarnessTaskIndexWorkspace,
  sessionId: string,
): { workspacePath: string; workspaceIdentity?: string; taskId: string } => ({
  workspacePath: workspace.workspacePath,
  ...(workspace.workspaceIdentity !== undefined
    ? { workspaceIdentity: workspace.workspaceIdentity }
    : {}),
  taskId: sessionId,
});

export interface HarnessTaskIndexSync extends IZCodeAgentService {
  /** 停机清理：摘全部 listener（幂等），不触碰 inner（路由层的收尾归 assembly 管）。 */
  dispose(): void;
}

export function createHarnessTaskIndexSync(deps: HarnessTaskIndexSyncDeps): HarnessTaskIndexSync {
  const log = (message: string): void => deps.log?.(message);
  const registry = new Map<string, RegistryEntry>();
  /**
   * sessionId → 已挂的 listener 与**登记时的实例引用**（复审 N1）：删除会话时实例
   * 可能已解析不到（forSession 返回 undefined），按保存的引用摘除 listener，不再
   * 重新解析——否则包装层的计数/监听条目摘不掉。
   */
  const listeners = new Map<string, { runtime: HarnessRuntime; listener: () => void }>();
  const syncChains = new Map<string, Promise<void>>();
  /** 本进程删除过的 harness ID（有界 FIFO，审查修复 H2 的对账拦截依据）。 */
  const deletedSessions: DeletedSessionRegistry = createDeletedSessionRegistry();
  const seqFlushIntervalMs = deps.seqFlushIntervalMs ?? SEQ_FLUSH_INTERVAL_MS;
  let disposed = false;

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function identityOf(sessionId: string): HarnessTaskIdentity | undefined {
    const meta = deps.pool.forSession(sessionId)?.getSessionMeta(sessionId);
    if (meta !== undefined) {
      return {
        id: meta.harnessId,
        ...(meta.harnessName !== "" ? { name: meta.harnessName } : {}),
      };
    }
    // meta 不可得（纯冷会话）从快照 config.harness 取（订阅链路先 loadPersisted）。
    return deps.pool.forSession(sessionId)?.getSnapshot(sessionId)?.config.harness;
  }

  /**
   * 单次行同步：取快照 → 与基线 diff → 写行（applyCliFacts）→ 按需广播与续发。
   * force = 命令 ACK 路径（不 diff 直接写行）；desiredReason 指定广播类别，缺席时
   * 由 diff 结果裁决（phase 变化优先 task_status_changed，标题变化 task_title_changed）。
   */
  async function syncRow(
    sessionId: string,
    opts: { force?: boolean; desiredReason?: TaskListReason } = {},
  ): Promise<void> {
    if (disposed) return;
    const runtime = deps.pool.forSession(sessionId);
    const snapshot = runtime?.getSnapshot(sessionId);
    if (runtime === undefined || snapshot === undefined) return;
    const entry = registry.get(sessionId);
    if (entry === undefined) return;
    const summary = rowSummaryOf(snapshot);
    const last = entry.lastSummary;
    const titleChanged = last.title !== summary.title || last.titleSource !== summary.titleSource;
    const phaseChanged = last.phase !== summary.phase;
    const contentChanged = titleChanged || phaseChanged || last.hasError !== summary.hasError;
    if (opts.force !== true && !contentChanged && last.seq === summary.seq) return;
    if (opts.force !== true && !contentChanged && !isTerminalPhase(summary.phase)) {
      // 流式期间的纯 seq 推进：只刷新行的 updatedAt（排序用），不广播。节流：长回复有
      // 成百上千次增量提交，逐次写 sqlite 是没必要的写放大——同一会话至少间隔
      // seqFlushIntervalMs 才写一次。这里不推进基线 seq，下一次触发仍会走到这里；
      // 终态（phase 变化）走下面的必写路径，所以 updatedAt 最多晚一个间隔。
      const now = Date.now();
      if (now - entry.lastSeqFlushAt < seqFlushIntervalMs) return;
      entry.lastSeqFlushAt = now;
      await persistRow(sessionId, entry, snapshot, summary);
      return;
    }
    const persisted = await persistRow(sessionId, entry, snapshot, summary);
    const wasTerminal = isTerminalPhase(last.phase);
    const nowTerminal = isTerminalPhase(summary.phase);
    entry.lastSummary = summary;
    const reason =
      opts.desiredReason ?? (phaseChanged ? "task_status_changed" : "task_title_changed");
    const sig = summarySig(summary);
    if (entry.lastBroadcastSig === sig) return; // 命令路径与 listener 路径重复保护。
    entry.lastBroadcastSig = sig;
    const unread = nowTerminal ? unreadSignalOf(summary.phase) : undefined;
    // 广播 payload：以持久行（title 经 repo 的 custom 保护、壳状态保留）为底，覆盖
    // 行投影表达不了的字段——rowToMeta.status 只反映 cli_last_outcome（终态），
    // running/prewarming 的进行中状态只随事件 payload 携带（行内 lastOutcome 为空）。
    const broadcastMeta: ZCodeTaskMeta = {
      ...persisted,
      ...(statusOfPhase(summary.phase) !== undefined
        ? { status: statusOfPhase(summary.phase) }
        : {}),
      ...(snapshot.control.lastError !== null
        ? {
            lastError: {
              message: snapshot.control.lastError.message,
              ...(snapshot.control.lastError.code !== ""
                ? { code: snapshot.control.lastError.code }
                : {}),
            },
          }
        : {}),
    };
    deps.emitChanged(
      workspaceTarget(entry.workspace, sessionId),
      broadcastMeta,
      reason,
      ...(unread !== undefined ? [{ unreadSignal: unread }] : []),
    );
    if (nowTerminal && !wasTerminal) {
      // 终态 = prompt ready 边界（手机端命令队列续发下一条）。
      deps.notifyReady(
        {
          ...workspaceTarget(entry.workspace, sessionId),
          sessionId,
        },
        { failed: summary.phase === "error" },
      );
    }
  }

  /** 行落库（applyCliFacts；行时间取 runtime 的 meta/最近提交时间，无时钟漂移）。 */
  async function persistRow(
    sessionId: string,
    entry: RegistryEntry,
    snapshot: ConversationSnapshot,
    summary: RowSummary,
  ): Promise<ZCodeTaskMeta> {
    const runtime = deps.pool.forSession(sessionId);
    if (runtime === undefined) throw new Error(`harness runtime gone: ${sessionId}`);
    const sessionMeta = runtime.getSessionMeta(sessionId);
    const createdAt = sessionMeta?.createdAt ?? Date.now();
    const lastActivityAt = runtime.getLastActivityAt(sessionId) ?? createdAt;
    const status = statusOfPhase(summary.phase);
    const lastOutcome = outcomeOfPhase(summary.phase);
    const lastError = snapshot.control.lastError;
    const meta: ZCodeTaskMeta = {
      taskId: sessionId,
      traceId: generateTraceId(sessionId),
      title: harnessDisplayTitle(snapshot),
      workspacePath: entry.workspace.workspacePath,
      ...(entry.workspace.workspaceIdentity !== undefined
        ? { workspaceIdentity: entry.workspace.workspaceIdentity }
        : {}),
      createdAt,
      updatedAt: Math.max(lastActivityAt, createdAt),
      mode: "default",
      provider: ZCODE_AGENT_PROVIDER,
      harness: entry.harness,
      ...(status !== undefined ? { status } : {}),
      ...(lastError !== null
        ? {
            lastError: {
              message: lastError.message !== "" ? lastError.message : lastError.source,
              ...(lastError.code !== "" ? { code: lastError.code } : {}),
            },
          }
        : {}),
    };
    return deps.taskIndexRepo.applyCliFacts({
      meta,
      titleSource: summary.titleSource,
      ...(lastOutcome !== undefined ? { lastOutcome } : {}),
    });
  }

  /** per-session 写链：listener 与命令 ACK 共用，保证基线更新与写行的先后一致。 */
  function scheduleSync(
    sessionId: string,
    opts: { force?: boolean; desiredReason?: TaskListReason } = {},
  ): Promise<void> {
    const previous = syncChains.get(sessionId) ?? Promise.resolve();
    const task = previous.then(
      () => syncRow(sessionId, opts),
      () => syncRow(sessionId, opts),
    );
    syncChains.set(
      sessionId,
      task.catch((error: unknown) => {
        log(`sync failed for ${sessionId}: ${errorText(error)}`);
      }),
    );
    return task;
  }

  /**
   * 内部监听挂载（复审 N1）：优先走实例的 subscribeInternal（同样的触发语义但**不
   * 计入活动订阅**——本同步器的 listener 常驻到会话删除，若经路由层 subscribe 挂上
   * 会被池包装层计为下行订阅，空闲回收对任何有已登记会话的实例都不生效）。实例无
   * 该入口时（单测 fake 等非池实现）退回普通 subscribe，行为保持。
   */
  function attachListenerRuntime(
    runtime: HarnessRuntime,
    sessionId: string,
    listener: () => void,
  ): void {
    const host = runtime as HarnessRuntime & Partial<HarnessInternalListenerHost>;
    if (typeof host.subscribeInternal === "function") {
      host.subscribeInternal(sessionId, listener);
      return;
    }
    runtime.subscribe(sessionId, listener);
  }

  /** 与 attachListenerRuntime 对称的摘除（同一入口语义；缺入口的实现退回 unsubscribe）。 */
  function detachListenerRuntime(
    runtime: HarnessRuntime,
    sessionId: string,
    listener: () => void,
  ): void {
    const host = runtime as HarnessRuntime & Partial<HarnessInternalListenerHost>;
    if (typeof host.unsubscribeInternal === "function") {
      host.unsubscribeInternal(sessionId, listener);
      return;
    }
    runtime.unsubscribe(sessionId, listener);
  }

  function attachListener(sessionId: string): void {
    if (listeners.has(sessionId)) return;
    const runtime = deps.pool.forSession(sessionId);
    if (runtime === undefined) return;
    const listener = (): void => {
      const entry = registry.get(sessionId);
      if (entry === undefined) return;
      if (entry.pendingSync) {
        // 合并窗口内的触发：标记而不是丢弃——终态 delta 可能在链步骤执行期间到达。
        entry.needsResync = true;
        return;
      }
      entry.pendingSync = true;
      void scheduleSync(sessionId)
        .catch(() => undefined)
        .finally(() => {
          entry.pendingSync = false;
          if (entry.needsResync && !disposed) {
            entry.needsResync = false;
            listener();
          }
        });
    };
    attachListenerRuntime(runtime, sessionId, listener);
    listeners.set(sessionId, { runtime, listener });
  }

  function detachListener(sessionId: string): void {
    const registered = listeners.get(sessionId);
    if (registered === undefined) return;
    // 复审 N1：按保存的实例引用摘除——删除会话时 forSession 已解析不到实例，
    // 重新解析会静默漏摘（listener 常驻到实例销毁）。
    detachListenerRuntime(registered.runtime, sessionId, registered.listener);
    listeners.delete(sessionId);
  }

  /**
   * 登记会话（workspace/harness 身份/基线）：行不存在时写首行并广播 task_created；
   * 行已存在（重启后重新打开）只登记与挂 listener，不重复广播。
   */
  async function ensureRegistered(
    sessionId: string,
    workspace: HarnessTaskIndexWorkspace,
  ): Promise<RegistryEntry> {
    const existing = registry.get(sessionId);
    if (existing !== undefined) return existing;
    const runtime = deps.pool.forSession(sessionId);
    const snapshot = runtime?.getSnapshot(sessionId);
    const identity = identityOf(sessionId);
    if (runtime === undefined || snapshot === undefined || identity === undefined) {
      throw new Error(`harness session not loadable for task index: ${sessionId}`);
    }
    const summary = rowSummaryOf(snapshot);
    let announce = false;
    const row = await deps.taskIndexRepo.getTaskMeta(workspaceTarget(workspace, sessionId));
    // 行已存在（重启后重新打开）：初始签名 = 当前摘要——listener 的首帧 diff 不重复
    // 广播；行不存在（首次入库）：签名留空，让首行写入的 task_created 广播放行。
    const entry: RegistryEntry = {
      workspace,
      harness: identity,
      lastSummary: summary,
      lastBroadcastSig: row !== null ? summarySig(summary) : "",
      lastSeqFlushAt: 0,
      pendingSync: false,
      needsResync: false,
    };
    registry.set(sessionId, entry);
    if (row === null) {
      // 首次入库（新任务或重启后行缺失）：写首行（由 syncRow 走同一套 diff/广播/
      // 续发裁决，force 跳过 diff）。
      await scheduleSync(sessionId, { force: true, desiredReason: "task_created" });
      announce = true;
    } else if (isTerminalPhase(summary.phase) && row.status === undefined) {
      // S5：重启后打开「turn 中崩溃」的冷会话——冷恢复收尾的 endTurn(error) 发生在
      // 挂 listener 之前，行还是崩溃前写的无终态状态。登记时发现快照终态与行的
      // 持久状态不一致，补写一次行收敛 status/lastOutcome/lastError（广播被初始
      // 签名去重抑制：UI 订阅拿到的快照已是收敛后的权威状态）。
      await scheduleSync(sessionId, { force: true });
      log(`converged row state for interrupted session ${sessionId}`);
    }
    attachListener(sessionId);
    log(`${announce ? "registered" : "re-registered"} ${sessionId} (harness=${identity.id})`);
    return entry;
  }

  /**
   * 删除收尾：行 tombstone + task_deleted 广播 + 取消登记（listener 一并摘除）+
   * 记入本进程已删集合（H2 的对账拦截依据）+ 移除写链项（S4）。workspace 兜底
   * （H1）：未登记的冷会话删除（重启后从未打开过）没有 registry 条目，用调用方
   * params 的 workspace 地址照样 tombstone 行并广播，不再静默跳过。
   */
  async function removeRow(
    sessionId: string,
    fallbackWorkspace?: HarnessTaskIndexWorkspace,
  ): Promise<void> {
    const entry = registry.get(sessionId);
    const workspace = entry?.workspace ?? fallbackWorkspace;
    detachListener(sessionId);
    registry.delete(sessionId);
    syncChains.delete(sessionId); // S4：写链项随删除清理，不留到下个同 ID 会话。
    if (workspace === undefined) return;
    deletedSessions.remember(sessionId);
    await deps.taskIndexRepo.applyCliDeletion(workspaceTarget(workspace, sessionId));
    deps.emitChanged(workspaceTarget(workspace, sessionId), undefined, "task_deleted");
  }

  /** 命令 ACK 后置处理；失败只记日志（ACK 已成立，不得让调用方重试已成功的命令）。 */
  async function afterCommand(
    params: Parameters<IZCodeAgentService["sendConversationCommandV4"]>[0],
    ack: CommandAck,
    pre: { deleteHarness: boolean },
  ): Promise<void> {
    const envelope: CommandEnvelope = params.envelope;
    if (envelope.type === "createSession") {
      if (ack.status !== "accepted" || ack.result?.type !== "createSession") return;
      const sessionId = ack.result.sessionId;
      // isHarnessSession 判定即「命令被 runtime 接住」：透传 base 的假 ACK 不会登记。
      if (!deps.pool.isHarnessSession(sessionId) || registry.has(sessionId)) return;
      // 首行落库 + task_created 广播：Web 界面草稿首发直发 createSession、不经 task
      // adapter，新任务进侧栏全靠这次广播（见文件头注释）。
      await ensureRegistered(sessionId, workspaceOf(params));
      return;
    }
    if (envelope.type === "renameSession") {
      const sessionId = envelope.sessionId ?? "";
      if (ack.status !== "accepted" || !deps.pool.isHarnessSession(sessionId)) return;
      await ensureRegistered(sessionId, workspaceOf(params));
      // 投影的 renameSession 已把 meta.titleSource 置 custom；force 写行 +
      // task_title_changed 广播（listener 路径经签名去重不会重复广播）。
      await scheduleSync(sessionId, { force: true, desiredReason: "task_title_changed" });
      return;
    }
    if (envelope.type === "deleteSession") {
      const sessionId = envelope.sessionId ?? "";
      if (ack.status !== "accepted") return;
      // 归属判定必须在命令**发出前**取样：删除本身会让 runtime 忘掉该 ID（ACK 后
      // isHarnessSession 恒 false），未登记的冷会话删除也要清行。
      if (!pre.deleteHarness && !registry.has(sessionId)) return;
      // H1：workspace 用调用方 params 兜底——冷会话未登记（无 registry 条目）也要
      // tombstone 行 + 广播。
      await removeRow(sessionId, workspaceOf(params));
    }
  }

  function workspaceOf(params: { workspacePath: string; workspaceIdentity?: string }): {
    workspacePath: string;
    workspaceIdentity?: string;
  } {
    return {
      workspacePath: params.workspacePath,
      ...(params.workspaceIdentity !== undefined
        ? { workspaceIdentity: params.workspaceIdentity }
        : {}),
    };
  }

  /** 批量删除预览的 harness 项：持久化文件字节数作尺寸展示（schema 必填字段齐全）。 */
  async function previewHarnessItem(sessionId: string): Promise<V4SessionDeletionPreviewBatchItem> {
    const bytes = (await deps.pool.forSession(sessionId)?.statSessionBytes(sessionId)) ?? 0;
    return {
      preview: {
        sessionId,
        revision: `harness:${bytes}`,
        sessionIds: [sessionId],
        forks: [],
        retainedArtifacts: [],
        deletedFiles: bytes,
        incomplete: false,
        completed: true,
      },
    };
  }

  /** 批量删除执行的 harness 项：走同一 deleteSession 命令链（幂等 + 行收尾）。 */
  async function executeHarnessItem(
    sessionId: string,
    workspace: HarnessTaskIndexWorkspace,
  ): Promise<void> {
    const envelope: CommandEnvelope = {
      commandId: `harness_delete_${sessionId}_${Date.now()}`,
      clientId: "agent-harness-task-index",
      sessionId,
      type: "deleteSession",
      payload: {},
      issuedAt: Date.now(),
    };
    const ack = await deps.inner.sendConversationCommandV4({
      workspacePath: workspace.workspacePath,
      ...(workspace.workspaceIdentity !== undefined
        ? { workspaceIdentity: workspace.workspaceIdentity }
        : {}),
      envelope,
    });
    if (ack.status !== "accepted") {
      throw new Error(`harness session deletion rejected: ${sessionId} (${ack.status})`);
    }
    await removeRow(sessionId, workspace);
  }

  function disposeSync(): void {
    if (disposed) return;
    disposed = true;
    for (const [sessionId] of listeners) detachListener(sessionId);
    listeners.clear();
    registry.clear();
    syncChains.clear();
    deletedSessions.clear();
  }

  const overrides: Partial<IZCodeAgentService> = {
    sendConversationCommandV4(params) {
      // 删除的归属判定必须在命令发出前取样（删除后 runtime 不再认识该 ID）。
      const pre = {
        deleteHarness:
          params.envelope.type === "deleteSession" &&
          deps.pool.isHarnessSession(params.envelope.sessionId ?? ""),
      };
      const result = deps.inner.sendConversationCommandV4(params);
      return result.then(async (ack) => {
        try {
          await afterCommand(params, ack, pre);
        } catch (error) {
          log(`post-command sync failed (${params.envelope.type}): ${errorText(error)}`);
        }
        return ack;
      });
    },

    subscribeConversationV4(params) {
      const result = deps.inner.subscribeConversationV4(params);
      return result.then(async (ack) => {
        try {
          // 冷会话首次打开：路由层订阅已 loadPersisted，这里补登记与首行（保留
          // task_created 广播——该路径 adapter 不参与，审查修复 S6）。
          if (
            !disposed &&
            deps.pool.isHarnessSession(params.sessionId) &&
            !registry.has(params.sessionId)
          ) {
            await ensureRegistered(params.sessionId, workspaceOf(params));
          }
        } catch (error) {
          log(`subscribe registration failed (${params.sessionId}): ${errorText(error)}`);
        }
        return ack;
      });
    },

    reconcileSessionsIndexV4(params) {
      // H2（审查修复）：本进程删除过的 harness ID 不送 base——删除后 isHarnessSession
      // 变 false，路由层的剔除失效，base 的 existing-only 对账在无 ZCode runtime 的
      // 工作区会抛「runtime is not running」，让已成功的删除对外表现为失败。对这
      // 些 ID 直接回 sessions-index schema 合法的「已删」事实（见 harnessTaskRow 的
      // deletedSessionReconcileFact）。其余 ID 原样交 inner（路由层）。
      const reconcile = deps.inner.reconcileSessionsIndexV4!.bind(deps.inner);
      const deletedHere = params.sessionIds.filter((sessionId) => deletedSessions.has(sessionId));
      if (deletedHere.length === 0) return reconcile(params);
      const remaining = params.sessionIds.filter((sessionId) => !deletedSessions.has(sessionId));
      const deletedFacts = deletedHere.map(deletedSessionReconcileFact);
      if (remaining.length === 0) return Promise.resolve({ sessions: deletedFacts });
      return (async (): Promise<SessionsIndexReconcileResult> => {
        const innerResult = await reconcile({ ...params, sessionIds: remaining });
        return { sessions: [...deletedFacts, ...innerResult.sessions] };
      })();
    },

    previewSessionDeletions(params) {
      const ours = params.items.filter((item) => deps.pool.isHarnessSession(item.sessionId));
      if (ours.length === 0) return deps.inner.previewSessionDeletions!(params);
      const theirs = params.items.filter((item) => !deps.pool.isHarnessSession(item.sessionId));
      return (async () => {
        // 两边并行、按请求顺序合并：base 只收纯非 harness 子批（路由层的整批抛错
        // 分支不会触发）。
        const [baseResults, harnessResults] = await Promise.all([
          theirs.length === params.items.length
            ? deps.inner.previewSessionDeletions!(params)
            : theirs.length > 0
              ? deps.inner.previewSessionDeletions!({ items: theirs })
              : Promise.resolve({ results: [] }),
          Promise.all(ours.map((item) => previewHarnessItem(item.sessionId))),
        ]);
        const results: Array<V4SessionDeletionPreviewBatchItem> = [];
        let harnessIndex = 0;
        let baseIndex = 0;
        for (const item of params.items) {
          if (deps.pool.isHarnessSession(item.sessionId)) {
            const harnessResult = harnessResults[harnessIndex];
            harnessIndex += 1;
            if (harnessResult !== undefined) results.push(harnessResult);
            continue;
          }
          const baseItem = baseResults.results[baseIndex];
          baseIndex += 1;
          if (baseItem !== undefined) results.push(baseItem);
        }
        return { results };
      })();
    },

    executeSessionDeletion(params) {
      if (!deps.pool.isHarnessSession(params.sessionId)) {
        return deps.inner.executeSessionDeletion!(params);
      }
      return (async (): Promise<V4SessionDeletionResult> => {
        // H1：workspace 用调用方 params 兜底（未登记的冷会话删除也要清行）。
        await executeHarnessItem(params.sessionId, params.workspace);
        return {
          sessionId: params.sessionId,
          status: "deleted",
          sessionIds: [params.sessionId],
          retainedArtifacts: 0,
        };
      })();
    },
  };

  const service = new Proxy(deps.inner, {
    get(target, property) {
      if (typeof property !== "string") return Reflect.get(target, property, target);
      if (property === "dispose") return (): void => disposeSync();
      const override = Object.hasOwn(overrides, property)
        ? overrides[property as keyof IZCodeAgentService]
        : undefined;
      if (override !== undefined) {
        return typeof override === "function"
          ? (override as (...args: unknown[]) => unknown).bind(overrides)
          : override;
      }
      const value = Reflect.get(target, property, target);
      // pass：this 必须是 inner（与路由层 facade 的 Proxy 同款 bind）。
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as HarnessTaskIndexSync;
  return service;
}
