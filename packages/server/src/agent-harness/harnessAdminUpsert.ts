/**
 * harness upsert 的入参校验与 env 合并（从 harnessAdmin.ts 拆出的纯函数模块，单文件
 * 行数门禁；无 IO、无依赖注入，错误消息只描述结构与位置，不回显值——与服务端
 * parseHarnessConfig 的纪律一致）。
 *
 * 字段级校验（复审 N3/S8）：id 必须显式合法（不再自造占位 id）；command 可选（新建
 * 条目时必填，由合并后的校验把关）；可选字段缺省 = 合并时保留原值，提供了则类型必须
 * 正确。env 增量语义（编辑表单用，env 值读不到时整条替换会清空其余变量）：
 * `envAdd: {…}` 在原值上新增/覆盖单个键、`envRemoveKeys: […]` 删除键，二者可同时出现，
 * 与 `env`（整体替换）互斥。
 */
import { isValidHarnessId, type HarnessConfigEntry } from "./harnessConfig.js";

export type UpsertPatch =
  | {
      ok: true;
      id: string;
      patch: {
        command?: string;
        name?: string;
        args?: string[];
        env?: Record<string, string>;
        /** 在原 env 上新增/覆盖单个键（其余保留）；与 env 互斥。 */
        envAdd?: Record<string, string>;
        /** 从原 env 删除这些键（不存在则忽略）；与 env 互斥。 */
        envRemoveKeys?: string[];
        enabled?: boolean;
      };
    }
  | { ok: false; error: string };

export type UpsertEnvPatch = Pick<
  Extract<UpsertPatch, { ok: true }>["patch"],
  "env" | "envAdd" | "envRemoveKeys"
>;

/** env 的键序稳定序列化（登记清除等「内容是否变化」判定用；键序不同的读序不判为变化）。 */
export function stableEnvJson(env: Record<string, string> | undefined): string {
  const keys = Object.keys(env ?? {}).sort();
  return JSON.stringify(Object.fromEntries(keys.map((key) => [key, env![key]!])));
}

/**
 * 除 enabled 外的条目内容是否变化（command/args/env——spawn 只用这三个字段；握手
 * 登记的清除判定用同一口径）。name 是纯展示名，不参与 spawn：只改 name 不关连接、
 * 登记保留。
 */
export function harnessEntryContentDiffers(a: HarnessConfigEntry, b: HarnessConfigEntry): boolean {
  return (
    a.command !== b.command ||
    JSON.stringify(a.args ?? []) !== JSON.stringify(b.args ?? []) ||
    stableEnvJson(a.env) !== stableEnvJson(b.env)
  );
}

/**
 * upsert 的 env 合并：整体替换（env）> 增量（在原值上删键、再加键）> 缺省保留。
 * 增量语义是为编辑表单准备的——env 值任何读接口都不出（只给键名），界面要「新增一个
 * 变量 / 移除一个变量」时不可能回填其余变量的值，整条替换会把它们清空。结果为空时
 * 省略 env 字段（与「从未设置」同形）。
 */
export function resolveUpsertEnv(
  existing: Record<string, string> | undefined,
  patch: UpsertEnvPatch,
): Record<string, string> | undefined {
  if (patch.env !== undefined) return patch.env;
  const removing = new Set(patch.envRemoveKeys ?? []);
  const kept = Object.entries(existing ?? {}).filter(([key]) => !removing.has(key));
  const next = Object.fromEntries(kept);
  return Object.keys(next).length > 0 || patch.envAdd !== undefined
    ? { ...next, ...patch.envAdd }
    : undefined;
}

/** env 对象的形状校验（env 与 envAdd 同规则）；错误只描述结构，不回显值。 */
function describeEnvShape(value: unknown, field: string): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return `harness.${field} must be an object`;
  }
  if (Object.values(value).some((item) => typeof item !== "string")) {
    return `harness.${field} must contain only string values`;
  }
  return undefined;
}

/**
 * upsert body 的字段级校验（复审 N3/S8）：id 必须显式合法（不再自造占位 id）；
 * command 可选（新建条目时必填，由合并后的校验把关）；可选字段缺省 = 合并时保留原值，
 * 提供了则类型必须正确。错误消息只描述结构与位置，不回显值。
 */
export function parseUpsertBody(raw: unknown): UpsertPatch {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "body must be a JSON object" };
  }
  const record = raw as Record<string, unknown>;
  if (!isValidHarnessId(record.id)) {
    return {
      ok: false,
      error: "harness.id must be a non-empty string matching ^[a-z0-9][a-z0-9-]{0,63}$",
    };
  }
  if (
    record.command !== undefined &&
    (typeof record.command !== "string" || record.command.trim() === "")
  ) {
    return { ok: false, error: "harness.command must be a non-empty string" };
  }
  if (record.name !== undefined && typeof record.name !== "string") {
    return { ok: false, error: "harness.name must be a string" };
  }
  if (record.args !== undefined) {
    if (!Array.isArray(record.args) || record.args.some((item) => typeof item !== "string")) {
      return { ok: false, error: "harness.args must be an array of strings" };
    }
  }
  const envError = record.env !== undefined ? describeEnvShape(record.env, "env") : undefined;
  if (envError !== undefined) return { ok: false, error: envError };
  const envAddError =
    record.envAdd !== undefined ? describeEnvShape(record.envAdd, "envAdd") : undefined;
  if (envAddError !== undefined) return { ok: false, error: envAddError };
  if (
    record.envRemoveKeys !== undefined &&
    (!Array.isArray(record.envRemoveKeys) ||
      record.envRemoveKeys.some((item) => typeof item !== "string"))
  ) {
    return { ok: false, error: "harness.envRemoveKeys must be an array of strings" };
  }
  if (
    record.env !== undefined &&
    (record.envAdd !== undefined || record.envRemoveKeys !== undefined)
  ) {
    return {
      ok: false,
      error: "harness.env (replace all) cannot be combined with envAdd / envRemoveKeys",
    };
  }
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
    return { ok: false, error: "harness.enabled must be a boolean" };
  }
  return {
    ok: true,
    id: record.id,
    patch: {
      ...(record.command !== undefined ? { command: record.command } : {}),
      ...(record.name !== undefined ? { name: record.name as string } : {}),
      ...(record.args !== undefined ? { args: record.args as string[] } : {}),
      ...(record.env !== undefined ? { env: record.env as Record<string, string> } : {}),
      ...(record.envAdd !== undefined ? { envAdd: record.envAdd as Record<string, string> } : {}),
      ...(record.envRemoveKeys !== undefined
        ? { envRemoveKeys: record.envRemoveKeys as string[] }
        : {}),
      ...(record.enabled !== undefined ? { enabled: record.enabled as boolean } : {}),
    },
  };
}
