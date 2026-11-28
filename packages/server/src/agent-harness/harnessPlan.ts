/**
 * harness 推送的计划（ACP `plan` / `plan_update` / `plan_removed`）→ 快照 `plan`
 * 状态键的归一化与分组应用。
 *
 * 多计划并存：快照 plan.items 的条目 id 形如 `<encodeURIComponent(planId)>#<index>`，
 * 分组从 id 前缀推导——不为 plan 维护独立的内存组表（重放出来的快照是权威，冷加载后
 * 内存态为空也不会出错）。无前缀的条目视为「非本投影来源」原样保留。
 * `applyPlanGroup` 只产出状态，提交由调用方经 `samePlanState` 去重后走 commitState。
 */
import type { PlanItem, PlanState } from "@zcode/shared/zcode-protocol-v4";
import { clipForLog } from "./projectionCore.js";

const MAX_ENTRIES = 200;
const MAX_CONTENT_CHARS = 500;
/** planId 上界：超过 256 字符视为畸形（防长串经 encodeURIComponent 进条目 id 与快照）。 */
const MAX_PLAN_ID_CHARS = 256;
/** 文本净化：除 \n、\t 外的控制字符、格式字符与双向控制替换为空格（换行/制表有展示语义）。 */
// 除 \n、\t 外的控制字符（\p{Cc}）、格式字符（\p{Cf}：零宽/软连字符等）与双向控制
// 替换为空格。负向前瞻排除保留的 \t\n（负类里并排多个 \P 项是交集语义，不能用）。
const REPLACE_IN_TEXT = /(?![\t\n])[\p{Cc}\p{Cf}\p{Bidi_Control}]/gu;

export type NormalizedPlanEntry = { content: string; status: PlanItem["status"] };

/**
 * 逐项净化：content 非字符串丢弃，截断 500 字符、控制类字符替换为空格后 trim、结果为
 * 空丢弃；status 只认 pending/in_progress/completed（其余按 pending）；最多 200 条；
 * 任何异常形状返回 [] 不抛错。
 */
export function normalizePlanEntries(input: unknown): NormalizedPlanEntry[] {
  if (!Array.isArray(input)) return [];
  const entries: NormalizedPlanEntry[] = [];
  for (const item of input) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    let content = bounded(record.content, MAX_CONTENT_CHARS).replace(REPLACE_IN_TEXT, " ").trim();
    if (content === "") continue;
    const status =
      record.status === "in_progress"
        ? "inProgress"
        : record.status === "completed"
          ? "completed"
          : "pending";
    entries.push({ content, status });
    if (entries.length >= MAX_ENTRIES) break;
  }
  return entries;

  function bounded(value: unknown, maxChars: number): string {
    if (typeof value !== "string") return "";
    return value.length > maxChars ? value.slice(0, maxChars) : value;
  }
}

/** harness 条目 id：`<encodeURIComponent(planId)>#<组内序号>`。 */
export function planItemId(planId: string, index: number): string {
  return `${encodeURIComponent(planId)}#${index}`;
}

/**
 * planId 防御：非空字符串、长度 ≤ 256、且能安全 encodeURIComponent（lone surrogate
 * 会抛 URIError——条目 id 的组前缀依赖它）。不满足时调用方忽略该更新。
 */
export function isValidPlanId(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value.length > MAX_PLAN_ID_CHARS) return false;
  try {
    encodeURIComponent(value);
  } catch {
    return false;
  }
  return true;
}

/** 从条目 id 反解 planId；无 `#` 前缀或编码畸形（解码失败）返回 null。 */
export function planGroupIdOf(itemId: string): string | null {
  const hashIndex = itemId.indexOf("#");
  if (hashIndex <= 0) return null;
  const encoded = itemId.slice(0, hashIndex);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/**
 * 把一个 planId 的组应用到当前 plan 状态：entries 数组替换该组（已存在则原位替换、
 * 不存在则追加末尾，其它组保持原有相对顺序）；entries === null 移除该组。结果没有任何
 * 条目时返回 null（胶囊隐藏）。updatedAt 由调用方传入（ctx.now()）。
 */
export function applyPlanGroup(
  current: PlanState | null | undefined,
  planId: string,
  entries: NormalizedPlanEntry[] | null,
  updatedAt: number,
): PlanState | null {
  // 非 harness 来源的条目（id 无组前缀）原样保留，排在前面的保留组之前。
  const others: PlanItem[] = [];
  const groups = new Map<string, PlanItem[]>();
  const groupOrder: string[] = [];
  for (const item of current?.items ?? []) {
    const groupId = planGroupIdOf(item.id);
    if (groupId === null) {
      others.push(item);
      continue;
    }
    const bucket = groups.get(groupId);
    if (bucket === undefined) {
      groups.set(groupId, [item]);
      groupOrder.push(groupId);
    } else {
      bucket.push(item);
    }
  }
  // entries === null 与空数组等价：移除该组（空组不产出 items）。
  if (entries === null || entries.length === 0) {
    groups.delete(planId);
  } else {
    if (!groups.has(planId)) groupOrder.push(planId);
    groups.set(
      planId,
      entries.map((entry, index) => ({
        id: planItemId(planId, index),
        content: entry.content,
        status: entry.status,
      })),
    );
  }
  const items: PlanItem[] = [...others];
  for (const groupId of groupOrder) {
    const bucket = groups.get(groupId);
    if (bucket !== undefined) items.push(...bucket);
  }
  if (items.length === 0) return null;
  return { items, updatedAt };
}

/** 浅比较（逐项 id/content/status；updatedAt 不参与——它随每次应用变化）。 */
export function samePlanState(
  a: PlanState | null | undefined,
  b: PlanState | null | undefined,
): boolean {
  const aItems = a?.items ?? [];
  const bItems = b?.items ?? [];
  if (aItems.length !== bItems.length) return false;
  return aItems.every((item, index) => {
    const other = bItems[index]!;
    return item.id === other.id && item.content === other.content && item.status === other.status;
  });
}

/**
 * 三种 plan 类 update（plan / plan_update / plan_removed）的共享应用路径：
 * 归一化 → 分组应用 → 与当前快照 plan 经 samePlanState 去重 → commitState。
 * file / markdown 形态没有可映射的条目，记 debug 日志后不改快照。
 * 回合外到达同样适用（commitState 不依赖 openTurn）；冷加载无补写逻辑（重放即权威）。
 */
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { ProjectionContext } from "./projectionContext.js";

export function applyPlanUpdateToProjection(
  ctx: ProjectionContext,
  commitState: (patch: { plan: PlanState | null }) => void,
  update: SessionUpdate,
): void {
  if (update.sessionUpdate === "plan") {
    // entries 非数组忽略（不要当成空数组去清空 default 组）。
    if (!Array.isArray(update.entries)) {
      ctx.debugLog("plan ignored: entries is not an array");
      return;
    }
    const entries = normalizePlanEntries(update.entries);
    // 与 config_option_update 的守卫同口径：非空数组但净化后全空 → 忽略本次更新；
    // 显式空数组 [] 才是清空语义（全坏项不能把既有分组清掉）。
    if (update.entries.length > 0 && entries.length === 0) {
      ctx.debugLog(`plan ignored: all ${String(update.entries.length)} entries invalid`);
      return;
    }
    applyPlanGroupToSnapshot(ctx, commitState, "default", entries);
    return;
  }
  if (update.sessionUpdate === "plan_update") {
    const plan = update.plan;
    if (typeof plan !== "object" || plan === null || Array.isArray(plan)) {
      ctx.debugLog("plan_update ignored: plan is not an object");
      return;
    }
    const typedPlan = plan as { planId?: unknown; type?: unknown; entries?: unknown };
    if (!isValidPlanId(typedPlan.planId)) {
      ctx.debugLog("plan_update ignored: malformed planId");
      return;
    }
    if (typedPlan.type !== "items") {
      // 「计划在某个文件 / 一段 markdown 里」：没有可映射的条目，本阶段不改快照。
      ctx.debugLog(`plan_update type=${clipForLog(typedPlan.type)} ignored: no entries to map`);
      return;
    }
    // entries 非数组忽略（不要当成空数组去清空该组）。
    if (!Array.isArray(typedPlan.entries)) {
      ctx.debugLog("plan_update ignored: entries is not an array");
      return;
    }
    const entries = normalizePlanEntries(typedPlan.entries);
    // 全坏项守卫：同上，非空数组全部无效时忽略，不清空该组。
    if (typedPlan.entries.length > 0 && entries.length === 0) {
      ctx.debugLog(`plan_update ignored: all ${String(typedPlan.entries.length)} entries invalid`);
      return;
    }
    applyPlanGroupToSnapshot(ctx, commitState, typedPlan.planId, entries);
    return;
  }
  if (update.sessionUpdate === "plan_removed") {
    if (!isValidPlanId(update.planId)) {
      ctx.debugLog("plan_removed ignored: malformed planId");
      return;
    }
    applyPlanGroupToSnapshot(ctx, commitState, update.planId, null);
    return;
  }
}

function applyPlanGroupToSnapshot(
  ctx: ProjectionContext,
  commitState: (patch: { plan: PlanState | null }) => void,
  planId: string,
  entries: NormalizedPlanEntry[] | null,
): void {
  const next = applyPlanGroup(ctx.snapshot.plan, planId, entries, ctx.now());
  if (samePlanState(ctx.snapshot.plan, next)) return;
  commitState({ plan: next });
}
