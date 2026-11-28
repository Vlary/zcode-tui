import { z } from "zod";

/**
 * harness 会话选项（模型 / 推理档位 / 速度 / 模式等）与模式目录（fork additive）。
 *
 * 来源：ACP `session/new` / `session/load` / `session/set_config_option` 响应与
 * `config_option_update` 通知里的 SessionConfigOption / modes，经 server 归一化后
 * 进快照 `config.harness.options` / `config.harness.modes`，随 delta 持久化与回放。
 * UI 的选项菜单据此展示；切换经 `setHarnessConfigOption` 命令（→ `session/
 * set_config_option`）生效。字段全部是具体类型，快照要经 JSON 与 wire 传输。
 */
export const harnessConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  category: z.string().nullable().optional(),
  type: z.enum(["select", "boolean"]),
  currentValue: z.union([z.string(), z.boolean(), z.number(), z.null()]).optional(),
  options: z.array(z.object({ value: z.string(), name: z.string() })).optional(),
  placeholder: z.string().nullable().optional(),
});
export type HarnessConfigOption = z.infer<typeof harnessConfigOptionSchema>;

export const harnessModesSchema = z.object({
  currentModeId: z.string(),
  availableModes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().optional(),
    }),
  ),
});
export type HarnessModes = z.infer<typeof harnessModesSchema>;
