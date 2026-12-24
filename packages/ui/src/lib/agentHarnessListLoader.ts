/**
 * GET /api/agent-harness 的请求复用与响应归约（useAgentHarnessList 的数据面）：
 * 一次配置变更广播会同时唤醒 N 个 hook 实例，请求收口在这里——进行中的请求复用同一
 * Promise，最近成功结果在 FRESH_MS 内直返；失败不缓存（下次重试）。
 */
import { logger } from "@/logger.js";

interface AgentHarnessListResponse {
  available?: unknown;
  /** 本进程路由层是否已装配：false 时 createSession 的 harness 字段被剥离、静默改由 ZCode 执行。 */
  active?: unknown;
  harnesses?: unknown;
}

/** 一条登录方式的展示形状（同 settings/agentHarnessAdmin.ts；不可信输入本地再归一）。 */
export interface AgentHarnessAuthMethodHint {
  name: string;
  description?: string;
}

export interface AgentHarnessListEntry {
  id: string;
  name: string;
  enabled: boolean;
  /** 最近一次成功握手的登录方式（无登记 / 形状不符时 null；失败横幅的指引数据）。 */
  authMethods: AgentHarnessAuthMethodHint[] | null;
}

export type AgentHarnessListStatus = "loading" | "ready" | "unavailable";

/** authMethods（unknown JSON）→ 展示形状：非数组 []、name 非字符串的条目丢弃。 */
function authMethodsOf(raw: unknown): AgentHarnessAuthMethodHint[] | null {
  if (!Array.isArray(raw)) return null;
  const methods: AgentHarnessAuthMethodHint[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name === "") continue;
    const method: AgentHarnessAuthMethodHint = { name: record.name };
    if (typeof record.description === "string" && record.description !== "") {
      method.description = record.description;
    }
    methods.push(method);
  }
  return methods;
}

/**
 * 「响应 JSON → 条目列表」纯函数：available/active 非 true（后者 = 路由层未装配）、
 * 形状不符或无已启用条目时返回 null（= unavailable）；否则保留 enabled 条目保持顺序。
 */
export function reduceAgentHarnessListResponse(json: unknown): AgentHarnessListEntry[] | null {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
  const response = json as AgentHarnessListResponse;
  if (response.available !== true || response.active !== true) return null;
  if (!Array.isArray(response.harnesses)) return null;
  const entries: AgentHarnessListEntry[] = [];
  for (const item of response.harnesses) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || record.id === "") continue;
    if (record.enabled !== true) continue;
    const entry: AgentHarnessListEntry = {
      id: record.id,
      name: typeof record.name === "string" && record.name !== "" ? record.name : record.id,
      enabled: true,
      authMethods: authMethodsOf(record.authMethods),
    };
    entries.push(entry);
  }
  return entries.length > 0 ? entries : null;
}

const FRESH_MS = 1000; // 最近成功结果的复用窗口：窗口内直接返回缓存，不再发请求。

let inflight: Promise<AgentHarnessListEntry[] | null> | undefined;
let lastEntries: AgentHarnessListEntry[] | undefined;
let lastAt = 0;

async function requestAndReduce(): Promise<AgentHarnessListEntry[] | null> {
  try {
    const response = await fetch("/api/agent-harness", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const entries = reduceAgentHarnessListResponse(await response.json());
    lastEntries = entries ?? undefined;
    lastAt = Date.now();
    return entries;
  } catch (error) {
    logger.warn("[agent-harness] 读取 harness 列表失败", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** 请求 + 归约：进行中的请求复用同一 Promise；最近成功结果在 FRESH_MS 内直接返回。 */
export function loadAgentHarnessList(): Promise<AgentHarnessListEntry[] | null> {
  if (inflight !== undefined) return inflight;
  if (lastEntries !== undefined && Date.now() - lastAt < FRESH_MS) {
    return Promise.resolve(lastEntries);
  }
  inflight = requestAndReduce().finally(() => {
    inflight = undefined;
  });
  return inflight;
}
