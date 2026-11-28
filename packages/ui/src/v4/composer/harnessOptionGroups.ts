/**
 * harness 会话选项目录的分组与可渲染过滤（纯函数，V4HarnessOptionsMenu 的数据面）。
 *
 * 目录来自快照 config.harness.options（server 归一化后）；分组按 category 固定顺序
 * （model / thought_level / speed / model_config / mode），未知 category 按出现顺序排在
 * 「其他」。select 且无 options 的项没有可切换值（目录不完整），过滤掉；boolean 项保留。
 */
import type { HarnessConfigOption } from "@zcode/shared/zcode-protocol-v4";

export interface HarnessOptionGroup {
  /** 归一化的 category 文本（未知 category 原样保留，已知映射固定顺序键）。 */
  category: string;
  /** i18n 键（chat.harness.options.group.*）；未知 category 用 other。 */
  labelKey: string;
  options: HarnessConfigOption[];
}

/** 已知 category 的展示顺序与 i18n 键映射；未知的排在后面用 other。 */
const KNOWN_CATEGORY_ORDER: ReadonlyArray<{ category: string; labelKey: string }> = [
  { category: "model", labelKey: "chat.harness.options.group.model" },
  { category: "thought_level", labelKey: "chat.harness.options.group.thoughtLevel" },
  { category: "speed", labelKey: "chat.harness.options.group.speed" },
  { category: "model_config", labelKey: "chat.harness.options.group.modelConfig" },
  { category: "mode", labelKey: "chat.harness.options.group.mode" },
];
const OTHER_LABEL_KEY = "chat.harness.options.group.other";

function labelKeyOf(category: string): string {
  return (
    KNOWN_CATEGORY_ORDER.find((entry) => entry.category === category)?.labelKey ?? OTHER_LABEL_KEY
  );
}

/** select 且无 options 的项没有可切换值，过滤掉；boolean 项保留。 */
export function renderableHarnessOptions(
  options: readonly HarnessConfigOption[],
): HarnessConfigOption[] {
  return options.filter((option) => option.type === "boolean" || (option.options ?? []).length > 0);
}

/**
 * 是否应该渲染选项菜单：无可渲染选项（空目录，或只有 select 且无值列表的项）时
 * 不渲染——否则会出现一个点了没有任何内容的「选项」按钮。
 */
export function shouldRenderHarnessOptions(options: readonly HarnessConfigOption[]): boolean {
  return renderableHarnessOptions(options).length > 0;
}

/**
 * 按 category 分组：已知 category 按固定顺序，未知 category 按首次出现顺序排在最后
 * （labelKey 用 other，category 原文保留供副标题展示）。
 */
export function groupHarnessOptions(options: readonly HarnessConfigOption[]): HarnessOptionGroup[] {
  const knownGroups = KNOWN_CATEGORY_ORDER.map((entry) => ({
    ...entry,
    options: [] as HarnessConfigOption[],
  }));
  const unknownGroups = new Map<string, HarnessConfigOption[]>();
  for (const option of options) {
    const category = option.category ?? "";
    const known = knownGroups.find((group) => group.category === category);
    if (known !== undefined) {
      known.options.push(option);
      continue;
    }
    const bucket = unknownGroups.get(category);
    if (bucket !== undefined) {
      bucket.push(option);
    } else {
      unknownGroups.set(category, [option]);
    }
  }
  const groups: HarnessOptionGroup[] = knownGroups
    .filter((group) => group.options.length > 0)
    .map((group) => ({
      category: group.category,
      labelKey: labelKeyOf(group.category),
      options: group.options,
    }));
  for (const [category, bucket] of unknownGroups) {
    groups.push({ category, labelKey: OTHER_LABEL_KEY, options: bucket });
  }
  return groups;
}
