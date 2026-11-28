import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { subscribeAgentHarnessConfigChanged } from "@/lib/agentHarnessConfigEvents.js";
import {
  loadAgentHarnessList,
  type AgentHarnessListEntry,
  type AgentHarnessListStatus,
} from "@/lib/agentHarnessListLoader.js";

// 响应契约、条目类型与归约函数住在 loader（请求复用与归约同源）；本文件 re-export
// 维持既有 import 路径（切换器、设置分区、Composer 都从这里拿类型）。
export type {
  AgentHarnessListEntry,
  AgentHarnessListStatus,
} from "@/lib/agentHarnessListLoader.js";
export { reduceAgentHarnessListResponse } from "@/lib/agentHarnessListLoader.js";

/**
 * Agent Harness 列表读取（composer 的「智能体」切换器数据面）。
 *
 * 数据来自 GET /api/agent-harness（packages/server/src/agent-harness/harnessAdminHttp.ts），
 * 请求与归约收口在 agentHarnessListLoader（模块级复用进行中的请求与最近成功结果，
 * 多实例共用同一次请求）。server 入口总是装配管理接口，所以「没配置 harness」的形态是
 * available: true + 空列表——这种情况同样按 unavailable 处理：没有任何可选项时切换器
 * 不出现，没用到 harness 的部署界面零变化（可发现性靠设置页的「Agent Harness」分区）。
 * 条目只消费 id/name/enabled（脱敏视图的其余字段与列表无关）。
 *
 * 刷新时机：enabled 翻转 / visibilitychange → visible / 设置页 upsert/remove 成功的
 * 广播（agentHarnessConfigEvents，覆盖层不会触发前两者）；另外 unavailable 期间每
 * RETRY_INTERVAL_MS 低频重试一次（server 从未配置到可用、或本进程未装配路由层时，
 * 没有广播可等，空列表不能永远卡住）。
 */

/** unavailable 期间的重试间隔（空列表 → 首次配置成功后的兜底发现窗口）。 */
const RETRY_INTERVAL_MS = 30_000;

/**
 * 「当前选中的 harness 是否仍可用」的共享判定（Composer 发送拦截与切换器徽标同源）：
 * 未选中（null = ZCode 本体）恒可用；列表未就绪（loading/unavailable）按不可用处理，
 * 避免选中项被删除后窗口期内误放行；就绪时看列表里是否还有该 id（hook 已只保留 enabled 条目）。
 */
export function isAgentHarnessSelectionAvailable(
  selectedId: string | null,
  status: AgentHarnessListStatus,
  harnesses: readonly AgentHarnessListEntry[],
): boolean {
  if (selectedId === null) return true;
  if (status !== "ready") return false;
  return harnesses.some((harness) => harness.id === selectedId);
}

export function useAgentHarnessList(options: { enabled: boolean }): {
  status: AgentHarnessListStatus;
  harnesses: AgentHarnessListEntry[];
  refresh: () => void;
} {
  const { enabled } = options;
  const [status, setStatus] = useState<AgentHarnessListStatus>(enabled ? "loading" : "unavailable");
  const [harnesses, setHarnesses] = useState<AgentHarnessListEntry[]>([]);
  /** 每次请求自增；组件卸载或 enabled 翻转后迟到的响应按代际丢弃。 */
  const requestEpochRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(() => {
    if (!enabled) return;
    const epoch = requestEpochRef.current + 1;
    requestEpochRef.current = epoch;
    void (async () => {
      try {
        // 请求复用在 loader（进行中的请求共享、FRESH_MS 内的成功结果直返）；
        // 失败已归一为 null（日志在 loader），这里按 unavailable 处理。
        const reduced = await loadAgentHarnessList();
        if (!mountedRef.current || requestEpochRef.current !== epoch) return;
        if (reduced === null) {
          setStatus("unavailable");
          setHarnesses([]);
          return;
        }
        setStatus("ready");
        setHarnesses(reduced);
      } catch {
        // loadAgentHarnessList 的契约是永不 reject；这里仅防御（代际/卸载丢弃照常）。
        if (!mountedRef.current || requestEpochRef.current !== epoch) return;
        setStatus("unavailable");
        setHarnesses([]);
      }
    })();
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      // 关闭即不可用：不保留旧列表，避免下拉在不可选状态下残留上次数据。
      requestEpochRef.current += 1;
      setStatus("unavailable");
      setHarnesses([]);
      return;
    }
    // 重新启用（从别的任务切回草稿）时先回到 loading：否则状态停在上一段的 unavailable，
    // 发送拦截与「所选智能体不可用」提示会在这次请求往返期间闪现。
    setStatus("loading");
    refresh();
  }, [enabled, refresh]);

  useEffect(() => {
    // 设置页增删 harness 后切回本页时，列表要在下一次交互（下拉打开 / 发送拦截判定）前
    // 反映最新事实；visibilitychange → visible 是「离开设置页回来」的确定性时机。
    if (!enabled || typeof document === "undefined") return;
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [enabled, refresh]);

  useEffect(() => {
    // 设置页是覆盖层，不触发下拉/visibilitychange：upsert/remove 成功后的广播是
    // 「配置已变」的确定性时机（enabled 期间订阅，取消随 effect 清理）。
    if (!enabled) return;
    return subscribeAgentHarnessConfigChanged(refresh);
  }, [enabled, refresh]);

  useEffect(() => {
    // unavailable 期间低频重试：没有广播可等的形态（server 从未配置 → 首次 upsert 后
    // requiresRestart 提示重启、或请求失败后恢复）不能让空列表永远卡住；一旦 ready（或
    // enabled 关闭/卸载）即停。与 visibilitychange 并存——定时器只在 unavailable 时存在。
    if (!enabled || status !== "unavailable") return;
    const timer = window.setInterval(() => refresh(), RETRY_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [enabled, refresh, status]);

  // 返回值经 useMemo 稳定：Composer 把它塞进 memo 化子树的依赖（切换器、leadingActions），
  // 每次渲染的新对象引用会让这些 memo 全部失效。
  return useMemo(() => ({ status, harnesses, refresh }), [status, harnesses, refresh]);
}
