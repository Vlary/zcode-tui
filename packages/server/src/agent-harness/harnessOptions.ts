/**
 * harness 选项目录（SessionConfigOption）的归一化、比较与快照应用。目录来自外部
 * harness（不可信输入）：归一化丢弃坏项、截断字段、封顶条数，异常返回 [] 不抛错。
 * `applyConfigOptionsToProjection` 是「目录 → 提交 → 模型名/回调同步」的共享路径
 * （config_option_update 通知与 set_config_option 成功响应共用）。
 */
import type {
  HarnessConfigOption,
  HarnessModes,
  SessionConfigState,
} from "@zcode/shared/zcode-protocol-v4";
import { pickHarnessModelName } from "./harnessModelOptions.js";
import type { ProjectionContext } from "./projectionContext.js";

const LIMITS = {
  options: 64,
  values: 200,
  id: 128,
  name: 128,
  description: 512,
  value: 128,
  category: 64,
  currentValue: 256,
  placeholder: 256,
} as const;

function bounded(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

/** currentValue 只保留 string|boolean|number|null；其它（含缺失）返回 undefined。 */
function normalizeCurrentValue(value: unknown): string | boolean | number | null | undefined {
  return typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    value === null
    ? value
    : undefined;
}

/** modes 目录归一化（ACP SessionModeState / meta.modes 的宽输入）；形状不符 undefined。 */
export function normalizeHarnessModes(input: unknown): HarnessModes | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const currentModeId = bounded(record.currentModeId, LIMITS.id);
  if (currentModeId === "" || !Array.isArray(record.availableModes)) return undefined;
  const availableModes = record.availableModes.flatMap((mode) => {
    if (typeof mode !== "object" || mode === null || Array.isArray(mode)) return [];
    const entry = mode as Record<string, unknown>;
    const id = bounded(entry.id, LIMITS.id);
    if (id === "") return [];
    const item: HarnessModes["availableModes"][number] = {
      id,
      name: bounded(entry.name, LIMITS.name),
    };
    if (typeof entry.description === "string")
      item.description = bounded(entry.description, LIMITS.description);
    return [item];
  });
  return { currentModeId, availableModes };
}

/**
 * select 项的值列表：兼容扁平 { value, name } 与分组 { group, name, options }（SDK 1.9
 * SessionConfigSelectOptions），分组拍平（前缀优先组显示名，带「组名 / 项名」形式）、
 * 保序（跳过重复/空值继续收同组后面的值）、截断封顶。
 */
function normalizeOptionValues(raw: unknown): Array<{ value: string; name: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values: Array<{ value: string; name: string }> = [];
  const seen = new Set<string>();
  // 返回 true = 值列表已满（调用方应中止）；重复/空值跳过返回 false（继续收后面的值）。
  const push = (value: unknown, name: unknown, group?: string): boolean => {
    const boundedValue = bounded(value, LIMITS.value);
    if (boundedValue === "" || seen.has(boundedValue)) return false;
    seen.add(boundedValue);
    const boundedName = bounded(name, LIMITS.name);
    values.push({
      value: boundedValue,
      name:
        group !== undefined && group !== ""
          ? bounded(`${group} / ${boundedName}`, LIMITS.name)
          : boundedName,
    });
    return values.length >= LIMITS.values;
  };
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (values.length >= LIMITS.values) break;
    if (Array.isArray(record.options)) {
      // 分组形态：{ group, name, options }。前缀优先组显示名（name），缺省才用 group id。
      const groupLabel = bounded(record.name, LIMITS.name) || bounded(record.group, LIMITS.name);
      for (const inner of record.options) {
        if (typeof inner !== "object" || inner === null || Array.isArray(inner)) continue;
        const innerRecord = inner as Record<string, unknown>;
        if (push(innerRecord.value, innerRecord.name ?? innerRecord.value, groupLabel)) break;
      }
      continue;
    }
    push(record.value, record.name);
  }
  return values.length > 0 ? values : undefined;
}

/**
 * 归一化选项目录：丢弃非对象/无 id/type 非法项；字段按 LIMITS 截断、currentValue 只留
 * 标量；异常形状返回 [] 不抛错。
 */
export function normalizeHarnessConfigOptions(input: unknown): HarnessConfigOption[] {
  if (!Array.isArray(input)) return [];
  const options: HarnessConfigOption[] = [];
  const seenIds = new Set<string>();
  for (const item of input) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = bounded(record.id, LIMITS.id).trim();
    if (id === "" || seenIds.has(id)) continue;
    if (record.type !== "select" && record.type !== "boolean") continue;
    seenIds.add(id);
    const option: HarnessConfigOption = {
      id,
      name: bounded(record.name, LIMITS.name),
      type: record.type,
    };
    if (typeof record.description === "string") {
      option.description = bounded(record.description, LIMITS.description);
    }
    if (typeof record.category === "string") {
      option.category = bounded(record.category, LIMITS.category);
    }
    const currentValue = normalizeCurrentValue(record.currentValue);
    if (currentValue !== undefined) {
      option.currentValue =
        typeof currentValue === "string"
          ? bounded(currentValue, LIMITS.currentValue)
          : currentValue;
    }
    if (record.type === "select") {
      const values = normalizeOptionValues(record.options);
      if (values !== undefined) option.options = values;
      if (typeof record.placeholder === "string") {
        option.placeholder = bounded(record.placeholder, LIMITS.placeholder);
      }
    }
    options.push(option);
    if (options.length >= LIMITS.options) break;
  }
  return options;
}

/**
 * 目录切换的合法性判定：select → value 必须等于某个 options[].value（字符串）；
 * boolean → typeof value === "boolean"。option 缺席（未知 configId）一律 false。
 */
export function isAllowedHarnessOptionValue(
  option: HarnessConfigOption | undefined,
  value: string | boolean | number,
): boolean {
  if (option === undefined) return false;
  if (option.type === "boolean") return typeof value === "boolean";
  return typeof value === "string" && (option.options ?? []).some((entry) => entry.value === value);
}

/** 浅比较（JSON 序列化逐项比较即可，目录不大）。 */
export function sameHarnessConfigOptions(
  a: readonly HarnessConfigOption[],
  b: readonly HarnessConfigOption[],
): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (JSON.stringify(a[index]) !== JSON.stringify(b[index])) return false;
  }
  return true;
}

/**
 * 共享应用路径：目录与模型名都没变不提交；提交是 config 整键替换（options 替换、model
 * 同步），并经 ctx 回调让 runtime 同步 record.meta.configOptions。
 */
export function applyConfigOptionsToProjection(
  ctx: ProjectionContext,
  commitState: (patch: { config: SessionConfigState }) => void,
  options: HarnessConfigOption[],
): void {
  const harness = ctx.snapshot.config.harness;
  const currentOptions = harness?.options ?? [];
  const modelName = pickHarnessModelName(options);
  const modelChanged = modelName !== null && modelName !== ctx.snapshot.config.model;
  if (sameHarnessConfigOptions(currentOptions, options) && !modelChanged) return;
  commitState({
    config: {
      ...ctx.snapshot.config,
      ...(harness !== undefined ? { harness: { ...harness, options } } : {}),
      ...(modelChanged && modelName !== null ? { model: modelName } : {}),
    },
  });
  ctx.modelName = modelName ?? ctx.modelName;
  if (modelChanged && modelName !== null) ctx.onModelNameChanged(modelName);
  ctx.onConfigOptionsChanged(options);
}
