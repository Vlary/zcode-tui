/**
 * harness 草稿首发的重发幂等决策（纯函数）。
 *
 * 传输错误后「请求可能已到服务端、应答没回来」：用户再点发送时复用同一个 commandId，
 * 命中服务端按 (sessionId, commandId) 的去重缓存（duplicate/原样 ACK），不会创建
 * 第二个任务。文本、所选 harness 或工作区作用域变化说明请求意图变了（换 harness 复用
 * 旧 id 会命中旧 harness 创建的会话，把用户导航到错误智能体；跨工作区复用会导航到
 * 先前工作区的任务）——换新 commandId，旧请求视为放弃，可能的孤儿会话由任务列表
 * 清理，与上游「createSession 预留 sessionId」的口径一致。
 *
 * 结算规则见 settleHarnessFirstSendRecord：只有传输错误（没拿到 ACK）才保留记录；
 * 拿到任何已落定 ACK（含 failed）都清空——服务端对已落定的失败原样重放不再执行，
 * 保留会让「登录后重试」「请重试」类恢复流程失效。
 */
export interface HarnessFirstSendRecord {
  commandId: string;
  text: string;
  harnessId: string;
  /** 工作区作用域键（workspacePath + workspaceIdentity）。 */
  scope: string;
}

/** 本次发送的意图：任一字段变化都要换新 commandId。 */
export interface HarnessFirstSendIntent {
  text: string;
  harnessId: string;
  scope: string;
}

export function resolveHarnessFirstSendCommandId(
  prev: HarnessFirstSendRecord | null,
  intent: HarnessFirstSendIntent,
  newId: () => string,
): { commandId: string; next: HarnessFirstSendRecord } {
  if (
    prev !== null &&
    prev.text === intent.text &&
    prev.harnessId === intent.harnessId &&
    prev.scope === intent.scope
  ) {
    return { commandId: prev.commandId, next: prev };
  }
  const commandId = newId();
  return { commandId, next: { commandId, ...intent } };
}

/** 发送结果：拿到已落定 ACK（任意 status）或传输错误（没拿到 ACK）。 */
export type HarnessFirstSendOutcome = { kind: "ack"; status: string } | { kind: "transport-error" };

/**
 * 发送结束后的记录结算：只有传输错误才保留记录（重发仍复用 commandId，因为请求可能
 * 已在服务端执行）；拿到任何已落定 ACK——accepted/duplicate/failed/rejected/stale/
 * noop——都清空。失败 ACK 保留会让服务端对已落定失败「原样重放不再执行」，登录后
 * 重试、「配置变更请重试」等恢复流程全部失效。
 */
export function settleHarnessFirstSendRecord(
  prev: HarnessFirstSendRecord | null,
  outcome: HarnessFirstSendOutcome,
): HarnessFirstSendRecord | null {
  return outcome.kind === "transport-error" ? prev : null;
}

/**
 * harness 草稿首发的成功判定：服务端按 (sessionId, commandId) 去重后，重命中的请求
 * 返回 duplicate 且 result 原样保留——与 accepted 走同一条成功路径。
 */
export function isHarnessFirstSendAccepted(status: string): boolean {
  return status === "accepted" || status === "duplicate";
}
