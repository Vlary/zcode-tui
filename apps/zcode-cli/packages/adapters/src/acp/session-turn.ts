import { RequestError, type StopReason } from "@agentclientprotocol/sdk";
import {
  ACP_CANCEL_FALLBACK_TIMEOUT_MS,
  promptFallbackTimeoutMs,
  type ZCodeAppServerClient,
} from "./app-server-client.js";
import type { AcpBridgeRuntimeContext } from "./bridge-context.js";
import type { BridgeSessionState } from "./session-events.js";

// ============================================================
// 会话回合的结算面：兜底 timer、终态收尾、退出/销毁清理
// ============================================================
// 从 index.ts 按职责拆出（oxlint 单文件 800 行上限）。这些函数共享一个强约束：
// **必须操作 ctx.sessions 里的当前条目，而不是闭包里捕获的 state**。
//
// 原因（R1）：session/load 的回退冷路径会重新激活同一会话，`activateSessionFromSnapshot`
// 在入表时换成一个继承后的新对象（两者共享同一占位与 promise，见 session-events.ts
// 的 inheritSessionRuntimeState）。兜底计时器在旧对象上落下，回调闭包捕获的自然是
// 旧对象；只清旧对象会让表里的新条目留着占位——该会话此后每个 prompt 都回
// "a prompt is already running for this session"（fork / delete 同样被拒）。
// 因此所有「按 sessionId 找会话」的清理都经 liveSession() 查表。

/** 取当前表里的会话条目；会话已被替换（load 回退）或移除时回落到闭包捕获的对象。 */
export function liveSession(
  ctx: AcpBridgeRuntimeContext,
  sessionId: string,
  fallback: BridgeSessionState,
): BridgeSessionState {
  return ctx.sessions.get(sessionId) ?? fallback;
}

/** 清掉一个会话上的所有兜底 timer（prompt 10min / cancel 10s）。 */
export function clearSessionTimers(ctx: AcpBridgeRuntimeContext, state: BridgeSessionState): void {
  if (state.promptTimeout) {
    clearTimeout(state.promptTimeout);
    ctx.promptTimeouts.delete(state.promptTimeout);
    state.promptTimeout = undefined;
  }
  if (state.cancelTimeout) {
    clearTimeout(state.cancelTimeout);
    state.cancelTimeout = undefined;
  }
}

/** 清掉一个会话的 prompt 占位（含 R3 的回合归属），不动 timer。 */
export function clearPromptPlaceholder(state: BridgeSessionState): void {
  state.promptSettle = undefined;
  state.promptReject = undefined;
  state.promptTurnId = undefined;
}

/**
 * turn 终态统一收尾：清兜底 timer 并结算在途 prompt。failed 用 RequestError
 * reject（客户端能看到失败原因），completed/cancelled 用 stopReason resolve。
 */
export function settleTurn(
  ctx: AcpBridgeRuntimeContext,
  state: BridgeSessionState,
  outcome: { kind: "completed"; stopReason?: StopReason } | { kind: "failed"; errorText?: string },
): void {
  clearSessionTimers(ctx, state);
  state.cancelRequested = false;
  if (outcome.kind === "failed") {
    const reject = state.promptReject;
    clearPromptPlaceholder(state);
    reject?.(
      RequestError.internalError(
        undefined,
        `zcode acp: turn failed: ${outcome.errorText ?? "unknown error"}`,
      ),
    );
    return;
  }
  const settle = state.promptSettle;
  clearPromptPlaceholder(state);
  settle?.(outcome.stopReason ?? "end_turn");
}

/**
 * 在途 prompt 的兜底 timer 与占位（R1/R3）：占位同步落下，回调触发时**查表**操作
 * 当前条目并通知 app-server 停回合。
 *
 * - F3：只清 promptTimeout/占位而不清取消 timer、不复位 cancelRequested，会让残留的
 *   取消计时器把客户端重试的**新** prompt 结算成 cancelled；不通知 app-server 则
 *   回合继续跑、继续改文件，而客户端已被告知失败。
 * - R3：新占位不继承上个回合的归属（promptTurnId=undefined），由本回合的
 *   turn.started 绑定；这样 app-server 迟到的旧终态不会结算它。
 */
export function armPromptPlaceholder(
  ctx: AcpBridgeRuntimeContext,
  sessionId: string,
  state: BridgeSessionState,
  server: ZCodeAppServerClient,
): Promise<StopReason> {
  const promise = new Promise<StopReason>((resolve, reject) => {
    const timeout = setTimeout(() => {
      const live = liveSession(ctx, sessionId, state);
      clearSessionTimers(ctx, live);
      live.cancelRequested = false;
      clearPromptPlaceholder(live);
      // app-server 可能已退出（stdin 已销毁）：停回合只是尽力而为，失败不影响 reject。
      // 必须是**请求**而不是通知——app-server 只处理带 id 的 session/stop，通知形式
      // 被直接忽略（index.ts 的 session/cancel 同口径）。
      void server.request("session/stop", { sessionId }).catch(() => {});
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
    state.promptTurnId = undefined;
  });
  // send 回包到达前（宏任务间隔）终态若先到并 reject，调用方稍后才 await 到它；
  // 先挂一个分支避免途中被当成 unhandled rejection。
  promise.catch(() => {});
  return promise;
}

/**
 * session/cancel 的兜底：10s 内没有 cancelled 终态则按 cancelled 收尾（app-server
 * 可能不再回报终态）。回调同样查表（R1）。
 */
export function armCancelFallback(
  ctx: AcpBridgeRuntimeContext,
  sessionId: string,
  state: BridgeSessionState,
): void {
  state.cancelRequested = true;
  if (state.cancelTimeout) clearTimeout(state.cancelTimeout);
  state.cancelTimeout = setTimeout(() => {
    const live = liveSession(ctx, sessionId, state);
    live.cancelTimeout = undefined;
    if (live.cancelRequested) {
      settleTurn(ctx, live, { kind: "completed", stopReason: "cancelled" });
    }
  }, ACP_CANCEL_FALLBACK_TIMEOUT_MS);
}

/**
 * P5：取消早于回合启动时补发一次 session/stop。
 *
 * app-server 的 session/stop 只 abort 当前回合的 controller（bootstrap
 * server-operations.ts stopSession）：回合还没启动时它是空操作，也不记住这次停止。
 * 客户端在 prompt 刚发出、turn.started 还没到时取消，桥立刻发出的 stop 落空，回合
 * 随后照常启动——只能等取消兜底，期间回合一直在跑。因此「本回合刚启动并认领了
 * 在途占位」（占位之前未绑定、现在绑定到本回合）且 `cancelRequested` 仍为 true 时
 * 补发一次。
 *
 * 判据：`cancelRequested` 只在 settleTurn 与兜底超时回调里复位，所以「本回合启动
 * 时它仍为 true」蕴含「取消发生在本回合启动之前，而那一次 stop 是空操作」。回合
 * 启动之后才到的取消不走这里：那时占位早已绑定（wasBound 为 true），session/cancel
 * 立即发出的那一次 stop 就够了。
 *
 * 还要求取消计时器仍在：计时器与占位同生命周期（clearSessionTimers）。占位撤掉而
 * 标记残留时（session/send 失败的 abortPromptPlaceholder 清占位与计时器、不复位
 * cancelRequested）不得停掉客户端随后重试的新回合。
 *
 * R1：读的是 ctx.sessions 里的当前条目。
 */
export function stopTurnCancelledBeforeStart(
  ctx: AcpBridgeRuntimeContext,
  sessionId: string,
  state: BridgeSessionState,
  wasBound: boolean,
): void {
  const live = liveSession(ctx, sessionId, state);
  if (wasBound || live.promptTurnId === undefined) return;
  if (!live.cancelRequested || live.cancelTimeout === undefined) return;
  // app-server 可能已退出：停回合只是尽力而为，失败不影响取消兜底。
  void ctx.server?.request("session/stop", { sessionId })?.catch(() => {});
}

/** session/send 失败：撤掉占位与兜底 timer（R1 同口径查表）。 */
export function abortPromptPlaceholder(
  ctx: AcpBridgeRuntimeContext,
  sessionId: string,
  state: BridgeSessionState,
): void {
  const live = liveSession(ctx, sessionId, state);
  clearSessionTimers(ctx, live);
  clearPromptPlaceholder(live);
}

/**
 * 把一个会话的在途 prompt 按给定文案 reject 并清占位/timer（退出与销毁共用）。
 */
export function rejectPendingPrompt(
  ctx: AcpBridgeRuntimeContext,
  state: BridgeSessionState,
  message: string,
): void {
  const reject = state.promptReject;
  clearPromptPlaceholder(state);
  clearSessionTimers(ctx, state);
  reject?.(RequestError.internalError(undefined, message));
}
