/**
 * harness 入站通知的路由（session/update 反查、permission/elicitation 打开交互）。
 * 从 harnessRuntime 拆出（单文件行数门禁）：闭包工厂持有会话表与 acp 反查索引，
 * 语义与拆分前逐行等价。
 *
 * 排队（产品缺陷修复）：真实 harness 在 session/new 响应后立即推
 * available_commands_update（实测 OpenCode 6ms、Claude Code 11ms），而
 * createHarnessSession 要到 store.create 落盘完成才置 record.ready——这期间到达的
 * session/update 若直接丢弃，只推一次的 harness（OpenCode）的命令目录会永久丢失。
 * 因此 ready=false 期间在 record.queuedUpdates 排队（上限 200 条，超出丢弃并打
 * debug 日志），落盘完成后由 createHarnessSession 按到达顺序回放。
 */
import { randomUUID } from "node:crypto";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { clipForLog } from "./projectionCore.js";
import type { HarnessSessionRecord } from "./harnessRuntime.js";

/** ready=false 期间的 update 队列上限（防失控 harness 刷屏撑爆内存）。 */
const MAX_PENDING_SESSION_UPDATES = 200;

/**
 * 单条 update 的带保护投递（总闸）：harness 坏数据（未经完整校验的嵌套字段等）不能
 * 打断运行时——投影处理异常只记日志（不含 update 内容），该条丢弃，快照与后续通知
 * 不受影响。onSessionUpdate 的 ready 路径与落盘后的排队回放共用：回放中单条失败
 * 不得中断其余排队 update，更不得让 createHarnessSession 向上抛错（否则 store.create
 * 已成功、任务索引已登记，ACK 却 failed，客户端重试会建出第二个任务）。
 */
export function deliverSessionUpdate(
  record: HarnessSessionRecord,
  update: SessionUpdate,
  log: (message: string) => void,
): void {
  try {
    record.projection.applyAcpUpdate(update);
  } catch (error) {
    log(
      `[debug] session/update handler failed (dropped): acpSessionId=${clipForLog(record.acpSessionId)} ` +
        `sessionUpdate=${clipForLog((update as { sessionUpdate?: string }).sessionUpdate)} ` +
        `error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 落盘完成后的排队回放：先取空再逐条投递（防 apply 重入再入队）。单条坏 update
 * 经 deliverSessionUpdate 丢弃（log 一条），不中断其余、不向上抛——此时
 * store.create 已成功、任务索引已登记（onSessionCreated 已调用），抛错会让
 * createHarnessSession 向上失败、ACK failed 与已建任务脱节，客户端重试会建出
 * 第二个任务。
 */
export function replayQueuedUpdates(
  record: HarnessSessionRecord,
  log: (message: string) => void,
): void {
  const queued = record.queuedUpdates;
  record.queuedUpdates = [];
  for (const update of queued) {
    deliverSessionUpdate(record, update, log);
  }
}

export interface HarnessNotificationHandlers {
  onSessionUpdate(acpSessionId: string, update: SessionUpdate): void;
  onPermissionRequest(args: {
    sessionId: string;
    toolCall: { toolCallId: string; title?: string | null; rawInput?: unknown };
    options: readonly {
      optionId: string;
      name: string;
      kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
    }[];
    respond(payload: unknown): void;
  }): void;
  onElicitationRequest(args: {
    sessionId: string;
    request: { message: string; requestedSchema?: unknown };
    respond(payload: unknown): void;
  }): void;
}

export function createHarnessNotificationHandlers(options: {
  sessions: Map<string, HarnessSessionRecord>;
  /** acpSessionId → 对外 sessionId（D1）。 */
  acpIndex: Map<string, string>;
  log: (message: string) => void;
}): HarnessNotificationHandlers {
  const { sessions, acpIndex, log } = options;

  /** harness 通知按 acpSessionId 反查对外会话（D1）。 */
  function recordByAcpSessionId(acpSessionId: string): HarnessSessionRecord | undefined {
    const externalId = acpIndex.get(acpSessionId);
    if (externalId !== undefined) return sessions.get(externalId);
    // 兼容：harness 返回的 ID 与对外 ID 一致（老记录 / 直连 agent）。
    return sessions.get(acpSessionId);
  }

  return {
    onSessionUpdate(acpSessionId, update): void {
      const record = recordByAcpSessionId(acpSessionId);
      if (record === undefined) return;
      // 落盘登记未完成（store.create 在途）：排队，落盘完成后按到达顺序回放。
      if (!record.ready) {
        if (record.queuedUpdates.length >= MAX_PENDING_SESSION_UPDATES) {
          log(
            `[debug] session/update dropped while metadata is being persisted: acpSessionId=${clipForLog(acpSessionId)}`,
          );
          return;
        }
        record.queuedUpdates.push(update);
        return;
      }
      deliverSessionUpdate(record, update, log);
    },

    onPermissionRequest(args): void {
      const record = recordByAcpSessionId(args.sessionId);
      if (record === undefined) {
        args.respond({ outcome: { outcome: "cancelled" } });
        return;
      }
      const interactionId = randomUUID();
      record.projection.openPermissionInteraction({
        interactionId,
        toolCall: args.toolCall,
        options: args.options,
      });
      record.responders.set(interactionId, { respond: args.respond });
    },

    onElicitationRequest(args): void {
      const record = recordByAcpSessionId(args.sessionId);
      if (record === undefined) {
        args.respond({ action: "cancel" });
        return;
      }
      const interactionId = randomUUID();
      record.projection.openUserInputInteraction({ interactionId, request: args.request });
      record.responders.set(interactionId, { respond: args.respond });
    },
  };
}
