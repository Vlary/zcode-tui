/**
 * 本进程内「已删除 harness 会话 ID」的有界登记表（阶段 2b 审查修复 H2）。
 *
 * 删除完成后 runtime 会忘掉该 ID（isHarnessSession 变 false），路由层的对账剔除
 * 随之失效；上游 taskFacts.refresh / sessions-index 对账会把已删 ID 原样送往 base
 * ——纯 harness 工作区（或 ZCode runtime 已被空闲回收）时 base 抛
 * 「ZCode Agent runtime is not running.」，让已成功的 deleteTask 对外表现为失败。
 * 任务索引同步器用本登记表拦截这些 ID：对账请求里剔除、并直接构造合法的「已删」
 * 事实回包，不再交给 base。
 *
 * 有界性：上限 4096、先进先出淘汰——防重放式删除把集合无界放大（与 runtime 侧
 * knownSessionIds 的防重放口径一致）。
 */

/** 登记上限：超限淘汰最先登记的条目（Set 迭代序 = 插入序）。 */
export const DELETED_SESSION_IDS_LIMIT = 4096;

export interface DeletedSessionRegistry {
  /** 删除收尾时登记（幂等；超限先进先出淘汰）。 */
  remember(sessionId: string): void;
  /** 对账拦截判定。 */
  has(sessionId: string): boolean;
  /** 停机清理。 */
  clear(): void;
}

export function createDeletedSessionRegistry(): DeletedSessionRegistry {
  const ids = new Set<string>();
  return {
    remember(sessionId: string): void {
      if (ids.has(sessionId)) return;
      ids.add(sessionId);
      if (ids.size > DELETED_SESSION_IDS_LIMIT) {
        const oldest = ids.values().next().value;
        if (oldest !== undefined) ids.delete(oldest);
      }
    },
    has: (sessionId) => ids.has(sessionId),
    clear: () => ids.clear(),
  };
}
