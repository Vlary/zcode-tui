/**
 * 按 harness id 登记「最近一次成功握手」的可展示信息（authMethods 与 agentInfo）——
 * 认证指引的数据面。两个来源都在运行 ZCode 服务端的进程里：运行时的连接握手
 * （harnessRuntime 的 deps.onHandshake → 装配层接线）与管理接口的「测试连接」
 * （harnessAdmin.test，按 id 测试的形态写入）。
 *
 * authMethods 来自外部 harness（不可信输入）：逐项净化截断（口径同 harnessCommands.ts：
 * 除 \n、\t 外的控制字符、格式字符与双向控制替换为空格），id/name 截 128、description
 * 截 512，最多 16 条，任何异常形状丢弃；agentInfo 只保留 { name, version }。绝不抛错。
 */
/** 归一化后的一条登录方式（展示用；id/name 截 128、description 截 512、type 可选）。 */
export interface HarnessAuthMethodInfo {
  id: string;
  name: string;
  description?: string;
  type?: string;
}

const MAX_AUTH_METHODS = 16;
const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 128;
const MAX_DESCRIPTION_CHARS = 512;
// 除 \n、\t 外的控制字符（\p{Cc}）、格式字符（\p{Cf}：零宽/软连字符等）与双向
// 控制替换为空格（负向前瞻排除保留的 \t\n，写法同 harnessPlan.ts）。
const REPLACE_IN_TEXT = /(?![\t\n])[\p{Cc}\p{Cf}\p{Bidi_Control}]/gu;

export interface HarnessHandshakeInfo {
  authMethods: HarnessAuthMethodInfo[];
  agentInfo: { name: string; version: string } | null;
}

/** 管理接口列表项上的最近握手视图（无登记时 authMethods/agentInfo 双 null）。 */
export interface HarnessHandshakeView {
  authMethods: HarnessAuthMethodInfo[] | null;
  agentInfo: { name: string; version: string } | null;
}

export interface HarnessHandshakeRegistry {
  /** 登记最近一次成功握手（宽输入，内部归一化；任何形状都不抛错）。 */
  record(harnessId: string, info: { authMethods?: unknown; agentInfo?: unknown }): void;
  /** 没有登记或 id 非法时返回 null。 */
  get(harnessId: string): HarnessHandshakeInfo | null;
  /** 清除（harness 被删除 / 配置变更关闭其连接时；幂等）。 */
  clear(harnessId: string): void;
}

/** 净化（控制/格式/双向控制字符替换为空格）→ trim → 截断；非字符串返回 ""。 */
function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(REPLACE_IN_TEXT, " ").trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

/** agentInfo 净化后的形状（name/version 各截 128）。 */
interface CleanAgentInfo {
  name: string;
  version: string;
}

/** 归一化 authMethods（宽输入）：id/name 净化截断（空则丢弃），description 可选。 */
export function normalizeHandshakeAuthMethods(input: unknown): HarnessAuthMethodInfo[] {
  if (!Array.isArray(input)) return [];
  const methods: HarnessAuthMethodInfo[] = [];
  for (const item of input) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = cleanText(record.id, MAX_ID_CHARS);
    const name = cleanText(record.name, MAX_NAME_CHARS);
    if (id === "" || name === "") continue;
    const description = cleanText(record.description, MAX_DESCRIPTION_CHARS);
    const type = cleanText(record.type, MAX_NAME_CHARS);
    const method: HarnessAuthMethodInfo = { id, name };
    if (description !== "") method.description = description;
    if (type !== "") method.type = type;
    methods.push(method);
    if (methods.length >= MAX_AUTH_METHODS) break;
  }
  return methods;
}

/** 归一化 agentInfo（宽输入）：name/version 都净化截 128；否则 null。 */
export function normalizeHandshakeAgentInfo(input: unknown): CleanAgentInfo | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  if (typeof record.name !== "string" || typeof record.version !== "string") return null;
  return {
    name: cleanText(record.name, MAX_NAME_CHARS),
    version: cleanText(record.version, MAX_NAME_CHARS),
  };
}

export function createHarnessHandshakeRegistry(): HarnessHandshakeRegistry {
  const byId = new Map<string, HarnessHandshakeInfo>();
  return {
    record(harnessId, info) {
      if (harnessId === "") return;
      const authMethods = normalizeHandshakeAuthMethods(info.authMethods);
      const agentInfo = normalizeHandshakeAgentInfo(info.agentInfo);
      byId.set(harnessId, { authMethods, agentInfo });
    },
    get(harnessId) {
      if (harnessId === "") return null;
      return byId.get(harnessId) ?? null;
    },
    clear(harnessId) {
      if (harnessId === "") return;
      byId.delete(harnessId);
    },
  };
}

/** 进程级单例：admin（test 写入 / list 读取）与运行时装配（onHandshake 写入）共享。 */
export const harnessHandshakeRegistry = createHarnessHandshakeRegistry();
