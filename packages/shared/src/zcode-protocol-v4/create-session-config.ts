import { z } from "zod";
import { modelSelectionSchema } from "../model-selection.js";

export const createSessionRequestedConfigSchema = z.object({
  modelSelection: modelSelectionSchema.optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  thought: z.string().optional(),
  followupMode: z.enum(["queue", "guide"]).optional(),
  // Bugfix：createSession.config 表达“请求覆盖字段”，不能复用 snapshot 的
  // sessionConfigStateSchema.partial()；snapshot 为兼容旧快照给 mode 设了 default("build")，
  // 会把“没传 mode”误变成“请求切回 build”，覆盖 workspace 默认 yolo。
  mode: z.string().optional(),
  planEnabled: z.boolean().optional(),
  // additive：选择把会话交给哪个外部 agent harness（Claude Code / Gemini CLI 等的 ACP
  // 适配器）。由 host 的 Agent Harness 路由层消费：带该字段的 createSession 不进入
  // ZCode agent，交给 harness runtime。注意：未装配路由层时该字段被 schema 剥离，
  // 会话会静默改用 ZCode agent 执行（不是 fail-closed）——装配 facade 之前 UI 不应
  // 发送该字段。
  harness: z.object({ id: z.string().trim().min(1).max(128) }).optional(),
});
