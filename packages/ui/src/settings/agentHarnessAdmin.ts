/**
 * Agent Harness 管理接口的数据层（设置页「Agent Harness」分区专属）。
 *
 * 请求/响应契约对齐 packages/server/src/agent-harness/harnessAdmin.ts 与
 * harnessAdminHttp.ts（类型在本文件本地声明，不跨包 import server 代码）。
 * fetch 模式沿用 AcpSettingsSection / useAgentHarnessList 的相对路径请求。
 *
 * 安全纪律（与服务端同口径）：env 值任何读接口都拿不到（服务端只回键名），
 * 本层的 upsert 请求体只使用增量字段 envAdd / envRemoveKeys，绝不发送整体
 * 替换的 env 字段——整条替换会把读不到的其余变量清空。
 */
import { notifyAgentHarnessConfigChanged } from "@/lib/agentHarnessConfigEvents.js";

/** 一条登录方式的展示形状（服务端已净化截断；类型同 v4/composer/harnessCommandError.ts）。 */
export interface AgentHarnessAuthMethod {
  name: string;
  description?: string;
}

/** GET /api/agent-harness 的脱敏条目（needs-token 收窄视图只有 id/name/enabled/argCount）。 */
export interface AgentHarnessListEntry {
  id: string;
  name: string;
  /** 收窄视图（manage === "needs-token"）不含 command。 */
  command?: string;
  argCount: number;
  enabled: boolean;
  /** 收窄视图恒为空数组（env 值与键名都不暴露给无管理权的一方）。 */
  envKeys: string[];
  /** 最近一次成功握手的登录方式（无登记时 null；来源：test 连接 / 运行时握手）。 */
  authMethods: AgentHarnessAuthMethod[] | null;
  agentInfo: { name: string; version: string } | null;
}

/** GET /api/agent-harness 的可用响应体（available: true 时）。 */
export interface AgentHarnessList {
  active: boolean;
  enabledCount: number;
  harnesses: AgentHarnessListEntry[];
  workspaceInstances: number;
  manage: "allowed" | "needs-token";
  sourceKind: "loopback" | "remote" | "unknown";
}

export type AgentHarnessListResponse =
  | ({ available: true } & AgentHarnessList)
  | { available: false };

/** upsert body：缺省字段 = 保留原值（新建取空值，新建必须带 command）。 */
export interface AgentHarnessUpsertBody {
  id: string;
  command?: string;
  name?: string;
  args?: string[];
  /** 在原 env 上新增/覆盖键；与服务端的整体替换 env 互斥，本层只发这个。 */
  envAdd?: Record<string, string>;
  /** 从原 env 删除这些键。 */
  envRemoveKeys?: string[];
  enabled?: boolean;
}

export interface AgentHarnessUpsertResponse {
  ok: true;
  requiresRestart: boolean;
}

export interface AgentHarnessDeleteResponse {
  ok: true;
  requiresRestart: boolean;
}

/** test 的两种形态：用表单内容测（command/args/env），或按已保存配置测（id）。 */
export type AgentHarnessTestBody =
  | { id: string }
  | { command: string; args?: string[]; env?: Record<string, string> };

export interface AgentHarnessTestSuccess {
  ok: true;
  durationMs: number;
  agentInfo: { name: string; version: string } | null;
  protocolVersion: number | null;
  authMethodCount: number;
  /** 登录方式全量（认证指引；结果区与失败横幅共用同一形状）。 */
  authMethods: AgentHarnessAuthMethod[];
  capabilities: { loadSession: boolean; sessionCapabilityKeys: string[] };
}

export interface AgentHarnessTestFailure {
  ok: false;
  durationMs: number;
  error: string;
}

/** test 恒 200：ok:false（形状校验失败或连不上）也是「测试结果」。 */
export type AgentHarnessTestResult = AgentHarnessTestSuccess | AgentHarnessTestFailure;

/** reveal 的回填视图：args 原文可见，env 值仍然不出（只回键名）。 */
export interface AgentHarnessRevealResult {
  id: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  envKeys: string[];
}

/** 非 2xx（或网络/解析失败）抛出；message 取响应体 error，没有则 "HTTP <status>"。 */
export class AgentHarnessAdminError extends Error {
  /** 网络层失败（fetch 抛错/响应解析失败）用 0。 */
  readonly status: number;
  /** 403 门禁回包携带（manage: "needs-token"）。 */
  readonly manage?: "allowed" | "needs-token";

  constructor(status: number, message: string, manage?: "allowed" | "needs-token") {
    super(message);
    this.name = "AgentHarnessAdminError";
    this.status = status;
    this.manage = manage;
  }
}

/** 从 catch 到的错误读 status 与 message（logger / toast 用；不含任何请求内容）。 */
export function agentHarnessErrorMeta(error: unknown): { status: string; message: string } {
  const status = error instanceof AgentHarnessAdminError ? String(error.status) : "unknown";
  const message = error instanceof Error ? error.message : String(error);
  return { status, message };
}

function readErrorPayload(
  response: Response,
): Promise<{ error?: unknown; manage?: unknown } | undefined> {
  return response.json().catch(() => undefined) as Promise<
    { error?: unknown; manage?: unknown } | undefined
  >;
}

async function adminErrorOf(response: Response): Promise<AgentHarnessAdminError> {
  const payload = await readErrorPayload(response);
  const message =
    typeof payload?.error === "string" ? payload.error : `HTTP ${String(response.status)}`;
  const manage =
    payload?.manage === "allowed" || payload?.manage === "needs-token" ? payload.manage : undefined;
  return new AgentHarnessAdminError(response.status, message, manage);
}

/**
 * 相对路径请求：body 存在时 POST + JSON 头（服务端要求 Content-Type:
 * application/json，否则 415），否则 GET（cache: "no-store"）。非 2xx 抛
 * AgentHarnessAdminError；fetch 抛错/响应体解析失败按「请求失败」处理
 * （status 0，message "request failed"）。
 */
export async function requestAgentHarnessAdmin(path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response =
      body === undefined
        ? await fetch(path, { cache: "no-store" })
        : await fetch(path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
  } catch {
    throw new AgentHarnessAdminError(0, "request failed");
  }
  if (!response.ok) throw await adminErrorOf(response);
  return response.json();
}

export function fetchAgentHarnessList(): Promise<AgentHarnessListResponse> {
  return requestAgentHarnessAdmin("/api/agent-harness") as Promise<AgentHarnessListResponse>;
}

export async function upsertAgentHarness(
  body: AgentHarnessUpsertBody,
): Promise<AgentHarnessUpsertResponse> {
  // 通知放在数据层（而非 useAgentHarnessAdmin）所有调用方共用：设置页对话框保存走
  // 这里、不经 hook，广播才能覆盖「首次添加 harness」路径。requestAgentHarnessAdmin
  // 非 2xx 抛错——resolve 即请求成功，失败路径不通知。
  const response = (await requestAgentHarnessAdmin(
    "/api/agent-harness/upsert",
    body,
  )) as AgentHarnessUpsertResponse;
  // 请求层非 2xx 已抛错，resolve 即配置变更成功（响应契约恒 ok: true）。
  notifyAgentHarnessConfigChanged();
  return response;
}

export async function deleteAgentHarness(id: string): Promise<AgentHarnessDeleteResponse> {
  const response = (await requestAgentHarnessAdmin("/api/agent-harness/delete", {
    id,
  })) as AgentHarnessDeleteResponse;
  notifyAgentHarnessConfigChanged();
  return response;
}

export function testAgentHarness(body: AgentHarnessTestBody): Promise<AgentHarnessTestResult> {
  return requestAgentHarnessAdmin(
    "/api/agent-harness/test",
    body,
  ) as Promise<AgentHarnessTestResult>;
}

export function revealAgentHarness(id: string): Promise<AgentHarnessRevealResult> {
  return requestAgentHarnessAdmin("/api/agent-harness/reveal", {
    id,
  }) as Promise<AgentHarnessRevealResult>;
}

/** 与服务端 isValidHarnessId 同一条规则（harnessConfig.ts）。 */
const AGENT_HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isValidAgentHarnessId(id: string): boolean {
  return AGENT_HARNESS_ID_PATTERN.test(id);
}

/** env 变量名规则：字母或下划线开头，后接字母/数字/下划线。 */
const AGENT_HARNESS_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 解析失败的结构化原因：展示层用 i18n 按行号 + 原因格式化（数据层不产文案）。
 * 值就是文案键的最后一段（`settings.agentHarness.editor.envLineError.<值>`），必须与两份
 * locale 的键名逐字一致——formatMessage 查不到键时会把整串键名显示出来。
 */
export type AgentHarnessEnvLineErrorReason = "missingValue" | "invalidKey";

/**
 * 「每行 KEY=VALUE」文本的解析（编辑器的新增变量输入用）：允许空行与 `#` 开头的
 * 注释行；VALUE 取第一个 `=` 之后的部分（可含 `=`）；重复键后者覆盖。失败只回
 * 行号与结构化原因，不回显值，文案由调用方按 locale 渲染。
 */
export function parseAgentHarnessEnvLines(
  text: string,
):
  | { ok: true; env: Record<string, string> }
  | { ok: false; line: number; reason: AgentHarnessEnvLineErrorReason } {
  const env: Record<string, string> = {};
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line === "" || line.startsWith("#")) continue;
    const separatorIndex = line.indexOf("=");
    if (separatorIndex <= 0) {
      return { ok: false, line: index + 1, reason: "missingValue" };
    }
    const key = line.slice(0, separatorIndex).trim();
    if (!AGENT_HARNESS_ENV_KEY_PATTERN.test(key)) {
      return { ok: false, line: index + 1, reason: "invalidKey" };
    }
    env[key] = line.slice(separatorIndex + 1);
  }
  return { ok: true, env };
}
