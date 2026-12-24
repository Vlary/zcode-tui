import { z } from "zod";
import { modelSelectionSchema } from "../model-selection.js";
import { harnessCommandSchema } from "./harness-commands.js";
import { harnessConfigOptionSchema, harnessModesSchema } from "./harness-options.js";
export { harnessCommandSchema, type HarnessCommand } from "./harness-commands.js";
export {
  harnessConfigOptionSchema,
  harnessModesSchema,
  type HarnessConfigOption,
  type HarnessModes,
} from "./harness-options.js";

// ── config──
export const sessionConfigStateSchema = z.object({
  /** Session 接受并持久化的稀疏选择意图；provider/model/thought 仅为 UI effective 投影。 */
  modelSelection: modelSelectionSchema.optional(),
  provider: z.string(),
  model: z.string(),
  thought: z.string(),
  // 思考档位是当前模型的能力，不是 workspace/UI 偏好。
  // default 仅用于兼容旧快照；新 agent 必须从 runtime 投影实际集合。
  thoughtLevels: z.array(z.string()).default([]),
  followupMode: z.enum(["queue", "guide"]),
  // additive（冻结面演进，同 meta 的裁决口径）：agent 协作模式（core CollaborationMode）。
  // 必须带 default 才不破坏旧快照/旧发送端的解析；投影经 SessionModeChanged 事件更新。
  mode: z.string().default("build"),
  planEnabled: z.boolean().optional(),
  /** 明确审批结果；草稿按 interactionId 消费一次，普通 mode 更新不重置它。 */
  permissionGrant: z.object({ interactionId: z.string().min(1) }).optional(),
  /** 最近工具转换的关联，供草稿定向同步；不新增可见历史事件。 */
  planTransition: z
    .object({
      toolCallId: z.string(),
      planEnabled: z.boolean(),
    })
    .optional(),
  // additive（同 meta 的裁决口径）：harness 会话的外部 agent 身份，会话创建后固定。
  // 必须带 optional 才不破坏旧快照/旧发送端的解析；由 harness runtime 在创建时写入。
  // commands 是 harness 推送的斜杠命令目录（available_commands_update 投影）；options
  // 与 modes 是会话选项目录（模型/推理档位/速度/模式等，session/new|load|set_config_
  // option 与 config_option_update 投影）。快照 config 键是整体替换语义，这些键随
  // harness 键一起被替换/清除。schema 不能是 strict：wire 帧校验经 statePatchSchema
  // parse 本对象，未知键会被剥离。
  harness: z
    .object({
      id: z.string(),
      name: z.string().optional(),
      commands: z.array(harnessCommandSchema).optional(),
      options: z.array(harnessConfigOptionSchema).optional(),
      modes: harnessModesSchema.optional(),
    })
    .optional(),
});
export type SessionConfigState = z.infer<typeof sessionConfigStateSchema>;

export const sessionModelTransitionSchema = z.object({
  eventId: z.string().min(1),
  origin: z.literal("registryFallback"),
  from: z.object({
    provider: z.string(),
    model: z.string(),
  }),
  to: z.object({
    provider: z.string(),
    model: z.string(),
  }),
});
export type SessionModelTransition = z.infer<typeof sessionModelTransitionSchema>;
