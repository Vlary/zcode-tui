import {
  agent,
  RequestError,
  type AgentApp,
  type AgentConnection,
  type StopReason,
  type Stream,
} from "@agentclientprotocol/sdk";
import {
  ACP_CANCEL_FALLBACK_TIMEOUT_MS,
  promptFallbackTimeoutMs,
  type AcpClientLike,
  type ClientCapabilitiesWire,
} from "./app-server-client.js";
import {
  createBridgeRuntimeContext,
  type AcpBridgeAgentDeps,
  type AcpBridgeRuntimeContext,
} from "./bridge-context.js";
import {
  ACP_SESSION_MODE_IDS,
  asRecord,
  buildConfigOptions,
  buildPromptPayload,
  optionalString,
  parseModelSelectionValue,
  type PromptPayload,
} from "./session-config.js";
import { createServerRequestHandler } from "./server-requests.js";
import { createSessionSettingsOps } from "./session-settings.js";
import { createSessionLifecycle } from "./session-lifecycle.js";
import { createSessionManagementOps } from "./session-management.js";
import { reduceSessionEvent, type BridgeSessionState } from "./session-events.js";
import { createPlanSyncController, isTodoWriteResultEvent } from "./session-signals.js";
import { createUsageLogSidecar } from "./usage-log.js";

/**
 * B 的 turn 终态等待上限：session/read 是普通 RPC、没有请求级超时（app-server-client
 * 的 pending 只受进程退出/10min prompt 兜底约束），不能让一次挂起的读取把 prompt 的
 * 结算无限拖住。超时后结算照常进行；迟到的 plan 通知仍会发出（数据依旧正确，只是晚
 * 于终态，sendUpdate 会复核会话表）。
 */
const PLAN_SYNC_FLUSH_TIMEOUT_MS = 2000;

// ============================================================
// ACP <-> ZCode Protocol 桥（共享实现，组装层）
// ============================================================
// 把 ACP（Agent Client Protocol）的 agent 侧翻译为 zcode-protocol 的
// `zcode app-server` 子进程（NDJSON over stdio）：
// - 会话/prompt 流正向转发；prompt 挂起等待 zcode 的 turn 终态事件
//   （turn.completed/turn.failed），失败与超时以 RequestError reject，不再静默
//   end_turn；
// - ZCode 事件流经 session-events.ts 的 reduceSessionEvent 折叠为
//   session/update 通知回发（text/reasoning delta、tool_call/tool_call_update
//   全生命周期、notice、usage_update、session_info_update）；
// - interaction/requestPermission 反向请求转 ACP 的 session/request_permission
//   （带必填 toolCall 描述），optionId 应答原样回选；
// - interaction/requestUserInput 反向请求转 ACP 的 elicitation/create（仅当
//   客户端在 initialize 声明 elicitation.form 能力），应答按 interaction-broker
//   的解析键名折叠回 { answers: { question 文本: option.value } }。
//
// 宿主形态（cli 的 `zcode acp` stdio 命令与 @zcode/server 的 /ws/acp WS 端点）
// 通过 createAcpBridgeAgent 注入 streams 与 app-server spawn 命令；每个工厂
// 实例持有独立的 sessions map 与 app-server 子进程，多连接场景按连接分域。
// session/fork 与「在途 prompt」判断只认本连接（别的连接的运行时在本表里看不到）；
// 但 **session/list 与 session/delete 会作用于其它连接创建的持久化会话**——ACP
// 语义如此（客户端删线程就是要删数据），不是本连接运行时泄漏。
//
// 本文件是组装层：共享可变状态收口在 bridge-context.ts，反向请求处理在
// server-requests.ts，settings 合并/模型绑定在 session-settings.ts，会话生命周期
// （new/load/resume/close，load 携带历史回放）在 session-lifecycle.ts；这里保留
// prompt 兜底与终态结算、事件转发、能力声明与 AgentApp 注册。

export type { AcpBridgeAgentDeps, AcpSpawnSpec } from "./bridge-context.js";

export interface AcpBridgeAgent {
  readonly app: AgentApp;
  /** 连接一条 ACP 客户端流；连接关闭后自动回收 app-server 子进程与兜底 timer。 */
  connect(stream: Stream): AgentConnection;
  /** 立即销毁：kill app-server、清 prompt 兜底 timer（连接断开/宿主退出时调用）。 */
  dispose(): void;
}

export function createAcpBridgeAgent(deps: AcpBridgeAgentDeps): AcpBridgeAgent {
  const app: AgentApp = agent({ name: "zcode" });
  const ctx: AcpBridgeRuntimeContext = createBridgeRuntimeContext(deps);

  /** 普通 Error 会被 SDK 序列化成 message "Internal error"（jsonrpc.js:178-192，
   * 原因进 data.details）；统一包成 RequestError.internalError 让客户端看到原因。 */
  const wrapBridgeError = (error: unknown, context: string): Error => {
    if (error instanceof RequestError) return error;
    const message = error instanceof Error ? error.message : String(error);
    return RequestError.internalError(undefined, `zcode acp: ${context}: ${message}`);
  };

  const killAppServer = (): void => {
    const current = ctx.server;
    ctx.server = undefined;
    current?.kill();
  };

  /** 清掉一个会话上的所有兜底 timer（prompt 10min / cancel 10s）。 */
  const clearSessionTimers = (state: BridgeSessionState): void => {
    if (state.promptTimeout) {
      clearTimeout(state.promptTimeout);
      ctx.promptTimeouts.delete(state.promptTimeout);
      state.promptTimeout = undefined;
    }
    if (state.cancelTimeout) {
      clearTimeout(state.cancelTimeout);
      state.cancelTimeout = undefined;
    }
  };

  /**
   * turn 终态统一收尾：清兜底 timer 并结算在途 prompt。failed 用 RequestError
   * reject（客户端能看到失败原因），completed/cancelled 用 stopReason resolve。
   */
  const settleTurn = (
    state: BridgeSessionState,
    outcome:
      | { kind: "completed"; stopReason?: StopReason }
      | { kind: "failed"; errorText?: string },
  ): void => {
    clearSessionTimers(state);
    state.cancelRequested = false;
    if (outcome.kind === "failed") {
      const reject = state.promptReject;
      state.promptReject = undefined;
      state.promptSettle = undefined;
      reject?.(
        RequestError.internalError(
          undefined,
          `zcode acp: turn failed: ${outcome.errorText ?? "unknown error"}`,
        ),
      );
      return;
    }
    const settle = state.promptSettle;
    state.promptSettle = undefined;
    state.promptReject = undefined;
    settle?.(outcome.stopReason ?? "end_turn");
  };

  /** app-server 退出：reject 全部在途 prompt、清 timer、清会话投影。 */
  const handleAppServerExit = (code: number | null): void => {
    ctx.server = undefined;
    planSync.forgetAll();
    for (const state of ctx.sessions.values()) {
      const reject = state.promptReject;
      state.promptReject = undefined;
      state.promptSettle = undefined;
      clearSessionTimers(state);
      reject?.(RequestError.internalError(undefined, "zcode acp: app-server exited"));
    }
    ctx.sessions.clear();
    ctx.deps.log(`zcode acp: app-server exited (${code ?? "unknown"})`);
  };

  const dispose = (): void => {
    if (ctx.disposed) return;
    ctx.disposed = true;
    // 兜底 timer 不清理会在每次断连后残留一个 10min 的 setTimeout，占住事件循环。
    for (const state of ctx.sessions.values()) {
      clearSessionTimers(state);
    }
    ctx.promptTimeouts.clear();
    planSync.forgetAll();
    killAppServer();
  };

  const settingsOps = createSessionSettingsOps(ctx);

  /**
   * 实时 session/update 的统一出口——只覆盖 **app-server 事件转发**：
   * forwardNotification 折叠的更新、state.updated 派生的 mode/config 通知、
   * planSync 的 plan_update/plan_removed 与 turn 终态的 usage_update。session/load
   * 回放窗口内（session-lifecycle 的 loadReplayBuffers 挂起期间）该会话的实时更新
   * 按序缓冲、回放发送完后再 flush，避免「历史 → 实时 → 响应」的顺序被 await 期间
   * 直发的增量打破；窗口外直发。
   *
   * 刻意不接入的两处：set_mode 与 set_config_option 的响应通知（下方 handler 直发）
   * ——它们与对应请求的响应是配对关系，缓冲会让通知晚于该响应到达；客户端在 load
   * 窗口内也不应并发发这两个请求。
   */
  const emitSessionUpdate = (sessionId: string, update: Record<string, unknown>): void => {
    const buffer = ctx.loadReplayBuffers.get(sessionId);
    if (buffer) {
      buffer.push(update);
      return;
    }
    ctx.client?.notify("session/update", { sessionId, update });
  };

  /**
   * B：TodoWrite result →（尾沿去抖）session/read 拉取权威 todos → plan_update /
   * plan_removed 通知。读取在触发时才取「当前」的 ctx.server（app-server 换代/退出
   * 时旧连接的请求直接失败并只记日志）；发送前检查会话仍在会话表——close 与
   * app-server 退出后的在途读取不再打扰客户端。plan_update/plan_removed 是 SDK
   * UNSTABLE 扩展，无能力门禁（客户端不认也不出错）。
   */
  const planSync = createPlanSyncController({
    readSnapshot: async (sessionId) => {
      const current = ctx.server;
      if (!current) {
        throw new Error("app-server is not running");
      }
      return await current.request("session/read", { sessionId });
    },
    sendUpdate: (sessionId, update) => {
      if (!ctx.client || !ctx.sessions.has(sessionId)) return;
      emitSessionUpdate(sessionId, update);
    },
    log: (message) => ctx.deps.log(message),
  });

  /**
   * 逐 turn 用量旁路（ZCODE_ACP_USAGE_LOG）：评测框架按行提取 token 消耗
   * （ACP 的 usage_update 只有上下文占用）。未设置环境变量时 recordTurn 立即返回，
   * 零开销；写失败只告警一次并禁用，不影响 prompt 结算。
   */
  const usageLog = createUsageLogSidecar({ warn: (message) => ctx.deps.log(message) });

  /**
   * app-server `state.updated`（emitStateUpdated，bootstrap server-operations.ts
   * 4503-4519 行：patch 携带本次变更的 settings 或部分字段）→ 刷新会话 settings
   * 缓存。通知的边界：本桥自己发起的 setMode/setModel/setThoughtLevel（reason
   * 分别为 mode_changed/model_changed/thought_level_changed，server-operations.ts
   * 3125-3145）由各 handler 恒发一次通知；这里只处理**其它入口**的变更（reason
   * 不属于上三者），避免与 handler 重复。实测注意：真实链路 mode_changed 的 patch
   * 里 mode.current 仍是旧值（v4 facade 的模式切换异步生效），不可靠，因此 mode
   * 变更通知以 handler 请求的 modeId 为准。session/event 流上没有可用的模式变更
   * 事件：session.updated 是 mapper 的 default 落点且 payload 是宽松 jsonObject
   * （bootstrap session-mapper.ts:1557），不携带可靠的 settings。
   */
  const BRIDGE_MUTATION_REASONS = new Set([
    "mode_changed",
    "model_changed",
    "thought_level_changed",
  ]);
  const handleStateUpdated = (params: unknown): void => {
    const record = asRecord(params);
    if (!ctx.client || record?.scope !== "session") return;
    const sessionId = optionalString(record.sessionId) ?? "";
    const state = ctx.sessions.get(sessionId);
    if (!state) return;
    const patch = asRecord(record.patch);
    if (!patch) return;
    const reason = optionalString(record.reason) ?? "";
    const { modeChanged, configChanged } = settingsOps.mergeSessionSettingsSnapshot(state, {
      settings: patch,
    });
    if (BRIDGE_MUTATION_REASONS.has(reason)) return; // 本桥 handler 负责
    const currentMode = optionalString(state.settings?.mode?.current);
    if (modeChanged && currentMode) {
      emitSessionUpdate(sessionId, {
        sessionUpdate: "current_mode_update",
        currentModeId: currentMode,
      });
    }
    if (configChanged) {
      emitSessionUpdate(sessionId, {
        sessionUpdate: "config_option_update",
        configOptions: buildConfigOptions(state.settings),
      });
    }
  };

  const forwardNotification = (method: string, params: unknown): void => {
    if (method === "state.updated") {
      handleStateUpdated(params);
      return;
    }
    if (method !== "session/event" || !ctx.client) return;
    const envelope = params as { sessionId?: string; type?: string; payload?: unknown };
    const sessionId = envelope.sessionId ?? "";
    const state = ctx.sessions.get(sessionId);
    if (!state) return;
    // 事件折叠在 session-events.ts：wire 上事件类型在 params.type、负载在
    // params.payload（sendProtocolSessionEvent 的 envelope 形状）。
    const reduced = reduceSessionEvent(state, envelope);
    // B：TodoWrite result 不直接映射通知（todos 的权威态只在 session/read 快照里），
    // 安排一次去抖拉取（session-signals.ts createPlanSyncController）。
    if (isTodoWriteResultEvent(envelope)) planSync.schedule(sessionId);
    // M6：SDK 要求客户端声明 session.notices 后 agent 才可发 notice
    // （types.gen.d.ts:3422-3435 "Agents MUST only send notices when the Client
    // advertised ClientSessionCapabilities::notices"）。未声明时丢弃（失败原因
    // 已随 prompt 的 -32603 message 带给客户端）。compaction_update 同为能力门禁
    // 更新（CompactionUpdate 文档要求 ClientSessionCapabilities::compaction），
    // 未声明时丢弃；plan/subagent/available_commands 无门禁（UNSTABLE 但联合里
    // 是合法变体，客户端不认也不出错）。
    const noticesEnabled = ctx.clientCapabilities?.session?.notices != null;
    const compactionEnabled = ctx.clientCapabilities?.session?.compaction != null;
    for (const update of reduced.updates) {
      const kind = (update.update as { sessionUpdate?: string } | undefined)?.sessionUpdate;
      if (!noticesEnabled && kind === "notice") {
        continue;
      }
      if (!compactionEnabled && kind === "compaction_update") {
        continue;
      }
      // reduced.updates 的元素已是 { sessionId, update }（session-events.ts 的
      // sessionUpdate 包装）：这里只取 update 体，外层参数由 emitSessionUpdate 统一
      // 构造（缓冲窗口判断也只认 sessionId）。
      emitSessionUpdate(sessionId, update.update as Record<string, unknown>);
    }
    const turn = reduced.turn;
    if (!turn) return;

    // turn 终态收尾：completed（含 cancelled）按用量策略决定是否补一条
    // usage_update：size 优先取缓存里当前模型的 contextWindow（全量 available 携带），
    // 其次 env / wire 宽松读取；都缺则宁可不发。B 的 plan 同步若还挂着（挂起的去抖
    // timer 或在途读取），先 flush——plan 通知必须不晚于 prompt 的 stopReason 结算
    // （客户端终态后通常停止消费当轮 update）；读取失败在控制器内部吞掉，不阻塞
    // 终态；等待还有 2s 上限（PLAN_SYNC_FLUSH_TIMEOUT_MS），挂起的 session/read 不
    // 得把 prompt 的结算无限拖住。超时后迟到的 plan 通知照发（数据依旧正确，只是晚
    // 于终态）。
    const finalizeTurn = (): void => {
      // flush 等待期间会话可能已被 close（close/exit 路径已把 prompt 按 cancelled/
      // 失败结算）：终态不再属于这个已移除的会话，此时补发 usage_update 会落到客户端
      // 随后 load 的同名会话上，直接放弃（settleTurn 也不能重复结算已清空的占位）。
      if (ctx.sessions.get(sessionId) !== state) return;
      if (turn !== "failed") {
        const size =
          settingsOps.cacheContextWindowSize(state) ??
          ctx.contextWindowSizeFromEnv ??
          reduced.usage?.contextWindowSize;
        const used = reduced.usage?.used;
        if (size !== undefined && used !== undefined) {
          emitSessionUpdate(sessionId, { sessionUpdate: "usage_update", used, size });
        }
        // 用量旁路：在 usage_update 之后、prompt 结算之前落盘（行序 = turn 序）。
        // stopReason 缺省按 end_turn（cancel 路径由 reduceTurnCompleted 给 cancelled）。
        if (reduced.usage?.detail) {
          usageLog.recordTurn(sessionId, reduced.stopReason ?? "end_turn", reduced.usage.detail);
        }
      }
      settleTurn(
        state,
        turn === "failed"
          ? { kind: "failed", errorText: reduced.errorText }
          : { kind: "completed", stopReason: reduced.stopReason },
      );
    };
    if (planSync.hasPendingWork(sessionId)) {
      // race 超时后 flush 的 promise 仍挂着、条目的在途读取未清：不清掉的话
      // hasPendingWork 恒真，此后每回合都等满 2s，后续 TodoWrite 只被标记续期、
      // 不再发起读取——plan 同步永久失效（app-server 存活但不应答时出现；慢而最终
      // 返回的读取会自愈，不受影响）。超时即 forget 该会话的同步条目：迟到的读取
      // 完成后 sendUpdate 因会话条目已清不再续期/发送，下一次 TodoWrite 重新建档并
      // 正常拉取。
      let timedOut = false;
      void Promise.race([
        planSync.flush(sessionId),
        new Promise<void>((resolve) => {
          setTimeout(() => {
            timedOut = true;
            resolve();
          }, PLAN_SYNC_FLUSH_TIMEOUT_MS);
        }),
      ])
        .then(() => {
          if (timedOut) planSync.forget(sessionId);
        })
        .then(finalizeTurn, finalizeTurn);
    } else {
      finalizeTurn();
    }
  };

  const handleServerRequest = createServerRequestHandler(ctx);
  const lifecycle = createSessionLifecycle(ctx, settingsOps);
  const management = createSessionManagementOps(ctx, {
    prepareSessionRequest: lifecycle.prepareSessionRequest,
    activateSessionFromSnapshot: lifecycle.activateSessionFromSnapshot,
    sessionLifecycleResponse: lifecycle.sessionLifecycleResponse,
    clearLocalSessionState: lifecycle.clearLocalSessionState,
  });

  // 行为钩子注册（子模块经 ctx.hooks 消费；任何 app.onRequest 触发前已就绪）。
  ctx.hooks.wrapBridgeError = wrapBridgeError;
  ctx.hooks.clearSessionTimers = clearSessionTimers;
  ctx.hooks.settleTurn = settleTurn;
  ctx.hooks.handleAppServerExit = handleAppServerExit;
  ctx.hooks.forwardNotification = forwardNotification;
  ctx.hooks.handleServerRequest = handleServerRequest;

  app.onRequest(
    "initialize",
    (context: { params: { clientCapabilities?: ClientCapabilitiesWire } }) => {
      // SDK 对 initialize 的 params 走 zod 解析（zInitializeRequest），未声明时
      // clientCapabilities 缺省为 { fs, terminal, auth }——elicitation 未声明即不支持。
      ctx.clientCapabilities = context.params?.clientCapabilities;
      return {
        protocolVersion: 1,
        // 能力矩阵（SDK 1.9.0 types.gen.d.ts InitializeResponse/AgentCapabilities/
        // SessionCapabilities/PromptCapabilities）：只声明有对应实现的能力——
        // - loadSession：session/load 已实现（resume + subscribe + read settings +
        //   历史回放：响应前逐条 session/update 重放快照 messages）；
        // - sessionCapabilities.close：session/close 已实现（转发 app-server 释放
        //   resident runtime + 本地清理）；
        // - sessionCapabilities.resume：session/resume 已实现（同 load 但不回放，
        //   SDK ResumeSessionRequest/Response）；
        // - promptCapabilities.image：image 块映射为 app-server session/send 的
        //   attachments（buildPromptPayload），超限/超大小回 -32602；audio 不声明
        //   （无映射，收到即拒绝）；
        // - promptCapabilities.embeddedContext：声明后 Zed 对文件/符号/选区提及发
        //   resource 块（正文内嵌），文本资源拼入发送内容；未声明时 Zed 降级为
        //   resource_link（正文不内联，zed:// 地址取不到内容）；
        // - sessionCapabilities.additionalDirectories：session/new|load|resume 的
        //   additionalDirectories 转发 app-server（normalizeAdditionalDirectories）；
        // - sessionCapabilities.list：session/list 已实现（app-server session/list
        //   按 workspace 精确过滤，一次取全、无游标；只回 sessionId/cwd/title/
        //   updatedAt，不透传 app-server 的其它字段）；
        // - sessionCapabilities.fork：session/fork 已实现（app-server session/fork
        //   从源会话最后一条助手消息分叉，只作用于本连接已加载的会话；分叉继承源
        //   会话的 workspace/mcpServers，不回放历史）；
        // - sessionCapabilities.delete：session/delete 已实现（v4/command 的
        //   deleteSession：软删除持久会话行 + 释放 resident runtime；只有本连接
        //   加载过的会话才带 workspace，未加载的不带（网关按存储身份冷恢复）；兜底
        //   ACK 不直接判成功，复查 session/list 确认会话已不在才返回）；
        // - mcpCapabilities（http/sse）：不声明——stdio 是 session/new 基线无需
        //   声明，http/sse 虽有映射但端到端语义依赖 app-server 信任检查，不诱导
        //   客户端依赖；
        // - sessionCapabilities.systemPrompt、providers：未实现，一律不声明。
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: {
            close: {},
            resume: {},
            additionalDirectories: {},
            list: {},
            fork: {},
            delete: {},
          },
        },
        agentInfo: { name: "zcode", version: deps.agentVersion },
        authMethods: [],
      };
    },
  );

  app.onRequest(
    "session/new",
    (context: {
      params: { cwd?: string; mcpServers?: unknown[]; additionalDirectories?: unknown };
    }) => lifecycle.handleNew(context),
  );

  app.onRequest(
    "session/prompt",
    (context: { params: { sessionId: string; prompt?: unknown[] } }) => {
      const { sessionId, prompt } = context.params;
      const current = ctx.server;
      const state = ctx.sessions.get(sessionId);
      if (!current || !state) {
        throw RequestError.invalidParams(undefined, "zcode acp: unknown session");
      }
      // 同一会话同时只允许一个在途 prompt：turn 终态信号按会话归并，并发 prompt
      // 会互相吞掉对方的完成事件。
      if (state.promptSettle || state.promptReject) {
        throw RequestError.invalidParams(undefined, "a prompt is already running for this session");
      }
      // M5：内容块校验必须在占位之前——否则 throw 发生在占位已落、try 未进入的
      // 区间，占位与兜底 timer 泄漏，该会话后续 prompt 全部回 "already running"。
      let payload: PromptPayload;
      try {
        payload = buildPromptPayload(prompt);
      } catch (error) {
        if (error instanceof RequestError) throw error;
        throw wrapBridgeError(error, "invalid prompt content");
      }
      // 占位必须在 await 之前同步落下：否则两个并发调用都能通过上面的检查，后者
      // 的回调覆盖前者，前者只能等 10min 兜底超时。
      const stopReasonPromise = new Promise<StopReason>((resolve, reject) => {
        // 兜底超时持有引用：turn 终态、cancel 与连接销毁都会 clearTimeout，避免
        // 断连后残留 timer 长时间占住常驻 server 进程。超时不再静默 end_turn，
        // 而是 reject——事件流丢失属于桥与 app-server 的故障，客户端应当知道。
        const timeout = setTimeout(() => {
          ctx.promptTimeouts.delete(timeout);
          state.promptTimeout = undefined;
          state.promptSettle = undefined;
          state.promptReject = undefined;
          reject(
            RequestError.internalError(
              undefined,
              "zcode acp: turn did not complete before the fallback timeout",
            ),
          );
        }, promptFallbackTimeoutMs());
        ctx.promptTimeouts.add(timeout);
        state.promptTimeout = timeout;
        state.promptSettle = resolve;
        state.promptReject = reject;
      });
      // send 回包到达前（宏任务间隔）终态若先到并 reject，下面才 await 到它；
      // 先挂一个分支避免途中被当成 unhandled rejection。
      stopReasonPromise.catch(() => {});
      return (async (): Promise<{ stopReason: StopReason }> => {
        try {
          const sent = (await current.request<{ accepted?: boolean }>("session/send", {
            sessionId,
            content: payload.content,
            // 请求里没有任何图片时不发 attachments 键（保持既有 wire 形状）。
            ...(payload.attachments ? { attachments: payload.attachments } : {}),
          })) as { accepted?: boolean } | undefined;
          if (!sent?.accepted) {
            throw RequestError.internalError(undefined, "zcode acp: session/send rejected");
          }
        } catch (error) {
          // 没发出去：turn 不会开始，撤掉占位与兜底 timer 再把原因抛给调用方。
          clearSessionTimers(state);
          state.promptSettle = undefined;
          state.promptReject = undefined;
          throw error;
        }
        return { stopReason: await stopReasonPromise };
      })();
    },
  );

  /**
   * session/set_mode（SDK SetSessionModeRequest：{ sessionId, modeId }）→
   * app-server session/setMode（zcodeSessionSetModeParamsSchema：{ sessionId, mode }）。
   * 真实链路 afterStateMutation 先 emit state.updated（通知由 handleStateUpdated
   * 单源发出）再返回 current 快照：这里只刷新缓存（合并保护全量 available），
   * 通知恒由 handler 以请求的 modeId 发出。
   */
  app.onRequest(
    "session/set_mode",
    (context: { params: { sessionId: string; modeId?: string } }) => {
      const { sessionId, modeId } = context.params;
      const state = ctx.sessions.get(sessionId);
      if (!state) {
        throw RequestError.invalidParams(undefined, "zcode acp: unknown session");
      }
      if (
        typeof modeId !== "string" ||
        !ACP_SESSION_MODE_IDS.includes(modeId as (typeof ACP_SESSION_MODE_IDS)[number])
      ) {
        throw RequestError.invalidParams(
          undefined,
          `zcode acp: unknown modeId ${String(modeId)}; available modes: ${ACP_SESSION_MODE_IDS.join(", ")}`,
        );
      }
      const current = ctx.server;
      if (!current) {
        throw RequestError.internalError(undefined, "zcode acp: app-server is not running");
      }
      return (async () => {
        let snapshot: unknown;
        try {
          snapshot = (await current.request("session/setMode", {
            sessionId,
            mode: modeId,
          })) as unknown;
        } catch (error) {
          throw wrapBridgeError(error, "set mode failed");
        }
        settingsOps.mergeSessionSettingsSnapshot(state, snapshot);
        // 通知恒由 handler 以请求的 modeId 发出（真实链路 mode_changed 的
        // state.updated patch 里 mode.current 不可靠，见 handleStateUpdated 注释；
        // handleStateUpdated 对 bridge 自身 reason 不发，故这里单条无重复）。
        ctx.client?.notify("session/update", {
          sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: modeId },
        });
        return {};
      })();
    },
  );

  /**
   * session/set_config_option（SDK 1.9.0 SetSessionConfigOptionRequest：
   * { sessionId, configId, value }）→ app-server session/setModel /
   * session/setThoughtLevel（persistAsWorkspaceLastUsed: false，ACP 客户端的
   * 选择不应污染 workspace 级 lastUsed 记忆）。
   * 响应必填 configOptions（zSetSessionConfigOptionResponse），并补发
   * config_option_update 通知（SDK SessionUpdate 联合 2873-2874 行）。
   */
  app.onRequest(
    "session/set_config_option",
    (context: { params: { sessionId: string; configId?: string; value?: unknown } }) => {
      const { sessionId, configId, value } = context.params;
      const state = ctx.sessions.get(sessionId);
      if (!state) {
        throw RequestError.invalidParams(undefined, "zcode acp: unknown session");
      }
      const current = ctx.server;
      if (!current) {
        throw RequestError.internalError(undefined, "zcode acp: app-server is not running");
      }
      const apply = async (request: { method: string; params: Record<string, unknown> }) => {
        let snapshot: unknown;
        try {
          snapshot = (await current.request(request.method, request.params)) as unknown;
        } catch (error) {
          throw wrapBridgeError(error, "set config option failed");
        }
        // 通知恒由 handler 发出（bridge 自身 reason 的 state.updated 不再发，
        // 见 handleStateUpdated 注释），合并保护全量 available。
        settingsOps.mergeSessionSettingsSnapshot(state, snapshot);
        const configOptions = buildConfigOptions(state.settings);
        ctx.client?.notify("session/update", {
          sessionId,
          update: { sessionUpdate: "config_option_update", configOptions },
        });
        return { configOptions };
      };
      if (configId === "model") {
        // value 约定可逆编码「providerId/modelId[?reasoningLevel=<level>]」（与
        // configOptions.model 的 value 一致），解析回完整 modelSelection。
        const rawValue = typeof value === "string" ? value : "";
        const parsed = parseModelSelectionValue(rawValue);
        if (!parsed) {
          throw RequestError.invalidParams(
            undefined,
            `zcode acp: invalid model config value ${JSON.stringify(rawValue)}; expected "providerId/modelId[?reasoningLevel=<level>]"`,
          );
        }
        return apply({
          method: "session/setModel",
          params: { sessionId, model: parsed, persistAsWorkspaceLastUsed: false },
        });
      }
      if (configId === "thought_level") {
        if (typeof value !== "string" || value.length === 0) {
          throw RequestError.invalidParams(
            undefined,
            "zcode acp: thought_level value must be a string",
          );
        }
        // 未拿到 settings 或 enabled=false 时该配置项从未下发，客户端不应设置。
        if (state.settings?.thoughtLevel?.enabled !== true) {
          throw RequestError.invalidParams(
            undefined,
            "zcode acp: thought_level is not enabled for this session",
          );
        }
        return apply({
          method: "session/setThoughtLevel",
          params: { sessionId, thoughtLevel: value, persistAsWorkspaceLastUsed: false },
        });
      }
      throw RequestError.invalidParams(
        undefined,
        `zcode acp: unsupported config option ${String(configId)}`,
      );
    },
  );

  app.onNotification("session/cancel", (context: { params: { sessionId: string } }) => {
    const { sessionId } = context.params;
    ctx.server?.notify("session/stop", { sessionId });
    const state = ctx.sessions.get(sessionId);
    if (!state || (!state.promptSettle && !state.promptReject)) return;
    // 有在途 prompt：记取消标记；若 10s 内没有收到 cancelled 终态事件则直接按
    // cancelled 收尾（app-server 可能不再回报终态）。
    state.cancelRequested = true;
    if (state.cancelTimeout) clearTimeout(state.cancelTimeout);
    state.cancelTimeout = setTimeout(() => {
      state.cancelTimeout = undefined;
      if (state.cancelRequested) {
        settleTurn(state, { kind: "completed", stopReason: "cancelled" });
      }
    }, ACP_CANCEL_FALLBACK_TIMEOUT_MS);
  });

  app.onRequest("session/close", (context: { params: { sessionId: string } }) =>
    lifecycle.handleClose(context).then((response) => {
      // 会话已从会话表移除：丢弃挂起的 plan 同步（在途读取完成后 sendUpdate 侧
      // 会因会话不在表内而跳过）。
      planSync.forget(context.params.sessionId);
      return response;
    }),
  );
  app.onRequest(
    "session/load",
    (context: {
      params: {
        sessionId?: string;
        cwd?: string;
        mcpServers?: unknown[];
        additionalDirectories?: unknown;
      };
    }) => lifecycle.handleLoad(context),
  );
  app.onRequest(
    "session/resume",
    (context: {
      params: {
        sessionId?: string;
        cwd?: string;
        mcpServers?: unknown[];
        additionalDirectories?: unknown;
      };
    }) => lifecycle.handleResume(context),
  );
  app.onRequest(
    "session/list",
    (context: { params: { cwd?: string | null; cursor?: string | null } }) =>
      management.handleList(context),
  );
  app.onRequest(
    "session/fork",
    (context: {
      params: {
        sessionId?: string;
        cwd?: string;
        mcpServers?: unknown[];
        additionalDirectories?: unknown;
        systemPrompt?: unknown;
      };
    }) => management.handleFork(context),
  );
  app.onRequest("session/delete", (context: { params: { sessionId: string } }) =>
    management.handleDelete(context).then((response) => {
      // 与 session/close 同口径：会话已从会话表移除，丢弃挂起的 plan 同步（在途读取
      // 完成后 sendUpdate 侧会因会话不在表内而跳过）。
      planSync.forget(context.params.sessionId);
      return response;
    }),
  );

  return {
    app,
    connect(stream: Stream): AgentConnection {
      if (ctx.disposed) throw new Error("zcode acp: bridge agent already disposed");
      const connection = app.connect(stream);
      const connectionClient = (connection as unknown as { client: AcpClientLike }).client;
      ctx.client = connectionClient;
      // 连接关闭（客户端断开 / 流结束）即回收本实例的子进程：常驻 server 内
      // 没有这条链路时 app-server 与 resident 会话会在 WS 断开后永久存活。
      void connection.closed.finally(() => {
        if (ctx.client === connectionClient) {
          ctx.client = undefined;
        }
        dispose();
      });
      return connection;
    },
    dispose,
  };
}
