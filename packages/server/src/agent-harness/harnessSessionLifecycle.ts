/**
 * harness 会话生命周期回调（从 harnessRuntime 拆出，单文件行数门禁；闭包工厂持有
 * 会话表与连接表，语义与拆分前逐行等价）：
 * - onHarnessExit：连接退出时清理连接表并把同 harness 的会话标记 connectionGone（H2）；
 * - respondClosedInteractions：endTurn 关闭的交互由调用方代答（M2）；
 * - notifyCancelImpl：停止 → session/cancel（连接已亡时幂等跳过）；
 * - notifySessionDeleteBestEffort：删除任务 → session/delete（best effort）。
 *
 * 关闭连接前**不发** session/close（原因见工厂 return 前的注释）。
 */
import { clipForLog } from "./projectionCore.js";
import type { AcpHarnessConnection, AcpHarnessExitInfo } from "./acpConnection.js";
import type { ClosedInteraction } from "./sessionProjection.js";
import type { HarnessSessionRecord } from "./harnessRuntime.js";

/** 连接表条目（harness id → 连接单例）。 */
export interface ConnectionEntry {
  connection: AcpHarnessConnection;
}

export function createHarnessSessionLifecycle(options: {
  sessions: Map<string, HarnessSessionRecord>;
  connections: Map<string, ConnectionEntry>;
  log: (message: string) => void;
}) {
  const { sessions, connections, log } = options;

  function onHarnessExit(
    harnessId: string,
    connection: AcpHarnessConnection,
    info: AcpHarnessExitInfo,
  ): void {
    // H2：只清理自己那一条连接（迟到 exit 不得误删重建后的新连接）。
    if (connections.get(harnessId)?.connection === connection) {
      connections.delete(harnessId);
    }
    for (const record of sessions.values()) {
      if (record.harnessId !== harnessId) continue;
      record.connectionGone = true;
      // 反向请求已由连接层代答 cancelled；本地应答器一并清空。
      record.responders.clear();
      if (record.projection.isTurnRunning()) {
        record.projection.endTurn({
          error: {
            // M1：只放固定文案 + 退出码；stderr 尾部只进 server 日志。
            code: "fault.harness.exited",
            message: `harness exited (code=${String(info.code)} signal=${String(info.signal)})`,
          },
        });
      }
    }
  }

  /** endTurn 关闭的交互由调用方代答：permission→cancelled、userInput→decline（M2）。 */
  function respondClosedInteractions(
    record: HarnessSessionRecord,
    closed: ClosedInteraction[],
  ): void {
    for (const interaction of closed) {
      const responder = record.responders.get(interaction.interactionId);
      if (responder === undefined) continue;
      if (interaction.kind === "permission") {
        responder.respond({ outcome: { outcome: "cancelled" } });
      } else {
        responder.respond({ action: "decline" });
      }
      record.responders.delete(interaction.interactionId);
    }
  }

  async function notifyCancelImpl(record: HarnessSessionRecord): Promise<void> {
    if (record.connectionGone) return; // 连接已亡：turn 已被 endTurn，取消幂等。
    const connection = connections.get(record.harnessId);
    if (connection === undefined) return;
    await connection.connection.notifySessionCancel(record.acpSessionId);
  }

  /**
   * 删除任务时对 harness 的 best-effort 通知（ACP 1.9 session/delete）：连接仍存活
   * 且 harness 握手声明了 delete 才发；连接已亡（connectionGone / 连接表无条目）或
   * 未声明时跳过——绝不为了发通知而重连（重连要拉起进程，比通知本身重且违背删除
   * 的即时性，会话文件反正马上被本地删除）。任何错误只记日志（经 clipForLog 截断），
   * 不影响本地删除流程。
   */
  async function notifySessionDeleteBestEffort(record: HarnessSessionRecord): Promise<void> {
    if (record.connectionGone) return;
    const entry = connections.get(record.harnessId);
    if (entry === undefined || !entry.connection.sessionDeleteCapability) return;
    try {
      await entry.connection.requestSessionDelete(record.acpSessionId);
    } catch (error) {
      log(
        `session/delete notify failed for ${record.sessionId}: ${clipForLog(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
    }
  }

  // 注意：关闭连接前**不要**对会话发 session/close。Claude Code 适配器实测（探测
  // 脚本 .cache/deploy/verify/close-load-probe.mjs，2026-11-29）：session/close 之后
  // 再 session/load 报 Resource not found（JSON-RPC -32002），协议也不保证 close 后
  // 可加载；而本项目所有关闭连接的路径（空闲回收、harness 配置变更/删除、server
  // 退出）都是「会话保留、之后靠重连 + session/load 恢复」的场景。当前产品没有
  // 「显式结束会话且不保留」的操作，close 没有安全的调用点。

  return {
    onHarnessExit,
    respondClosedInteractions,
    notifyCancelImpl,
    notifySessionDeleteBestEffort,
  };
}
