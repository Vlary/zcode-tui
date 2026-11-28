import { z } from "zod";

/**
 * harness 会话的斜杠命令目录条目（fork additive）。
 *
 * 来源：外部 agent harness 经 ACP `session/update` 的 `available_commands_update` 推送，
 * 经 server 侧归一化（去前导 `/`、截断、去重）后投影进快照 `config.harness.commands`，
 * 随 delta 持久化与回放（state.updated 键级整体替换）。UI 的 `/` 面板据此展示；发送时
 * 命令以 `/名字` 文本原样交给 harness 解释，协议面不新增指令。
 */
export const harnessCommandSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputHint: z.string().optional(),
});
export type HarnessCommand = z.infer<typeof harnessCommandSchema>;
