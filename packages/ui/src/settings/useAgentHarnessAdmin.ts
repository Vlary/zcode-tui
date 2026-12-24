import { useCallback, useEffect, useRef, useState } from "react";
import {
  deleteAgentHarness,
  fetchAgentHarnessList,
  testAgentHarness,
  upsertAgentHarness,
  type AgentHarnessDeleteResponse,
  type AgentHarnessList,
  type AgentHarnessTestBody,
  type AgentHarnessTestResult,
  type AgentHarnessUpsertBody,
  type AgentHarnessUpsertResponse,
} from "@/settings/agentHarnessAdmin.js";

/**
 * 「Agent Harness」设置分区的状态 hook：持有 GET /api/agent-harness 的列表状态，
 * 写操作（upsert/remove/test）直接透传数据层并把错误抛给调用方（由组件 toast /
 * 行内展示），不在 hook 里吞错或弹 toast。
 *
 * available: false → reason "not-configured"（服务端未装配管理接口）；
 * 请求失败（网络/非 2xx）→ reason "request-failed"。组件卸载后迟到的响应忽略。
 */

export type AgentHarnessAdminState =
  | { kind: "loading" }
  | { kind: "unavailable"; reason: "not-configured" | "request-failed" }
  | { kind: "ready"; list: AgentHarnessList };

export function useAgentHarnessAdmin(): {
  state: AgentHarnessAdminState;
  refresh: () => Promise<void>;
  upsert: (body: AgentHarnessUpsertBody) => Promise<AgentHarnessUpsertResponse>;
  remove: (id: string) => Promise<AgentHarnessDeleteResponse>;
  test: (body: AgentHarnessTestBody) => Promise<AgentHarnessTestResult>;
} {
  const [state, setState] = useState<AgentHarnessAdminState>({ kind: "loading" });
  /** 每次挂载置真；卸载后迟到的响应按此丢弃。 */
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const requestEpochRef = useRef(0);
  const refresh = useCallback(async () => {
    // 代际：并发刷新时先发后到的响应不得覆盖更新的结果。
    const epoch = requestEpochRef.current + 1;
    requestEpochRef.current = epoch;
    try {
      const response = await fetchAgentHarnessList();
      if (!mountedRef.current || requestEpochRef.current !== epoch) return;
      setState(
        response.available
          ? { kind: "ready", list: response }
          : { kind: "unavailable", reason: "not-configured" },
      );
    } catch {
      if (!mountedRef.current || requestEpochRef.current !== epoch) return;
      setState({ kind: "unavailable", reason: "request-failed" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // upsert/remove 的配置变更广播在数据层（agentHarnessAdmin）统一发出——设置页对话框
  // 直调数据层不经本 hook，放这里会漏掉对话框路径、放两边又会广播两次。
  const upsert = useCallback(
    (body: AgentHarnessUpsertBody): Promise<AgentHarnessUpsertResponse> => upsertAgentHarness(body),
    [],
  );

  const remove = useCallback(
    (id: string): Promise<AgentHarnessDeleteResponse> => deleteAgentHarness(id),
    [],
  );

  const test = useCallback(
    async (body: AgentHarnessTestBody): Promise<AgentHarnessTestResult> => testAgentHarness(body),
    [],
  );

  return { state, refresh, upsert, remove, test };
}
