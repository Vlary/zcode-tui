/**
 * V4 命令入口的冷会话按需加载护栏（阶段 2b 审查修复 M1）。
 *
 * 会话寻址命令原本只查内存表：重启后「已持久化但未打开过」的 harness 会话被回
 * fault.command.sessionNotFound（重命名冷任务即此失败）。本护栏在内存未命中时先
 * 判归属（内存表 ∪ 预热集合——含尚未加载进内存的冷会话；预热未落定时先等落定，
 * 懒建实例的扫描可能仍在进行），命中的会话先 loadPersisted 冷恢复再取记录；真正
 * 未知的 ID 维持 sessionNotFound（防重放式 IO 放大，与删除路径的预热等待口径一致）。
 *
 * 覆盖面：sendText / renameSession / switchCollaborationMode / setFollowupMode
 * 与全部 CAS 命令（switchCollaborationMode/setFollowupMode 在 CAS 集合里，门必须
 * 放在 CAS 判定之前）；resolveInteraction 走同一门——冷会话没有待决交互，自然
 * 回 proto.alreadyResolved。stop（幂等 accepted）与 deleteSession
 * （deleteSessionRecord 自带预热等待）不走本门，语义不变。
 */
import type { HarnessCommandRuntime, HarnessSessionRecord } from "./harnessRuntime.js";

/** 内存未命中但属本 runtime 的 harness 冷会话：先冷恢复再取记录；其余返回 undefined。 */
export async function requireSessionRecord(
  runtime: HarnessCommandRuntime,
  sessionId: string,
): Promise<HarnessSessionRecord | undefined> {
  const existing = runtime.getSession(sessionId);
  if (existing !== undefined) return existing;
  // 懒建实例的 store.list() 预热可能尚未落定：先等落定再判归属，否则「已持久化
  // 但还没进预热集合」的冷会话会被误判成未知 ID（与删除路径 H1 的口径一致）。
  if (!runtime.hasWarmupSettled()) await runtime.warmup();
  if (!runtime.isHarnessSession(sessionId)) return undefined;
  const snapshot = await runtime.loadPersisted(sessionId);
  if (snapshot === undefined) return undefined; // 文件不存在/损坏：按未知会话裁决。
  return runtime.getSession(sessionId);
}
