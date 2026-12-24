import {
  RequestError,
  type CloseSessionResponse,
  type LoadSessionResponse,
  type NewSessionResponse,
  type ResumeSessionResponse,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { basename } from "node:path";
import { ZCodeAppServerClient } from "./app-server-client.js";
import { buildAvailableCommandsUpdate } from "./session-commands.js";
import type { AcpBridgeRuntimeContext } from "./bridge-context.js";
import {
  ACP_FALLBACK_MODE_ID,
  buildConfigOptions,
  buildSessionModes,
  normalizeAdditionalDirectories,
  optionalString,
  readSnapshotSessionCwd,
  readSnapshotSettings,
  statDirectoryFailure,
  toZcodeMcpServers,
  validateSessionCwd,
} from "./session-config.js";
import {
  createBridgeSessionState,
  inheritSessionRuntimeState,
  type BridgeSessionState,
} from "./session-events.js";
import { buildSessionReplayPlan } from "./session-replay.js";
import type { SessionSettingsOps } from "./session-settings.js";

// ============================================================
// 会话生命周期：session/new / load / resume / close 与激活后置（从 index.ts 按职责拆出，行为不变）
// ============================================================
// - new：session/create（workspace 归属约定 + mcpServers/additionalDirectories
//   透传）→ 激活后置；
// - load：ACP 客户端本地不保存消息历史（Zed 只存线程元数据），打开旧线程完全
//   依赖 load 响应之前推送的 session/update 重建。每次调用都回放——
//   · 不在本地会话表：app-server session/resume 拿快照（失败 -32602 带原消息）→
//     激活后置 → 回放快照 messages → 响应；
//   · 已在本地会话表：不再短路返回缓存（旧行为导致客户端空白线程），改发
//     app-server session/read 拿当前消息 → 回放 → 响应；
//   LoadSessionResponse 无 sessionId 字段；并发 load 共用同一 Promise（去重键
//   `load:<id>`，与 resume 的 `resume:<id>` 区分）；read 失败回退冷路径；
// - resume：session/resume（形状同 load）=「同 load 但不回放」：统一发 app-server
//   session/resume 拿快照（app-server 对已激活会话幂等返回缓存 record），冷会话
//   走激活后置、已激活只刷新 settings 缓存，响应后置 available_commands_update；
// - close：转发 app-server（closeSession → closeSessionRuntime →
//   releaseSessionRecord(..., "close")，bootstrap session-residency.ts 70-78 与
//   105-108 行——「只释放 resident runtime，不删除任何持久 session/task 事实」，
//   不会删除产品会话数据），转发后清本地会话表；转发失败只记日志、本地照常清理；
//   本地清理收口在 clearLocalSessionState（session/delete 成功后复用同一段：在途
//   prompt 按 cancelled 结算 + 清兜底 timer + 删会话表条目）；
// - 激活后置：先入会话表（事件可能从 subscribe 后立刻到达），再 subscribe
//   （desktop-continuous 的事件契约假设「连接结束销毁整个承载进程」，本桥每实例
//   独占一个 app-server 子进程并在连接关闭时 kill，假设成立），最后用 create/resume
//   响应建立全量 settings 缓存（server-operations.ts 1277-1283/1622-1625 均不带
//   modelAvailability；read 与 set* 响应硬编码 "current"，故不再发 session/read）
//   并绑定模型（M0）。

/**
 * 会话请求的 workspace 归属引用（session/new|load|resume 与 session/list 共用）：
 * 2026-11-23 workspace 归属修复——workspaceKey 旧取 basename(cwd)，既不是路径也
 * 不是 identity，CLI 侧 session.workspace_id 落成脏键。standalone server 注入
 * buildWorkspaceIdentity 后按仓库 key 约定（identity 优先，本地回落 basename）。
 */
export function workspaceRef(
  ctx: AcpBridgeRuntimeContext,
  requested: string,
): {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
} {
  const workspaceIdentity = ctx.deps.buildWorkspaceIdentity?.(requested);
  return {
    workspacePath: requested,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    workspaceKey: workspaceIdentity || basename(requested) || "workspace",
  };
}

/**
 * 会话本地状态的统一清理（session/close 与 session/delete 成功后共用同一段）：
 * 在途 prompt 按 cancelled 结算（会话没了，回合不可能正常完成）、清兜底 timer
 * （settleTurn 内部先 clearSessionTimers）、删会话表条目。**不碰持久事实**——转发
 * app-server 的 close / 删除会话行由调用方负责；也不碰 planSync（它按会话维度
 * 自带条目，由 index.ts 的注册层在请求返回后 forget，与 close 的既有分工一致）。
 * 幂等：会话不在会话表里时什么都不做。
 */
export function clearLocalSessionState(ctx: AcpBridgeRuntimeContext, sessionId: string): void {
  const state = ctx.sessions.get(sessionId);
  if (!state) return;
  ctx.hooks.settleTurn(state, { kind: "completed", stopReason: "cancelled" });
  ctx.sessions.delete(sessionId);
}

export interface SessionLifecycleOps {
  /**
   * 入会话表 + subscribe + settings 缓存 + 命令目录通知 + 模型绑定。
   * `inheritFrom`（F4）：同一会话重新激活时把运行态（在途 prompt 占位、取消标记、
   * 两个兜底 timer 与五个按 id 的缓存）在**入表之前**继承过去。
   */
  activateSessionFromSnapshot(
    sessionId: string,
    lifecycleSnapshot: unknown,
    requestedCwd?: string,
    inheritFrom?: BridgeSessionState,
  ): Promise<void>;
  /**
   * 放行会话类请求前取「当前」app-server（按需 spawn + await prepareAppServer）：
   * session/list 与 new/load/resume 共用同一条启动路径，启动失败/代际竞态的错误
   * 口径因此一致（见下方 prepareSessionRequest 注释）。
   */
  prepareSessionRequest(requested: string): Promise<ZCodeAppServerClient>;
  sessionLifecycleResponse(
    sessionId: string,
    includeSessionId: boolean,
  ): {
    sessionId?: string;
    modes: { currentModeId: string; availableModes: Array<{ id: string; name: string }> };
    configOptions?: SessionConfigOption[];
  };
  handleNew(context: {
    params: { cwd?: string; mcpServers?: unknown[]; additionalDirectories?: unknown };
  }): Promise<NewSessionResponse>;
  handleLoad(context: {
    params: {
      sessionId?: string;
      cwd?: string;
      mcpServers?: unknown[];
      additionalDirectories?: unknown;
    };
  }): Promise<LoadSessionResponse>;
  handleResume(context: {
    params: {
      sessionId?: string;
      cwd?: string;
      mcpServers?: unknown[];
      additionalDirectories?: unknown;
    };
  }): Promise<ResumeSessionResponse>;
  handleClose(context: { params: { sessionId: string } }): Promise<CloseSessionResponse>;
  /** close / delete 成功后的本地清理（见 clearLocalSessionState；幂等）。 */
  clearLocalSessionState(sessionId: string): void;
}

export function createSessionLifecycle(
  ctx: AcpBridgeRuntimeContext,
  settingsOps: SessionSettingsOps,
): SessionLifecycleOps {
  /**
   * 按（缓存的）settings 构造 new/load 响应；settings 缺省回落 build 且不带
   * configOptions。new 响应必填 sessionId；load 响应（LoadSessionResponse）没有
   * sessionId 字段，includeSessionId=false 时不发。
   */
  const sessionLifecycleResponse = (
    sessionId: string,
    includeSessionId: boolean,
  ): {
    sessionId?: string;
    modes: { currentModeId: string; availableModes: Array<{ id: string; name: string }> };
    configOptions?: SessionConfigOption[];
  } => {
    const settingsState = ctx.sessions.get(sessionId)?.settings;
    const currentModeId = optionalString(settingsState?.mode?.current) ?? ACP_FALLBACK_MODE_ID;
    const configOptions = buildConfigOptions(settingsState);
    return {
      ...(includeSessionId ? { sessionId } : {}),
      modes: buildSessionModes(currentModeId),
      ...(configOptions.length > 0 ? { configOptions } : {}),
    };
  };

  const activateSessionFromSnapshot = async (
    sessionId: string,
    lifecycleSnapshot: unknown,
    requestedCwd?: string,
    inheritFrom?: BridgeSessionState,
  ): Promise<void> => {
    const current = ctx.server;
    if (!current) {
      throw RequestError.internalError(undefined, "zcode acp: app-server is not running");
    }
    // F4：入表**之前**的同一同步段内完成运行态继承——入表之后紧跟 await
    // session/subscribe，此窗口内到达的回合终态与工具事件由 ctx.sessions 里的条目
    // 处理；晚于 activate 返回的迁移会让它们落在空 state 上被丢弃（prompt 只能等
    // 兜底超时、工具终态丢工具名与 diff）。五个 readonly 缓存沿用同一对象。
    const created = createBridgeSessionState(inheritFrom);
    // 会话 cwd 记在桥状态里：tool_call 的 locations / diff 要把工具输入里的相对
    // 路径转成绝对路径（ACP 要求绝对路径），实时转发路径读不到请求参数。
    // 基准以**快照里的会话 cwd** 为准：bootstrap 的 resolveResumeWorkspaceRef
    // （zcode-protocol/workspace.ts:69-85）在请求路径与持久化目录不同时回落到
    // 持久化目录（受管 worktree 会话的执行路径是 worktree，不是请求里的项目主目录），
    // 请求 cwd 只在快照缺字段时兜底。同一函数 :80 还有一条前置分支：请求自带
    // workspaceIdentity 时直接沿用请求路径、不参与上面的路径比较（session-config.ts
    // readSnapshotSessionCwd 的注释记了同一条依据；snapshotCwd 优先在这里同样成立）。
    const snapshotCwd = readSnapshotSessionCwd(lifecycleSnapshot);
    const sessionCwd = snapshotCwd ?? requestedCwd;
    if (sessionCwd) created.cwd = sessionCwd;
    // 另记客户端自己请求的 cwd：session/fork 要接受客户端从 session/list 拿到的
    // 路径（列表回的是请求路径），而上面的 cwd 可能已被快照/持久化目录替换
    // （worktree 会话、load/resume 的路径回落），只认其一会把「list → load → fork」
    // 在 worktree 或大小写漂移场景误拒（见 session-management.ts 的比较注释）。
    if (requestedCwd) created.requestedCwd = requestedCwd;
    ctx.sessions.set(sessionId, created);
    // F5：入表之后的任何一步失败（session/subscribe 被拒、快照读取抛错等）都会留下
    // 一个没有 settings、未绑定模型的半激活条目——会话表里「有」它，后续 prompt 会
    // 走进一个永远不完整的会话。失败时回滚：有继承源则恢复为继承源（运行态搬回
    // 同一套对象，F4 的通道反过来用），否则删除条目；然后重新抛出原错误。
    // bindSessionModelIfUnbound 内部吞错只记日志，不会走到这里。
    try {
      await current.request("session/subscribe", {
        sessionId,
        // desktop-continuous 的事件契约假设「连接结束销毁整个承载进程」；本桥
        // 每实例独占一个 app-server 子进程并在连接关闭时 kill，因此该假设成立。
        deliveryKind: "desktop-continuous",
      });
    } catch (error) {
      rollbackActivation(sessionId, created, inheritFrom);
      throw error;
    }
    const state = ctx.sessions.get(sessionId);
    if (!state) return;
    try {
      // M0：create/resume 的响应本身就是全量 settings 快照（server-operations.ts
      // 1277-1283 createSession → snapshotWithDiagnostics、:1622-1625 resumeSession →
      // snapshot，均不带 modelAvailability → app.listModels() 全量；settings 在响应
      // 顶层 result.settings），直接建缓存，不再发 session/read（read 与 set* 响应
      // 硬编码 modelAvailability:"current"，available 只有当前模型）。
      const settings = readSnapshotSettings(lifecycleSnapshot);
      if (settings) state.settings = settings;
      // A：create/resume 快照携带 slashCommands（zcodeSessionStateSnapshotSchema 可选
      // 键）→ 发一次 available_commands_update。协议侧没有目录变更事件，此后不再推送
      // （已知限制：运行期新增/删除自定义命令不会同步，重新 load 后刷新）。
      // 时序（stdio 线路探针实证）：SDK 在本工厂 handler 的 Promise 结算后才写
      // session/new|load 响应（sdk dist/acp.js:567-573），客户端 SessionUpdateRouter
      // 要等响应处理完才登记 sessionId（sdk dist/acp.js:204、657-675）——同步 notify
      // 会让通知先于响应上线、被路由层按未知会话静默丢弃（SDK ActiveSession 500ms 内
      // 收不到任何更新）。setImmediate 把通知推迟到响应写出之后的宏任务：届时连接未
      // 换代（ctx.client === client）且会话仍在会话表（未被立即 close）才发。
      const commandsUpdate = buildAvailableCommandsUpdate(lifecycleSnapshot);
      if (commandsUpdate) {
        const client = ctx.client;
        setImmediate(function deliverCommandsUpdate() {
          // 会话表复核用对象身份而非 has()：覆盖「close 后又 load 同一 sessionId」——
          // 重新激活会建新的会话条目，迟到的旧激活通知不得发给新会话（新激活自己会发）。
          if (ctx.client !== client || ctx.sessions.get(sessionId) !== state) return;
          // load 回放窗口仍开着（模型绑定慢于窗口 flush，如 setModel 应答慢）：重排到
          // 窗口关闭之后再发，保持「命令目录恒在 load 响应之后」的时序（历史 → 窗口内
          // 实时 → 响应 → 命令目录）；session/new 无窗口，首轮即直发（时序不变）。
          if (ctx.loadReplayBuffers.has(sessionId)) {
            setImmediate(deliverCommandsUpdate);
            return;
          }
          client?.notify("session/update", { sessionId, update: commandsUpdate });
        });
      }
      await settingsOps.bindSessionModelIfUnbound(sessionId, state);
    } catch (error) {
      rollbackActivation(sessionId, created, inheritFrom);
      throw error;
    }
  };

  /**
   * 激活失败的回滚（F5）：只回滚**本次**创建的条目（对象身份复核，避免把并发
   * 激活写进来的新条目删掉）。有继承源时把运行态搬回继承源——继续共享同一套
   * Set/Map 缓存对象，下一位调用方（例如 load 的调用链）看到的仍是同一条会话。
   */
  const rollbackActivation = (
    sessionId: string,
    created: BridgeSessionState,
    inheritFrom: BridgeSessionState | undefined,
  ): void => {
    if (ctx.sessions.get(sessionId) !== created) return;
    if (!inheritFrom) {
      ctx.sessions.delete(sessionId);
      return;
    }
    inheritSessionRuntimeState(inheritFrom, created);
    ctx.sessions.set(sessionId, inheritFrom);
  };

  /**
   * session/load 的历史回放：把快照（messages + todos）折叠成 session/update 逐条
   * 发给客户端。handler 在 return 响应之前同步调用本函数（SDK registerAppRequest：
   * handler Promise 结算后才写响应，dist/acp.js —— 桥内 notify 是同步写，通知
   * 因此先于 load 响应上线，ACP 规范要求回放在响应之前发完）。notice 能力门禁
   * 与 forwardNotification 一致（SDK 要求客户端声明 session.notices 后才可发）；
   * plan_update 无门禁（SDK UNSTABLE，客户端不认也不出错）。
   */
  const sendSessionReplay = (sessionId: string, snapshot: unknown): void => {
    const client = ctx.client;
    if (!client) return;
    // cwd 取自会话状态（activateSessionFromSnapshot 记录）：历史工具输入里的相对
    // 路径要按它转成绝对路径，否则 locations / diff 只能不发。
    const { updates, truncated } = buildSessionReplayPlan(snapshot, {
      cwd: ctx.sessions.get(sessionId)?.cwd,
    });
    const noticesEnabled = ctx.clientCapabilities?.session?.notices != null;
    for (const update of updates) {
      const kind = (update as { sessionUpdate?: string } | undefined)?.sessionUpdate;
      if (kind === "notice" && !noticesEnabled) continue;
      client.notify("session/update", { sessionId, update });
    }
    if (truncated) {
      ctx.deps.log(`zcode acp: session/load replay truncated for ${sessionId}`);
    }
  };

  /**
   * 结束 load 回放窗口：先摘缓冲再同步逐条放行（flush 无 await，期间不会有新事件
   * 入队；摘除后到达的事件恢复直发）。load 成功时缓冲的实时更新排在历史之后、
   * 响应之前；load 失败时同样原样放行（丢弃前先尝试发出），不让窗口内的事件丢失。
   */
  const flushReplayBuffer = (sessionId: string, buffer: Array<Record<string, unknown>>): void => {
    ctx.loadReplayBuffers.delete(sessionId);
    const client = ctx.client;
    for (const update of buffer) client?.notify("session/update", { sessionId, update });
  };

  /**
   * 启动中的 spawn 去重（fork：spawnAppServer 改为可能异步）：并发到达的
   * session/new / session/load 共用同一个启动 Promise，只 spawn 一次；启动失败后
   * 清理该 Promise，让下一次请求重试。成功后 ctx.server 已赋值，后续请求直接复用。
   * 与 loadInflight 同语义：key 不分 cwd——本桥每实例独占一个 app-server 子进程，
   * ctx.server 是单值，启动完成后第二个请求按 ctx.server 复用（旧行为不变）。
   *
   * 清理必须放在赋值之后的 settle handler 里，不能写在启动函数的 catch/finally：
   * spawnAppServer 同步抛错时（bundle 缺失等），async 启动函数的同步段异常处理
   * 先于「把结果赋给 serverStarting」执行，finally 里的清理必然落在赋值之前（白做），
   * 残留的 promise 会吞掉所有后续重试。成功路径同理：settle handler 在赋值之后运行，
   * 此时清缓存才真正生效。
   */
  let serverStarting: Promise<ZCodeAppServerClient> | undefined;

  /**
   * 启动 app-server 并构造 client；async 保证任何异常（含同步抛错）都走 rejected promise。
   *
   * F1：`spawnAppServer` 在 WS 宿主是真实的异步等待（解析 spawn env），其后的
   * cwd 探测（statDirectoryFailure）同样是 await（网络文件系统上可能很慢）。任一
   * 等待期间客户端断开 → dispose() 扑空（ctx.server 仍是 undefined）→ 子进程照常
   * 构造却无人回收。因此 disposed 复核有两层：
   * 1) **最后一个 await 之后的第一条语句**（stat 返回后）——挡掉全部等待窗口；
   * 2) 构造 client 之后再复核——防御性兜底：已销毁则 kill 掉刚构造的 client 并
   *    抛同一个错误，不赋给 ctx.server。当前两层之间没有 await（单线程下不可
   *    插入 dispose），但以后有人在这里加一次 await 时第二层仍能兜住。
   * 错误由 ensureAppServer 的 reject 分支包成 RequestError。
   *
   * F8b：onExit 包一层身份复核——只有仍是 ctx.server 的 client 的退出才生效。旧子
   * 进程迟到的 close（先被换代、再退出）若直接走 handleAppServerExit，会把 ctx.server
   * 与新子进程的会话表一起清掉。
   */
  const startAppServerClient = async (requested: string): Promise<ZCodeAppServerClient> => {
    const spawnSpec = await ctx.deps.spawnAppServer(requested);
    // R2：子进程的工作目录与会话目录解耦。load/resume/list 的 cwd 只校验绝对路径，
    // 允许指向客户端本地路径或已删项目的旧目录（app-server 侧回落到持久化目录）；
    // 直接拿它当 spawn 的 cwd 会 ENOENT 失败。这里异步探测一次，不存在就回退到桥
    // 进程的 cwd——与「app-server 已由别的会话启动、进程 cwd 是另一个目录」同一种
    // 形态，不引入新行为（旧代码在 load 路径上不存在该问题：它原本不校验也不探测，
    // 但 session/new 的存在性校验保证了 new 路径必然可用）。
    const spawnCwd = (await statDirectoryFailure(requested)) ? process.cwd() : requested;
    // F1：disposed 复核必须在**最后一个 await 之后**（见上面的两层说明）。
    if (ctx.disposed) {
      throw new Error("zcode acp: bridge disposed while starting app-server");
    }
    if (spawnCwd !== requested) {
      ctx.deps.log(
        `zcode acp: app-server cwd ${requested} is not a usable directory; spawning in ${spawnCwd}`,
      );
    }
    const client: ZCodeAppServerClient = new ZCodeAppServerClient(
      spawnSpec.command,
      spawnSpec.args,
      spawnCwd,
      {
        onNotification: ctx.hooks.forwardNotification,
        onServerRequest: ctx.hooks.handleServerRequest,
        onExit: (code) => {
          if (ctx.server === client) ctx.hooks.handleAppServerExit(code);
        },
        log: ctx.deps.log,
      },
      spawnSpec.env,
    );
    // F1 第二层：构造之后再复核一次（等待窗口内的 dispose 若漏过上面的检查，
    // 刚起的子进程必须就地回收，且不赋给 ctx.server）。
    if (ctx.disposed) {
      client.kill();
      throw new Error("zcode acp: bridge disposed while starting app-server");
    }
    ctx.server = client;
    return client;
  };

  const ensureAppServer = (requested: string): Promise<ZCodeAppServerClient> => {
    if (ctx.server) return Promise.resolve(ctx.server);
    if (serverStarting === undefined) {
      serverStarting = startAppServerClient(requested).then(
        (client) => {
          // 启动成功的瞬间去重职责移交 ctx.server（后续复用走上面的分支）；缓存必须
          // 在 settle 时清掉，否则 app-server 意外退出（handleAppServerExit 只清
          // ctx.server）后这里残留的 fulfilled promise 会让下一次请求拿到死连接。
          serverStarting = undefined;
          return client;
        },
        (error) => {
          // 失败清掉才有下一次重试（清理放 handler 而非启动函数 finally 的原因见上）。
          serverStarting = undefined;
          throw ctx.hooks.wrapBridgeError(error, "spawn app-server failed");
        },
      );
    }
    return serverStarting;
  };

  /**
   * 每次 session/new / session/load 放行会话请求前的准备步骤，返回放行所用的连接：
   * 1) spawn（或复用）app-server（异步：Web server 宿主在此解析 spawn env，并发
   *    请求经 serverStarting 去重只 spawn 一次）；
   * 2) 注入 prepareAppServer 时（Web server 宿主同步账户模型配置）每次放行前都
   *    await 它——app-server 刚启动的首次调用即启动同步，此后每次调用按核心的
   *    revision 记账去重（配置未变更不重发 updateAccountConfig），让「未登录时
   *    建立的连接，登录后新建会话能看到模型」。回调抛错只记日志不阻断：账户配置
   *    缺席会在 session/prompt 侧报错，不影响 new/load 的建立。
   * 3) R1：放行前必须取「当前」的 ctx.server。app-server 若在 prepare 期间退出，
   *    启动时的旧对象还引用着已销毁的 stdin——写入静默丢弃、登记的 pending 永不
   *    结算（close 事件已触发过，不会再 failAll），调用方永久挂起。连接已换代或
   *    已回收（undefined）一律立即报错，不把会话请求发给旧对象。
   */
  const prepareSessionRequest = async (requested: string): Promise<ZCodeAppServerClient> => {
    const started = await ensureAppServer(requested);
    if (!started) {
      throw RequestError.internalError(undefined, "zcode acp: app-server exited during startup");
    }
    if (ctx.deps.prepareAppServer) {
      try {
        await ctx.deps.prepareAppServer(started);
      } catch (error) {
        ctx.deps.log(
          `zcode acp: prepareAppServer failed (continuing): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const current = ctx.server;
    if (current !== started) {
      throw RequestError.internalError(undefined, "zcode acp: app-server exited during startup");
    }
    return current;
  };

  const handleNew = (context: {
    params: { cwd?: string; mcpServers?: unknown[]; additionalDirectories?: unknown };
  }): Promise<NewSessionResponse> => {
    // F7/R2：cwd 校验（非空、绝对、存在的目录）在 spawn 之前完成。缺省仍回落
    // process.cwd()（既有行为）；带了就必须是一个可用的目录。校验是异步的
    // （stat 不能阻塞常驻 WS 宿主的事件循环），整个 handler 体因此异步化。
    return (async (): Promise<NewSessionResponse> => {
      const cwdCheck = await validateSessionCwd(context.params.cwd, { requireExisting: true });
      if (!cwdCheck.ok) {
        throw RequestError.invalidParams(undefined, cwdCheck.message);
      }
      const requested = cwdCheck.cwd ?? process.cwd();
      // ACP McpServer（stdio/http/sse/acp）→ zcodeProtocolMcpServer（stdio/http|sse）。
      const mcpServers = toZcodeMcpServers(context.params.mcpServers);
      if ("unsupported" in mcpServers) {
        throw RequestError.invalidParams(
          undefined,
          `zcode acp: unsupported mcpServers entry (type ${mcpServers.unsupported}); zcode supports stdio/http/sse`,
        );
      }
      // 额外工作区目录：校验/去重（-32602 在 spawn 之前同步抛出），转发 session/create。
      const additionalDirectories = normalizeAdditionalDirectories(
        context.params.additionalDirectories,
        requested,
      );
      const current = await prepareSessionRequest(requested);
      const created = (await current.request<{
        sessionId?: string;
        session?: { sessionId?: string; id?: string };
      }>("session/create", {
        workspace: workspaceRef(ctx, requested),
        ...(mcpServers.servers.length > 0 ? { mcpServers: mcpServers.servers } : {}),
        ...(additionalDirectories ? { additionalDirectories } : {}),
      })) as { sessionId?: string; session?: { sessionId?: string; id?: string } } | undefined;
      // 真实 create 响应是 snapshot（session.id，无顶层 sessionId）；fixture/旧
      // 形态带顶层 sessionId 或 session.sessionId，逐级兜底。
      const sessionId = created?.sessionId ?? created?.session?.sessionId ?? created?.session?.id;
      if (!sessionId) {
        throw RequestError.internalError(
          undefined,
          "zcode acp: session/create returned no sessionId",
        );
      }
      await activateSessionFromSnapshot(sessionId, created, requested);
      // includeSessionId=true 时 sessionId 恒存在（NewSessionResponse 必填）。
      return sessionLifecycleResponse(sessionId, true) as NewSessionResponse;
    })().catch((error: unknown) => {
      ctx.deps.log(
        `zcode acp: session/new failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw ctx.hooks.wrapBridgeError(error, "session/new failed");
    });
  };

  /**
   * load/resume 共用的冷路径：mcpServers 校验映射 + additionalDirectories（已在
   * handler 入口校验/去重）→ prepare（spawn/复用 app-server）→ app-server
   * session/resume 拿全量快照。app-server 的 resume 对磁盘上存在、
   * 本进程未加载的会话冷恢复（activateSessionForResume，bootstrap
   * server-operations.ts 1517-1620），响应就是完整 snapshot（含 messages[]）；
   * 不存在时报 sessionUnavailable，这里保持 invalidParams + 原消息（errorPrefix
   * 区分 load/resume 两条失败路径的 message）。
   */
  const resumeSnapshot = async (
    sessionId: string,
    requested: string,
    mcpServers: readonly unknown[] | undefined,
    additionalDirectories: readonly string[] | undefined,
    errorPrefix: string,
  ): Promise<unknown> => {
    const mapped = toZcodeMcpServers(mcpServers);
    if ("unsupported" in mapped) {
      throw RequestError.invalidParams(
        undefined,
        `zcode acp: unsupported mcpServers entry (type ${mapped.unsupported}); zcode supports stdio/http/sse`,
      );
    }
    const current = await prepareSessionRequest(requested);
    try {
      return await current.request("session/resume", {
        sessionId,
        workspace: workspaceRef(ctx, requested),
        ...(mapped.servers.length > 0 ? { mcpServers: mapped.servers } : {}),
        ...(additionalDirectories ? { additionalDirectories } : {}),
      });
    } catch (error) {
      // 会话不存在等恢复失败：invalidParams 并带 app-server 的原消息，客户端
      // 能区分「引用了不存在的会话」。
      throw RequestError.invalidParams(
        undefined,
        `zcode acp: ${errorPrefix} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const handleLoad = (context: {
    params: {
      sessionId?: string;
      cwd?: string;
      mcpServers?: unknown[];
      additionalDirectories?: unknown;
    };
  }): Promise<LoadSessionResponse> => {
    const { sessionId, cwd, mcpServers, additionalDirectories } = context.params;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw RequestError.invalidParams(undefined, "zcode acp: session/load requires sessionId");
    }
    const inflight = ctx.loadInflight.get(`load:${sessionId}`);
    if (inflight) return inflight as Promise<LoadSessionResponse>;
    const promise = (async (): Promise<LoadSessionResponse> => {
      // F7/R2：可选 cwd——不带时回落 process.cwd()（既有行为），带了只校验「非空
      // 绝对路径」：存在性不查（客户端本地路径 / 已删项目的旧线程都要能 load，
      // app-server 的 resolveResumeWorkspaceRef 会回落到持久化目录）。异步校验
      // 放在 loadInflight 登记**之前**（去重键在下方登记，校验失败的请求不占用它）。
      const cwdCheck = await validateSessionCwd(cwd, { requireExisting: false });
      if (!cwdCheck.ok) {
        throw RequestError.invalidParams(undefined, cwdCheck.message);
      }
      const requested = cwdCheck.cwd ?? process.cwd();
      // 额外工作区目录：spawn 之前校验（相对路径/空串 → -32602，去重、剔除 cwd）。
      const extraDirectories = normalizeAdditionalDirectories(additionalDirectories, requested);
      let snapshot: unknown;
      const existing = ctx.sessions.get(sessionId);
      // 回放窗口开始：read/resume 的 await 期间 forwardNotification 照常收到实时
      // 事件，直发会排在历史之前（正确顺序：历史 → 窗口内实时 → 响应）。窗口内
      // 该会话的实时 update 由 index.ts 的 emitSessionUpdate 按序缓冲。
      const buffer: Array<Record<string, unknown>> = [];
      ctx.loadReplayBuffers.set(sessionId, buffer);
      try {
        if (existing) {
          // 已激活会话：不再 resume（runtime 已就绪），改发 session/read 拿当前消息
          // 回放。选 read 而非 messages：read 响应就是 zcodeSessionStateSnapshotSchema
          // （与 resume 快照同形，回放代码只处理一种 messages 形状），无分页 cursor
          // 协调，且活跃 record 存在时出协议前会回填历史图片的 data URL
          // （session-mapper.ts hydrateSnapshotFilePartUrl）；session/messages 是
          // backward 分页接口（limit/afterMessageId），要多次调用拼页且冷读不回填。
          // subscribe 已让 app-server 物化 record，read 的 requireSession 必然满足。
          const current = ctx.server;
          if (!current) {
            throw RequestError.internalError(undefined, "zcode acp: app-server is not running");
          }
          try {
            snapshot = await current.request("session/read", { sessionId });
            // read 快照同样是权威的会话 cwd（见 activateSessionFromSnapshot 注释）：
            // 刷新它，随后回放与实时增量都按会话真实目录解析相对路径。
            existing.cwd = readSnapshotSessionCwd(snapshot) ?? requested;
            existing.requestedCwd = requested;
          } catch {
            // read 失败（record 被释放/替换等）：回退冷路径重新激活并取快照；冷
            // 路径也失败才报错（错误码与消息由 resumeSnapshot 统一给 -32602）。
            // F4：把在途 prompt 句柄、取消标记、兜底计时器与五个按 id 的缓存
            // **交给 activate 在入表前继承**——activate 入口的同步段就入表，随后
            // await session/subscribe；此窗口内到达的回合终态/工具事件若落在空
            // state 上会被丢弃（prompt 只能等 10 分钟兜底，工具终态丢工具名与
            // diff）。旧实现把迁移放在 activate 返回之后，恰好晚了一步；回退本身
            // 失败时旧 state 未被覆盖（activate 的回滚会恢复继承源），无需额外处理。
            const previous = ctx.sessions.get(sessionId);
            snapshot = await resumeSnapshot(
              sessionId,
              requested,
              mcpServers,
              extraDirectories,
              "session/load",
            );
            await activateSessionFromSnapshot(sessionId, snapshot, requested, previous);
          }
        } else {
          snapshot = await resumeSnapshot(
            sessionId,
            requested,
            mcpServers,
            extraDirectories,
            "session/load",
          );
          await activateSessionFromSnapshot(sessionId, snapshot, requested);
        }
        // 回放先于响应（handler return 前同步 notify）；available_commands_update
        // 由激活后置的 setImmediate 在响应之后发出（冷路径），已激活路径不重发。
        sendSessionReplay(sessionId, snapshot);
        // 窗口内缓冲的实时更新按序补发：最终顺序 历史 → 窗口内实时 → 响应。
        flushReplayBuffer(sessionId, buffer);
        return sessionLifecycleResponse(sessionId, false) as LoadSessionResponse;
      } catch (error) {
        // load 失败：缓冲的实时更新原样放行（丢弃前先尝试发出）。
        flushReplayBuffer(sessionId, buffer);
        throw error;
      }
    })().catch((error: unknown) => {
      ctx.deps.log(
        `zcode acp: session/load failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw ctx.hooks.wrapBridgeError(error, "session/load failed");
    });
    void promise.then(
      () => ctx.loadInflight.delete(`load:${sessionId}`),
      () => ctx.loadInflight.delete(`load:${sessionId}`),
    );
    ctx.loadInflight.set(`load:${sessionId}`, promise);
    return promise;
  };

  /**
   * session/resume（SDK ResumeSessionRequest，形状与 load 相同）=「同 load 但不
   * 回放」：统一发 app-server session/resume 拿快照（app-server 对已激活会话幂等
   * 返回缓存 record + 全量快照，无回放副作用），冷会话走完整激活后置（subscribe +
   * available_commands_update + 模型绑定），已激活只刷新 settings 缓存、不重复
   * subscribe、不重发 available_commands_update（与 load 的已激活路径一致）。
   * 去重键区分方法（`resume:<id>`）：load/resume 各自并发去重，load 不会拿到在途
   * resume 的 promise 而漏掉回放。
   */
  const handleResume = (context: {
    params: {
      sessionId?: string;
      cwd?: string;
      mcpServers?: unknown[];
      additionalDirectories?: unknown;
    };
  }): Promise<ResumeSessionResponse> => {
    const { sessionId, cwd, mcpServers, additionalDirectories } = context.params;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw RequestError.invalidParams(undefined, "zcode acp: session/resume requires sessionId");
    }
    const inflight = ctx.loadInflight.get(`resume:${sessionId}`);
    if (inflight) return inflight as Promise<ResumeSessionResponse>;
    const promise = (async (): Promise<ResumeSessionResponse> => {
      // F7/R2：可选 cwd——不带时回落 process.cwd()（既有行为），带了只校验「非空
      // 绝对路径」（不查存在性：客户端本地路径 / 已删项目的旧线程都要能 resume）。
      // 异步校验在 loadInflight 登记之前完成。
      const cwdCheck = await validateSessionCwd(cwd, { requireExisting: false });
      if (!cwdCheck.ok) {
        throw RequestError.invalidParams(undefined, cwdCheck.message);
      }
      const requested = cwdCheck.cwd ?? process.cwd();
      // 额外工作区目录：spawn 之前校验（相对路径/空串 → -32602，去重、剔除 cwd）。
      const extraDirectories = normalizeAdditionalDirectories(additionalDirectories, requested);
      const snapshot = await resumeSnapshot(
        sessionId,
        requested,
        mcpServers,
        extraDirectories,
        "session/resume",
      );
      const state = ctx.sessions.get(sessionId);
      if (state) {
        const settings = readSnapshotSettings(snapshot);
        if (settings) state.settings = settings;
        // 已激活路径不重激活：但会话 cwd 仍以本次快照为准刷新（同一会话的持久化
        // 目录是权威，请求 cwd 只兜底）——否则 worktree 会话的相对路径会按项目主
        // 目录解析。
        state.cwd = readSnapshotSessionCwd(snapshot) ?? requested;
        state.requestedCwd = requested;
      } else {
        await activateSessionFromSnapshot(sessionId, snapshot, requested);
      }
      return sessionLifecycleResponse(sessionId, false) as ResumeSessionResponse;
    })().catch((error: unknown) => {
      ctx.deps.log(
        `zcode acp: session/resume failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw ctx.hooks.wrapBridgeError(error, "session/resume failed");
    });
    void promise.then(
      () => ctx.loadInflight.delete(`resume:${sessionId}`),
      () => ctx.loadInflight.delete(`resume:${sessionId}`),
    );
    ctx.loadInflight.set(`resume:${sessionId}`, promise);
    return promise;
  };

  const handleClose = (context: {
    params: { sessionId: string };
  }): Promise<CloseSessionResponse> => {
    const { sessionId } = context.params;
    const state: BridgeSessionState | undefined = ctx.sessions.get(sessionId);
    if (!state) {
      throw RequestError.invalidParams(undefined, "zcode acp: unknown session");
    }
    const current = ctx.server;
    return (async () => {
      if (current) {
        try {
          await current.request("session/close", { sessionId });
        } catch (error) {
          ctx.deps.log(
            `zcode acp: session/close forward failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      // 会话没了，在途 prompt 不可能正常完成：按 cancelled 结算（不再静默 end_turn）。
      clearLocalSessionState(ctx, sessionId);
      return {};
    })();
  };

  return {
    activateSessionFromSnapshot,
    sessionLifecycleResponse,
    prepareSessionRequest,
    handleNew,
    handleLoad,
    handleResume,
    handleClose,
    clearLocalSessionState: (sessionId: string) => clearLocalSessionState(ctx, sessionId),
  };
}
