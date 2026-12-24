/**
 * harness 会话表 + 连接生命周期（阶段 1 精简版）。
 *
 * ID 语义（D1）：对外会话 ID 由运行时生成（payload.sessionId 过白名单时沿用，否则
 * `sess_<uuid>`）；harness 的 session/new|load 返回值存为 record.acpSessionId（meta
 * 也持久化）。会话表键、持久化文件名、ACK 与全部对外接口只用对外 ID；与 harness
 * 进程通信（prompt/cancel/load）与 harness 通知反查一律用 acpSessionId——harness
 * 返回任意形状/重复的 ID 都不影响 ZCode 侧。
 *
 * 连接生命周期（H2）：每个 harness id 一条 acpConnection 单例（懒启动，初始化
 * Promise 去重——并发首次建会话共用同一次 spawn）；连接 onExit 只清理自己那一条
 * （实例比较），同 harness 全部 running 会话 endTurn(error) 并持久化；已存在会话
 * 保留（可回看），再次 sendText 时按 harness 能力尝试 session/load 恢复，失败只
 * 抛给该会话（不 close 连接、不殃及同 harness 其它会话），ACK 由命令层回
 * fault.command.harnessSessionGone。cwd 固定 defaultCwd（D2：协议要求 Host 拒绝
 * renderer 带来的 cwd，command.ts:96-99）。阶段 1 不做空闲回收、任务索引与 HTTP。
 *
 * 订阅语义：listener 只是「有新 delta」的提示（无参数），内容由 takeDeltas 取走，
 * 避免通知与取走两路重复消费。
 */
import { randomUUID } from "node:crypto";
import type {
  CommandAck,
  CommandEnvelope,
  ConversationDelta,
  ConversationSnapshot,
} from "@zcode/shared/zcode-protocol-v4";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { createAcpHarnessConnection, type AcpHarnessConnection } from "./acpConnection.js";
import { createHarnessCommandHandler } from "./commandHandler.js";
import { normalizeHarnessConfigOptions } from "./harnessOptions.js";
import { pickHarnessModelName } from "./harnessModelOptions.js";
import {
  createHarnessNotificationHandlers,
  replayQueuedUpdates,
} from "./harnessSessionNotifications.js";
import { createHarnessSessionLifecycle, type ConnectionEntry } from "./harnessSessionLifecycle.js";
import {
  createHarnessSessionProjection,
  type HarnessSessionProjection,
} from "./sessionProjection.js";
import {
  isValidHarnessSessionId,
  type HarnessSessionMeta,
  type HarnessSessionStore,
} from "./sessionStore.js";

// 日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（审查修复 S3），内层透传。

export interface HarnessConfig {
  id: string;
  name: string;
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
}

export interface HarnessRuntimeDeps {
  /**
   * 按 id 解析 harness 配置；undefined（未指定）时由调用方决定默认 harness。
   * 返回 undefined = 该 harness 未注册（createSession ACK failed）。
   */
  resolveHarness(id: string | undefined): HarnessConfig | undefined;
  defaultCwd: string;
  store: HarnessSessionStore;
  log?(message: string): void;
  /**
   * 会话生命周期钩子（可选，阶段 2b-1 运行时实例池用）：新会话进内存表
   * （createHarnessSession / loadPersisted 冷恢复）后同步调用，cwd 是会话归属
   * 工作目录（= defaultCwd / meta.cwd），池据此维护「sessionId → 工作区」索引。
   */
  onSessionCreated?(sessionId: string, cwd: string): void;
  /** 会话删除（deleteSessionRecord）后同步调用；池据此摘除归属索引。 */
  onSessionDeleted?(sessionId: string): void;
  /** 连接握手成功后同步调用（认证指引数据面；装配层接到握手登记处）。 */
  onHandshake?(harnessId: string, handshake: { authMethods?: unknown; agentInfo?: unknown }): void;
}

export interface HarnessSessionRecord {
  /** 对外会话 ID（D1）：会话表键、持久化文件名、ACK/对外接口都用它。 */
  readonly sessionId: string;
  readonly harnessId: string;
  readonly harnessName: string;
  /** harness 侧会话 ID（D1）：只用于与 harness 进程通信与通知反查。 */
  readonly acpSessionId: string;
  readonly cwd: string;
  readonly projection: HarnessSessionProjection;
  /** interactionId → 反向请求应答器（连接重建后清空，无法跨恢复）。 */
  responders: Map<string, { respond(payload: unknown): void }>;
  meta: HarnessSessionMeta;
  connectionGone: boolean;
  /**
   * 会话是否完成落盘登记：createHarnessSession 在 store.create 成功后才置 true；
   * false 期间到达的 session/update 在 queuedUpdates 排队（真实 harness 在
   * session/new 响应后 6–11ms 即推 available_commands_update，不排队会永久丢）。
   * 冷恢复（loadPersisted）的记录重放完成后才登记，登记即可用，恒为 true。
   */
  ready: boolean;
  /** ready=false 期间到达的 update 队列；落盘后由 createHarnessSession 取空回放。 */
  queuedUpdates: SessionUpdate[];
  /**
   * 最近一次投影提交时间（任务行 updatedAt 来源；读取链路的时间不再漂移）。
   * 创建时 = meta.createdAt；onProjectionCommit 时推进；冷恢复取持久化文件 mtime
   * （delta 追加即改 mtime，等价「最后一次提交」），fallback meta.createdAt。
   */
  lastActivityAt: number;
}

export interface HarnessSessionSummary {
  sessionId: string;
  harnessId: string;
  harnessName: string;
  phase: ConversationSnapshot["control"]["phase"];
  title: string;
  connectionGone: boolean;
}

export interface HarnessRuntime {
  handleCommand(envelope: CommandEnvelope): Promise<CommandAck>;
  /** listener 只提示「有新 delta」，内容由 takeDeltas 取走。 */
  subscribe(sessionId: string, listener: () => void): void;
  unsubscribe(sessionId: string, listener: () => void): void;
  takeDeltas(sessionId: string): ConversationDelta[];
  getSnapshot(sessionId: string): ConversationSnapshot | undefined;
  listSessions(): Array<HarnessSessionSummary>;
  /** 该 ID 是否是本运行时管理的（内存中、已预热登记或已冷恢复的）harness 会话。 */
  isHarnessSession(sessionId: string): boolean;
  /** 全部 harness 会话的对外 ID（含已预热登记、尚未加载进内存的冷会话）。 */
  listSessionIds(): string[];
  /**
   * 预热完成信号：createHarnessRuntime 启动的 store.list() 扫描落定后 resolve（幂等）。
   * isHarnessSession/listSessionIds 的「已持久化未加载」部分依赖这次扫描。
   */
  warmup(): Promise<void>;
  /**
   * 预热是否已落定（同步查询，幂等）：路由层据此决定对账请求走同步路径（透传分支
   * 返回值原样返回）还是先等预热。失败也算落定（runtime 已记日志）。
   */
  hasWarmupSettled(): boolean;
  /**
   * 已落定 ACK 查询（commands/query 语义）：查不到返回 undefined =「无法确认」，
   * 调用方按 commandQueryItemSchema 的 result:"unknown" 上行，不得伪造成功。
   * sessionId 为 null 时查全局桶（createSession 等 null 会话命令的 ACK 落点）。
   */
  queryAck(sessionId: string | null, commandId: string): CommandAck | undefined;
  /** 冷会话重放进内存；文件不存在 / 损坏时返回 undefined（不造幽灵会话）。 */
  loadPersisted(sessionId: string): Promise<ConversationSnapshot | undefined>;
  /**
   * 会话 meta（harness 身份/createdAt/标题；任务索引同步器的行时间与身份来源）。
   * 只读内存表：会话未加载（纯冷会话）时 undefined。
   */
  getSessionMeta(sessionId: string): HarnessSessionMeta | undefined;
  /** 最近一次投影提交时间；会话不在内存时 undefined。 */
  getLastActivityAt(sessionId: string): number | undefined;
  /** 持久化文件字节数（批量删除预览的尺寸）；文件不存在时 undefined。 */
  statSessionBytes(sessionId: string): Promise<number | undefined>;
  closeAll(): Promise<void>;
  /**
   * 复审 N4：关闭单个 harness 的连接（配置变更/禁用/移除后由 reload 调用——绝不
   * 让旧参数的进程继续服务）。关闭路径与 closeAll 相同：connection.close() 触发
   * onHarnessExit，对该 harness 在途 turn 的会话按 harness 崩溃的既有路径以 error
   * 收尾；连接表摘除后，下次命令按（新）配置重新 spawn。正在 spawn+initialize 的
   * 在途连接一并关闭（initialize 慢至 120 秒，完成后由代次比对废弃）。幂等：无
   * 连接时 no-op。
   */
  closeHarnessConnections(harnessId: string): Promise<void>;
}

/** commandHandler 依赖的 runtime 窄接口（避免暴露订阅表等内部细节）。 */
export interface HarnessCommandRuntime {
  getSession(sessionId: string): HarnessSessionRecord | undefined;
  createHarnessSession(args: {
    sessionId?: string;
    /** createSession.payload.config.harness；用于按 id 解析 harness 并写进快照 config。 */
    harness?: { id: string };
  }): Promise<HarnessSessionRecord>;
  /**
   * 取一条可用连接：连接已丢失时按 harness 能力重建 + session/load；
   * 无法恢复时抛错（message 含 harnessSessionGone 语义）。
   */
  ensureUsableConnection(record: HarnessSessionRecord): Promise<AcpHarnessConnection>;
  notifyCancel(record: HarnessSessionRecord): Promise<void>;
  /** 删除 = 终态：取消在途 turn（不落盘）→ 断开订阅 → 移除会话表与持久化文件。 */
  deleteSessionRecord(sessionId: string): Promise<void>;
  /** 会话归属判定（内存表 ∪ 预热集合）：命令入口按需冷加载的前置判定（M1）。 */
  isHarnessSession(sessionId: string): boolean;
  /** 预热落定信号（命令入口按需冷加载前等待；懒建实例的扫描可能仍在进行）。 */
  warmup(): Promise<void>;
  /** 预热是否已落定（同步查询）：已落定则按需加载无需等待。 */
  hasWarmupSettled(): boolean;
  /** 冷会话重放进内存（命令入口按需加载用）；文件不存在/损坏时 undefined。 */
  loadPersisted(sessionId: string): Promise<ConversationSnapshot | undefined>;
  /** meta 变化（renameSession）追加持久化。 */
  persistMeta(record: HarnessSessionRecord): Promise<void>;
  log(message: string): void;
}

/** 初始化中断错误的兜底前缀；导出给 commandHandler 的 classifyHarnessFailure 避免字符串耦合。 */
export const HARNESS_INIT_INTERRUPTED_PREFIX =
  "fault.command.harnessSessionGone: harness configuration changed while the connection was initializing";

export function createHarnessRuntime(deps: HarnessRuntimeDeps): HarnessRuntime {
  const log = (message: string): void => deps.log?.(message);
  const sessions = new Map<string, HarnessSessionRecord>();
  /** acpSessionId → 对外 sessionId（harness 通知反查；D1）。 */
  const acpIndex = new Map<string, string>();
  const connections = new Map<string, ConnectionEntry>();
  /** 初始化去重闸：并发首次建会话共用同一个 spawn+initialize Promise（H2）。 */
  const connectionInits = new Map<string, Promise<ConnectionEntry>>();
  /**
   * 在途（spawn+initialize 中）的连接：closeAll / closeHarnessConnections 必须连它们
   * 一起关——initialize 慢至 120 秒（npx 首次下载），只遍历 connections 会留孤儿进程。
   */
  const pendingConnections = new Map<string, AcpHarnessConnection>();
  /**
   * 关闭代次（按 harness + 全局停机）：closeHarnessConnections 只递增该 id 的代次（A
   * 初始化期间改 B 不误伤 A）；closeAll 递增停机代次。初始化开始记录快照，完成后
   * wasClosedSince 判断「初始化期间被关闭过」。
   */
  const closeEpochs = new Map<string, number>();
  let closeAllEpoch = 0;
  type CloseEpochSnapshot = { closeAllEpoch: number; epoch: number };
  const wasClosedSince = (snapshot: CloseEpochSnapshot, configId: string): boolean =>
    snapshot.closeAllEpoch !== closeAllEpoch || snapshot.epoch !== (closeEpochs.get(configId) ?? 0);
  const listeners = new Map<string, Set<() => void>>();
  // session/load 恢复的去重闸（同一 record 只跑一次恢复）。
  const restoreInflight = new Map<string, Promise<AcpHarnessConnection>>();
  // 已删除会话：onCommit 丢弃（删除后的 endTurn 收尾不再落盘，M5）。
  const disposed = new Set<string>();
  // 已知 harness 会话 ID（含已持久化、尚未加载进内存的冷会话）：创建时加入、
  // 删除时移除；warmup 用 store.list() 预热——isHarnessSession/listSessionIds
  // 按「内存表 ∪ 该集合」回答，否则重启后冷 harness ID 会被对账原样送往 base
  // 被误标 CLI 孤儿。
  const knownSessionIds = new Set<string>();
  const warmupPromise: Promise<void> = deps.store
    .list()
    .then((metas) => {
      // 预热窗口内已被删除的会话不得被重新加回（否则成为直到重启才消失的幽灵登记）。
      for (const meta of metas) {
        if (!disposed.has(meta.sessionId)) knownSessionIds.add(meta.sessionId);
      }
    })
    // store.list 只在「目录不存在」时返回空；这里的一定是 IO 错误（权限、磁盘），
    // 记录下来——此时所有冷会话都不会被识别，必须留下诊断。
    .catch((error: unknown) => {
      log(`warmup store.list failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  let warmupSettled = false;
  void warmupPromise.then(
    () => {
      warmupSettled = true;
    },
    () => {
      warmupSettled = true;
    },
  );

  function onProjectionCommit(sessionId: string, deltas: readonly ConversationDelta[]): void {
    if (disposed.has(sessionId)) return;
    const record = sessions.get(sessionId);
    if (record !== undefined) record.lastActivityAt = Date.now();
    // 持久化是尽力而为：写失败只记日志，不阻断投影（权威状态在内存）。
    void deps.store.append(sessionId, deltas).catch((error: unknown) => {
      log(
        `persist deltas failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    const set = listeners.get(sessionId);
    if (set !== undefined) {
      for (const listener of set) listener();
    }
  }

  /** harness 通知入站路由（session/update 反查与 ready 排队、permission/elicitation）。 */
  const notifications = createHarnessNotificationHandlers({ sessions, acpIndex, log });

  /** harness 会话生命周期回调（exit 清理/交互代答/取消/删除通知；见 harnessSessionLifecycle）。 */
  const {
    onHarnessExit,
    respondClosedInteractions,
    notifyCancelImpl,
    notifySessionDeleteBestEffort,
  } = createHarnessSessionLifecycle({ sessions, connections, log });

  /** 初始化期间连接被关闭路径关掉（配置热生效 / 停机）：以 harnessSessionGone 语义让本次命令失败。 */
  function harnessInitInterruptedError(configId: string): Error {
    return new Error(`${HARNESS_INIT_INTERRUPTED_PREFIX}: ${configId}`);
  }

  async function spawnAndInitialize(
    config: HarnessConfig,
    // 快照由 ensureConnection 在创建 task 前记录（单一来源；catch 与 task 内检查共用）。
    epochAtStart: CloseEpochSnapshot,
  ): Promise<ConnectionEntry> {
    let connectionInitialized: { authMethods?: unknown; agentInfo?: unknown } | undefined;
    const connection = createAcpHarnessConnection({
      command: config.command,
      args: config.args,
      ...(config.env !== undefined ? { env: config.env } : {}),
      cwd: deps.defaultCwd,
      onSessionUpdate: notifications.onSessionUpdate,
      onPermissionRequest: notifications.onPermissionRequest,
      onElicitationRequest: notifications.onElicitationRequest,
      onExit: (info) => onHarnessExit(config.id, connection, info),
      log,
    });
    // 登记进在途集合（finally 摘除）：初始化窗口内两个关闭路径也能关到这条连接。
    pendingConnections.set(config.id, connection);
    try {
      connectionInitialized = await connection.initialize();
    } catch (error) {
      await connection.close();
      // close 让在途 initialize 先 reject（SDK「connection closed」）：期间被关闭就转 harnessSessionGone。
      if (wasClosedSince(epochAtStart, config.id)) {
        throw harnessInitInterruptedError(config.id);
      }
      throw error;
    } finally {
      pendingConnections.delete(config.id);
    }
    deps.onHandshake?.(config.id, {
      authMethods: connectionInitialized?.authMethods,
      agentInfo: connectionInitialized?.agentInfo,
    });
    return { connection };
  }

  /** 连接单例（H2）：并发去重共用同一初始化；onExit 自己清表。 */
  async function ensureConnection(config: HarnessConfig): Promise<ConnectionEntry> {
    const existing = connections.get(config.id);
    if (existing !== undefined) return existing;
    const inflight = connectionInits.get(config.id);
    if (inflight !== undefined) return inflight;
    const epochAtStart = { closeAllEpoch, epoch: closeEpochs.get(config.id) ?? 0 };
    // 代次检查放进 task 本身：并发等待同一初始化的调用者（return inflight 分支拿到的是
    // 同一个带检查的 task）拿到同一结果。初始化期间被关闭：旧参数进程不进连接表——关掉
    // 并让本次命令失败，下次按新配置重新 spawn。
    const task = spawnAndInitialize(config, epochAtStart).then(async (entry) => {
      if (wasClosedSince(epochAtStart, config.id)) {
        await entry.connection.close();
        throw harnessInitInterruptedError(config.id);
      }
      return entry;
    });
    connectionInits.set(config.id, task);
    try {
      const entry = await task;
      connections.set(config.id, entry);
      return entry;
    } finally {
      connectionInits.delete(config.id);
    }
  }

  async function ensureUsableConnection(
    record: HarnessSessionRecord,
  ): Promise<AcpHarnessConnection> {
    if (!record.connectionGone) {
      const existing = connections.get(record.harnessId);
      if (existing !== undefined) return existing.connection;
      // 连接表丢失但 record 未标记（进程内不一致）：按恢复路径走。
    }
    let inflight = restoreInflight.get(record.sessionId);
    if (inflight !== undefined) return inflight;
    inflight = (async () => {
      const config = deps.resolveHarness(record.harnessId);
      if (config === undefined) {
        throw new Error("fault.command.harnessSessionGone: harness no longer registered");
      }
      const { connection } = await ensureConnection(config);
      try {
        const loaded = await connection.requestSessionLoad(record.cwd, record.acpSessionId);
        // 恢复成功只标记当前会话：session/load 只让 harness 认识本 record 的 ACP 会话，
        // 兄弟会话的 ACP 会话 harness 并不认识——顺带标回会让兄弟发送时跳过 session/load
        // 直发 prompt 得到 harness 原话；兄弟各自在下次发送时走恢复路径（连接单例共享，H2）。
        record.connectionGone = false;
        if (loaded.modes) {
          record.meta.modes = loaded.modes;
          record.projection.setMode(loaded.modes.currentModeId);
        }
        if (loaded.configOptions !== undefined && loaded.configOptions !== null) {
          const restoredOptions = normalizeHarnessConfigOptions(loaded.configOptions);
          record.meta.configOptions = restoredOptions;
          // 选项目录与模式目录一次写进快照（config.harness.options/modes；幂等去重）。
          record.projection.setHarnessOptions(restoredOptions, loaded.modes);
          const loadedModelName = pickHarnessModelName(restoredOptions);
          if (loadedModelName !== null) {
            // meta.model 同步成 harness 报告的当前模型（setModelName 幂等返回时也更新）。
            record.meta.model = loadedModelName;
            record.projection.setModelName(loadedModelName);
          }
        }
        return connection;
      } catch (error) {
        // H2：session/load 失败只抛给该会话——连接保持单例可用，
        // 同 harness 其它会话（各自的 acp 会话）不受影响。
        throw new Error(
          `fault.command.harnessSessionGone: session/load failed for ${record.acpSessionId}: ${
            error instanceof Error ? error.message : String(error)
          }（请新建任务）`,
        );
      }
    })();
    restoreInflight.set(record.sessionId, inflight);
    try {
      return await inflight;
    } finally {
      restoreInflight.delete(record.sessionId);
    }
  }

  const runtime: HarnessCommandRuntime & Omit<HarnessRuntime, "handleCommand"> = {
    getSession: (sessionId) => sessions.get(sessionId),

    async createHarnessSession({ sessionId: requestedId, harness }): Promise<HarnessSessionRecord> {
      const config = deps.resolveHarness(harness?.id);
      if (config === undefined) {
        throw new Error(
          `fault.command.harnessNotFound: harness not registered: ${harness?.id ?? "(default)"}`,
        );
      }
      // 不凭握手的 authMethods 判定「需要认证」（真实 harness 已登录时也列出认证方式）：直接
      // 新建会话，未登录的 harness 会在这里或首次 prompt 时以 JSON-RPC 错误拒绝，原因原文随
      // ACK 的 message 带给界面。
      const { connection } = await ensureConnection(config);
      const sessionCwd = deps.defaultCwd; // D2：payload.cwd 一律忽略。
      let response;
      try {
        response = await connection.requestSessionNew(sessionCwd);
      } catch (error) {
        // session/new 失败：连接（单例）保留给后续会话复用，错误向上抛（ACK failed）。
        throw new Error(
          `fault.harness.sessionNewFailed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // D1：对外 ID 由运行时生成；harness 的返回值只作内部通信 ID。
      const sessionId =
        requestedId !== undefined && isValidHarnessSessionId(requestedId)
          ? requestedId
          : `sess_${randomUUID()}`;
      if (sessions.has(sessionId)) {
        throw new Error(`fault.command.executionFailed: sessionId already exists: ${sessionId}`);
      }
      // 同 ID 重建：deleteSessionRecord 把 ID 放进 disposed（终态、不复活），重建的
      // 新会话必须从 disposed 摘除，否则 onProjectionCommit 会把它的 delta 静默吞掉
      // （文件只剩 meta、订阅者收不到帧）。安全：deleteSessionRecord 已同步 endTurn，
      // 旧 record 之后不会再提交。
      disposed.delete(sessionId);
      const acpSessionId = response.sessionId;
      const projection = createHarnessSessionProjection({
        sessionId,
        // 投影的 debugLog（各分支的 ignored: malformed 诊断）与 commit 的 invalid
        // delta rejected 接进运行时日志；debugLog 调用点全部在异常/忽略路径，正常
        // 分片路径不打日志，不会刷屏。
        log,
        callbacks: {
          onCommit: (deltas) => onProjectionCommit(sessionId, deltas),
          // record 在 setModelName 之前已同步登记进内存表（先登记后落盘，见 record.ready）；
          // 后续 config_option_update 与排队回放触发时 record 已在表内，正常同步。
          onModelNameChanged: (name) => {
            const known = sessions.get(sessionId);
            if (known !== undefined) known.meta.model = name;
          },
          onConfigOptionsChanged: (options) => {
            const known = sessions.get(sessionId);
            if (known !== undefined) known.meta.configOptions = options;
          },
        },
      });
      // M5：meta 必须先于投影的任何 commit 落盘（首行是 delta 的文件会被视为损坏）——
      // setMode 会提交 state.updated，必须在 create 之后调用。
      const modelNameForMeta = pickHarnessModelName(response.configOptions ?? null);
      const meta: HarnessSessionMeta = {
        type: "meta",
        sessionId,
        harnessId: config.id,
        harnessName: config.name,
        cwd: sessionCwd,
        createdAt: Date.now(),
        title: "",
        titleSource: "default",
        acpSessionId,
        ...(response.modes !== undefined && response.modes !== null
          ? { modes: response.modes }
          : {}),
        ...(response.configOptions !== undefined && response.configOptions !== null
          ? { configOptions: response.configOptions }
          : {}),
        ...(modelNameForMeta !== null ? { model: modelNameForMeta } : {}),
      };
      // 通知可能先于落盘到达（真实 harness 在 session/new 响应后 6–11ms 推命令目录）：
      // record 先同步登记（ready=false 期间到达的 update 在 queuedUpdates 排队），
      // store.create 失败则回滚登记并向上抛（ACK failed，不残留幽灵会话）。
      const record: HarnessSessionRecord = {
        sessionId,
        harnessId: config.id,
        harnessName: config.name,
        acpSessionId,
        cwd: sessionCwd,
        projection,
        responders: new Map(),
        meta,
        connectionGone: false,
        lastActivityAt: meta.createdAt,
        ready: false,
        queuedUpdates: [],
      };
      sessions.set(sessionId, record);
      acpIndex.set(acpSessionId, sessionId);
      knownSessionIds.add(sessionId);
      try {
        await deps.store.create(meta);
      } catch (error) {
        sessions.delete(sessionId);
        acpIndex.delete(acpSessionId);
        knownSessionIds.delete(sessionId);
        throw error;
      }
      // 落盘期间被删除（deleteSessionRecord 查到未 ready 的 record 并执行了完整删除）：
      // 不复活。delete 的 rm 可能先进写链、本 create 的写入后到而重建文件，需再删一次。
      if (sessions.get(sessionId) !== record) {
        await deps.store.delete(sessionId).catch(() => {});
        throw new Error(
          `fault.command.executionFailed: session deleted during creation: ${sessionId}`,
        );
      }
      deps.onSessionCreated?.(sessionId, sessionCwd);
      // 落盘完成才置 ready 并写投影初值：排队回放的是 config.harness.commands，
      // 必须在 setHarness 之后，否则会被投影忽略。
      record.ready = true;
      if (modelNameForMeta !== null) projection.setModelName(modelNameForMeta);
      // 外部 harness 身份进快照 config.harness（走 delta；meta 已落盘，M5 时序安全）。
      projection.setHarness({ id: config.id, name: config.name });
      // 会话选项目录与模式目录进快照 config.harness.options/modes（UI 选项菜单数据面）。
      const createdOptions = normalizeHarnessConfigOptions(response.configOptions ?? null);
      if (createdOptions.length > 0 || response.modes !== undefined) {
        projection.setHarnessOptions(createdOptions, response.modes ?? undefined);
      }
      if (response.modes !== undefined && response.modes !== null) {
        projection.setMode(response.modes.currentModeId);
      }
      // 回放落盘期间排队的 update（单条失败不中断其余、不向上抛，见 replayQueuedUpdates）。
      replayQueuedUpdates(record, log);
      return record;
    },

    ensureUsableConnection,

    notifyCancel: notifyCancelImpl,

    async deleteSessionRecord(sessionId): Promise<void> {
      const record = sessions.get(sessionId);
      // 全未知 ID（从未创建/已删除）无状态可清理：跳过登记，防外部重放式调用把
      // disposed 集合与文件 IO 无界放大；冷会话（已知集合命中）继续走完整删除。
      if (record === undefined && !knownSessionIds.has(sessionId)) {
        // H1：池按 forSession 懒建实例时，本实例的 store.list() 预热可能尚未落定
        // ——此时「已持久化的冷会话」会被误判成未知 ID 而跳过（文件留着、ACK 仍
        // accepted，二次删除才生效）。先等预热落定再判定；真正未知的 ID 维持原判。
        await warmupPromise;
        if (!knownSessionIds.has(sessionId)) return;
      }
      // M5：删除是终态——先登记 disposed 让 endTurn 收尾不落盘，再取消在途 turn。
      disposed.add(sessionId);
      deps.onSessionDeleted?.(sessionId);
      listeners.delete(sessionId);
      sessions.delete(sessionId);
      knownSessionIds.delete(sessionId);
      if (record !== undefined) {
        acpIndex.delete(record.acpSessionId);
        const closed = record.projection.isTurnRunning()
          ? record.projection.endTurn({ stopReason: "cancelled" })
          : [];
        try {
          await notifyCancelImpl(record);
        } catch (error) {
          log(
            `cancel on delete failed for ${sessionId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        respondClosedInteractions(record, closed);
        record.responders.clear();
        // harness 侧删除通知（session/delete，best effort，见 notifySessionDeleteBestEffort）。
        await notifySessionDeleteBestEffort(record);
      }
      await deps.store.delete(sessionId);
    },

    async persistMeta(record): Promise<void> {
      await deps.store.appendMeta(record.meta);
    },

    log,

    subscribe(sessionId, listener): void {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(listener);
    },

    unsubscribe(sessionId, listener): void {
      listeners.get(sessionId)?.delete(listener);
    },

    takeDeltas: (sessionId) => sessions.get(sessionId)?.projection.takeDeltas() ?? [],

    getSnapshot: (sessionId) => sessions.get(sessionId)?.projection.getSnapshot(),

    listSessions(): Array<HarnessSessionSummary> {
      const result: Array<HarnessSessionSummary> = [];
      for (const record of sessions.values()) {
        const snapshot = record.projection.getSnapshot();
        result.push({
          sessionId: record.sessionId,
          harnessId: record.harnessId,
          harnessName: record.harnessName,
          phase: snapshot.control.phase,
          title: snapshot.meta.title,
          connectionGone: record.connectionGone,
        });
      }
      return result;
    },

    isHarnessSession: (sessionId) => sessions.has(sessionId) || knownSessionIds.has(sessionId),

    listSessionIds: () => [...new Set([...sessions.keys(), ...knownSessionIds])],

    warmup: () => warmupPromise,

    hasWarmupSettled: () => warmupSettled,

    // commandHandler 在 runtime 组装之后创建；查询只在调用期触达，此处闭包安全。
    queryAck: (sessionId, commandId) => commandHandler.queryAck(sessionId, commandId),

    getSessionMeta: (sessionId) => sessions.get(sessionId)?.meta,
    getLastActivityAt: (sessionId) => sessions.get(sessionId)?.lastActivityAt,
    statSessionBytes: (sessionId) => deps.store.statBytes(sessionId),

    async loadPersisted(sessionId): Promise<ConversationSnapshot | undefined> {
      const existing = sessions.get(sessionId);
      if (existing !== undefined) return existing.projection.getSnapshot();
      const projection = createHarnessSessionProjection({
        sessionId,
        // 同 createHarnessSession：投影的 ignored/malformed 诊断接进运行时日志。
        log,
        callbacks: {
          onCommit: (deltas) => onProjectionCommit(sessionId, deltas),
          onModelNameChanged: (name) => {
            // 投影先于 record 创建，回调触发时 record 可能尚未进内存表；只在已登记时同步。
            const known = sessions.get(sessionId);
            if (known !== undefined) known.meta.model = name;
          },
        },
      });
      const { meta, replayedDeltas, mtimeMs } = await deps.store.replay(sessionId, projection);
      // M5：文件不存在 / 首行非 meta / 全是坏行 → 不复活任何幽灵会话。
      if (meta === undefined) {
        if (replayedDeltas > 0) {
          log(`replay produced ${replayedDeltas} deltas without meta for ${sessionId}; ignoring`);
        }
        return undefined;
      }
      // 与 setHarness 补写同一个幂等思路：只在旧文件缺 model delta（config.model 仍是
      // 占位值）时才用 meta.model 兜底；无条件 setModelName 会把换过的模型写回创建时值并多落盘。
      if (projection.getSnapshot().config.model === "harness" && meta.model !== undefined) {
        projection.setModelName(meta.model);
      }
      // 快照已带真实模型（旧文件换过模型但 meta 行是旧值）时同步内存 meta.model：
      // 之后 rename 等追加 meta 行时不会把旧模型写回去。
      if (projection.getSnapshot().config.model !== "harness") {
        meta.model = projection.getSnapshot().config.model;
      }
      // 阶段 1 的持久化文件没有 setHarness 的 delta（重放后 config.harness undefined）；
      // meta 里带 harnessId 时补写 config.harness——onCommit 会把该 delta 追加落盘，
      // 之后再次重放命中幂等（config.harness 已存在不再写）。
      if (projection.getSnapshot().config.harness === undefined) {
        projection.setHarness({
          id: meta.harnessId,
          ...(meta.harnessName !== "" ? { name: meta.harnessName } : {}),
        });
      }
      // 冷恢复补写选项目录/模式目录：重放出来的快照是权威（会话内切换过的 currentValue
      // 已在 delta 里），meta 只是快照缺键时的初值——无条件补写会把切换过的选项/模式
      // 回退成创建时的值（与上面 meta.model 的守卫同一思路）。缺键才补写。
      const harnessConfig = projection.getSnapshot().config.harness;
      const persistedOptions =
        harnessConfig?.options === undefined &&
        meta.configOptions !== undefined &&
        meta.configOptions !== null
          ? normalizeHarnessConfigOptions(meta.configOptions)
          : [];
      const persistedModes = harnessConfig?.modes === undefined ? meta.modes : undefined;
      if (persistedOptions.length > 0 || persistedModes !== undefined) {
        projection.setHarnessOptions(persistedOptions, persistedModes);
      }
      // 加载完成后让 meta 与快照当前值对齐（只改内存，同 meta.model 的做法）。
      const alignedHarness = projection.getSnapshot().config.harness;
      if (alignedHarness !== undefined) {
        meta.configOptions = alignedHarness.options;
        meta.modes = alignedHarness.modes;
      }
      const record: HarnessSessionRecord = {
        sessionId,
        harnessId: meta.harnessId,
        harnessName: meta.harnessName,
        acpSessionId: meta.acpSessionId ?? sessionId,
        cwd: meta.cwd,
        projection,
        responders: new Map(),
        meta,
        connectionGone: true,
        // 冷恢复的记录在重放完成后才登记（无落盘间隙），登记即可用。
        ready: true,
        queuedUpdates: [],
        // 冷恢复的「最近一次提交」取文件 mtime（delta 追加即改 mtime）；读不到时
        // 退 meta.createdAt（不引入时钟漂移）。
        lastActivityAt: mtimeMs ?? meta.createdAt,
      };
      sessions.set(sessionId, record);
      acpIndex.set(record.acpSessionId, sessionId);
      knownSessionIds.add(sessionId);
      deps.onSessionCreated?.(sessionId, meta.cwd);
      // H1：turn 中崩溃的记录重放后 turnHeader 仍 running、canStop=true 无人收尾；
      // 在此统一收尾为 error（含落盘），让会话回到可发送状态。
      if (record.projection.isTurnRunning()) {
        const closed = record.projection.endTurn({
          error: { code: "fault.harness.interrupted", message: "harness interrupted the turn" },
        });
        respondClosedInteractions(record, closed);
      }
      return projection.getSnapshot();
    },

    async closeAll(): Promise<void> {
      // 连在途初始化中的连接一起关；代次比对让在途 task 失败而不是把旧连接放回连接表。
      closeAllEpoch += 1;
      // 注意：这里**不发** session/close——关闭连接的路径都是「会话保留、之后靠重连 +
      // session/load 恢复」的场景；Claude Code 实测 close 后 load 报 Resource not found
      // （探测脚本 .cache/deploy/verify/close-load-probe.mjs，原因详见 harnessSessionLifecycle）。
      const closing = [
        ...[...connections.values()].map((entry) => entry.connection),
        ...pendingConnections.values(),
      ].map((connection) => connection.close());
      connections.clear();
      pendingConnections.clear();
      await Promise.all(closing);
    },

    async closeHarnessConnections(harnessId): Promise<void> {
      // 先按 id 登记关闭代次（在途初始化完成后的废弃判定用；只影响该 harness——别的
      // harness 初始化期间改这里的配置不被误伤）。连在途初始化中的连接一起关（否则配置
      // 热生效时找不到连接直接返回，旧参数进程继续服务）。先摘表再 close：onHarnessExit
      // 的同连接比较落空（幂等）；在途 turn 的 error 收尾照常执行。
      closeEpochs.set(harnessId, (closeEpochs.get(harnessId) ?? 0) + 1);
      const entry = connections.get(harnessId);
      const pending = pendingConnections.get(harnessId);
      if (entry === undefined && pending === undefined) return;
      connections.delete(harnessId);
      pendingConnections.delete(harnessId);
      if (entry !== undefined) await entry.connection.close();
      if (pending !== undefined) await pending.close();
    },
  };

  // 幂等缓存与穷举裁决都住在 handler 内部，runtime 生命周期内只创建一次。
  const commandHandler = createHarnessCommandHandler({ runtime });

  return {
    ...runtime,
    handleCommand: (envelope) => commandHandler.handleCommand(envelope),
  };
}
