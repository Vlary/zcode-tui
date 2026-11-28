/**
 * harness 模型选项的读取辅助（复审 N4 拆分：harnessRuntime.ts 已贴近单文件行数
 * 上限，这段纯函数与其入参形状拆到这里——仅被 harnessRuntime.ts 使用，无独立状态）。
 */

interface ModelOptionLike {
  id?: string;
  category?: string | null;
  currentValue?: string | boolean | number | null;
}

/** 取 harness configOptions 中 category=model 的 select 当前值（模型名）。 */
export function pickHarnessModelName(
  configOptions: Array<ModelOptionLike> | null | undefined,
): string | null {
  for (const option of configOptions ?? []) {
    if (option.category === "model" && typeof option.currentValue === "string") {
      return option.currentValue;
    }
  }
  return null;
}
