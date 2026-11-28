// ============================================================
// zcode `interaction/requestUserInput` <-> ACP `elicitation/create` 映射
// ============================================================
// 应答 content 的键名以 bootstrap interaction-broker.ts 的解析为准：
// - AskUserQuestion：normalizeAskUserQuestionAnswers（interaction-broker.ts
//   625-653 行）按 input.questions[].question 文本读
//   `content.answers[questionText]`（兼容 `content.answer_<i>` 与单题
//   `content.answer`），数组答案 join(", ")（normalizeAnswerValue 769-783 行）；
//   归一化结果只保留 answers/annotations 两个 schema 允许的字段
//   （normalizeAskUserQuestionResponseContent 600-623 行）。
// - ExitPlanMode 审批：normalizePlanApprovalAnswer（587-598 行）读
//   `content.answers["Review this implementation plan."] ?? content.answer_0 ??
//   content.answer`，值等于 "approve"（EXIT_PLAN_MODE_APPROVAL_APPROVE，58-59
//   行）才落到 allow 分支（planApprovalResponseToBrokerResult 551-585 行）。
//
// 因此 accept 应答统一折叠成 `{ answers: { <question 文本>: <option.value> } }`：
// option.value 是协议必填（zcodeUserInputOptionSchema，packages/shared
// zcode-protocol/index.ts 2891-2898 行），审批链路 value 是 "approve" 而展示
// label 是 "Approve"（createExitPlanModeApprovalQuestion 478-490 行），回传
// value 才能精确命中 allow；AskUserQuestion 的 value 恒等于 label
// （mapAskUserQuestion 508-520 行），回传 value 无损。
//
// 若请求带的是 `schema`（MCP elicitation 透传），真实 wire（bootstrap
// interaction-broker.ts:253-349 requestMcpElicitation）的 schema 是
// { interaction: "mcp_elicitation", serverName, requestedSchema } 包裹对象，且
// questions 恒由 mcpElicitationQuestions 合成。桥按 interaction 标记识别，用
// schema.requestedSchema 构造 ACP 表单，并把应答折叠回 broker 真正解析的
// content.answers[question 文本] 形状（mcpElicitationContentFromAnswers，
// zcode-protocol-v4/mcp-elicitation.ts:121-151——readAnswer 优先 answer_<i>、其次
// answers[question]、哨兵 __zcode_free_text__ 视为未回答；boolean/number 以
// firstString 只收 string，桥把 ACP 的原始类型应答字符串化后回传）。

import { bridgeMcpElicitationFields, type BridgeMcpElicitationField } from "./session-config.js";

export interface ZcodeUserInputOptionLike {
  value?: string;
  label?: string;
  description?: string;
}

export interface ZcodeUserInputQuestionLike {
  question?: string;
  header?: string;
  multiSelect?: boolean;
  options?: ZcodeUserInputOptionLike[];
}

/** zcodeUserInputRequestParamsSchema（packages/shared zcode-protocol/index.ts）的宽松读取形状。 */
export interface ZcodeUserInputRequestParamsLike {
  requestId?: string;
  sessionId?: string;
  turnId?: string;
  toolCallId?: string;
  toolName?: string;
  prompt?: string;
  questions?: ZcodeUserInputQuestionLike[];
  input?: unknown;
  schema?: unknown;
}

/** zcodeUserInputResponseSchema 的投影（桥回给 app-server 的 result）。 */
export interface ZcodeUserInputResponseLike {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
  reason?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 有效问题列表：question 文本是 broker 解析 answers 的键（757-767 行
 * readAskUserQuestionTexts 同样按 question 非空过滤），to/from 两侧共用同一
 * 过滤保证 `q<i>` 下标与 question 文本对齐。
 */
function readQuestions(
  params: ZcodeUserInputRequestParamsLike,
): Array<ZcodeUserInputQuestionLike & { question: string }> {
  return (params.questions ?? []).filter(
    (question): question is ZcodeUserInputQuestionLike & { question: string } =>
      optionalString(question?.question) !== undefined,
  );
}

/** 选项的枚举值：value 是协议必填且审批链路依赖它；label 仅作展示回退。 */
function readOptionValues(question: ZcodeUserInputQuestionLike): string[] {
  return (question.options ?? [])
    .map((option) => optionalString(option?.value) ?? optionalString(option?.label) ?? "")
    .filter((value) => value.length > 0);
}

/** MCP elicitation 的 ACP 表单属性构造：boolean/number 保持原始类型，enum 用 string 枚举。 */
function mcpFieldToAcpProperty(field: BridgeMcpElicitationField): Record<string, unknown> {
  const meta = { title: field.question, description: field.question };
  if (field.enumValues && field.enumValues.length > 0) {
    return { type: "string", ...meta, enum: field.enumValues };
  }
  return { type: field.acpType, ...meta };
}

/**
 * zcode 反向请求 -> ACP elicitation/create 请求参数。
 * 返回 null 表示没有可呈现的表单（无 questions 且无合法 schema），调用方应
 * 保守 decline，不替用户做选择。
 */
export function toAcpElicitationRequest(
  params: ZcodeUserInputRequestParamsLike,
  sessionId: string,
): Record<string, unknown> | null {
  const toolCallId = optionalString(params.toolCallId);
  const scope = toolCallId ? { toolCallId } : {};
  const questions = readQuestions(params);

  if (questions.length === 0) {
    // MCP elicitation（真实 wire：bootstrap interaction-broker.ts:308-324，
    // schema = { interaction: "mcp_elicitation", serverName, requestedSchema }，
    // questions 恒为合成项）。requestedSchema 之外的自由透传分支在真实 wire 上
    // 不可达，已删除：未识别的 schema 保守 decline。
    const schema = asRecord(params.schema);
    if (schema?.interaction !== "mcp_elicitation") return null;
    const requestedSchema = asRecord(schema.requestedSchema);
    if (!requestedSchema) return null;
    const message = optionalString(params.prompt) ?? "";
    const fields = bridgeMcpElicitationFields(requestedSchema, message);
    if (fields.length === 0) return null;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    fields.forEach((field, index) => {
      const key = `q${index}`;
      properties[key] = mcpFieldToAcpProperty(field);
      if (field.required) required.push(key);
    });
    return {
      mode: "form",
      sessionId,
      ...scope,
      message,
      requestedSchema: { type: "object", properties, required },
    };
  }

  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  questions.forEach((question, index) => {
    const key = `q${index}`;
    const values = readOptionValues(question);
    const meta = {
      ...(optionalString(question.header) ? { title: question.header } : {}),
      description: question.question,
    };
    properties[key] = question.multiSelect
      ? { type: "array", ...meta, items: { type: "string", enum: values } }
      : { type: "string", ...meta, enum: values };
    required.push(key);
  });
  return {
    mode: "form",
    sessionId,
    ...scope,
    message:
      optionalString(params.prompt) ?? questions.map((question) => question.question).join("\n"),
    requestedSchema: { type: "object", properties, required },
  };
}

/**
 * ACP elicitation/create 应答 -> 回给 app-server 的 zcodeUserInputResponse。
 * 未知形态（非 record / 未知 action）保守 cancel，不猜测用户意图。
 */
export function fromAcpElicitationResponse(
  response: unknown,
  params: ZcodeUserInputRequestParamsLike,
): ZcodeUserInputResponseLike {
  const record = asRecord(response);
  const action = optionalString(record?.action);
  if (action === "decline") return { action: "decline" };
  if (action === "cancel") return { action: "cancel" };
  if (action !== "accept") return { action: "cancel" };

  const content = asRecord(record?.content);
  const questions = readQuestions(params);

  // MCP elicitation：按 bridgeMcpElicitationFields 的索引/question 文本折叠回
  // broker 解析的 content.answers[question 文本]（mcpElicitationContentFromAnswers，
  // zcode-protocol-v4/mcp-elicitation.ts:121-151 的 answers[question] 路径；
  // boolean/number 以 firstString 只收 string，原始类型应答需字符串化）。
  const schema = asRecord(params.schema);
  if (schema?.interaction === "mcp_elicitation") {
    const requestedSchema = asRecord(schema.requestedSchema);
    if (!requestedSchema) return { action: "cancel" };
    const message = optionalString(params.prompt) ?? "";
    const fields = bridgeMcpElicitationFields(requestedSchema, message);
    const answers: Record<string, string> = {};
    fields.forEach((field, index) => {
      const answer = content?.[`q${index}`];
      if (answer === undefined || answer === null || answer === "") return;
      if (field.acpType === "boolean") {
        answers[field.question] = answer === true || answer === "true" ? "true" : "false";
        return;
      }
      if (field.acpType === "number" || field.acpType === "integer") {
        const numeric = typeof answer === "number" ? answer : Number(answer);
        if (!Number.isFinite(numeric)) return;
        answers[field.question] = String(numeric);
        return;
      }
      if (typeof answer === "string" && answer.length > 0) {
        answers[field.question] = answer;
      }
    });
    // 必答字段全空：broker 会把空 answers 当「自动继续」（interaction-broker.ts
    // 的空折叠语义），保守 cancel 不替用户提交半空表单。
    const missingRequired = fields.filter(
      (field) => field.required && answers[field.question] === undefined,
    );
    if (
      fields.some((field) => field.required) &&
      missingRequired.length === fields.filter((field) => field.required).length
    ) {
      return { action: "cancel" };
    }
    return { action: "accept", content: { answers } };
  }

  // questions 表单：content.q<i> 折叠回 broker 解析的 answers（键 = question 文本）。
  const answers: Record<string, string | string[]> = {};
  questions.forEach((question, index) => {
    const answer = content?.[`q${index}`];
    if (typeof answer === "string" && answer.length > 0) {
      answers[question.question] = answer;
      return;
    }
    // 多选（MultiSelectPropertySchema）：ACP 返回 string[]，broker 的
    // normalizeAnswerValue 对数组 join(", ")，原样传数组即可。
    if (Array.isArray(answer)) {
      const items = answer.filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      );
      if (items.length > 0) answers[question.question] = items;
    }
  });
  // accept 但必答题全空 → broker 视为「自动继续」（interaction-broker.ts:647-651
  // 对空 answers 的折叠语义），改保守 cancel，不替用户空提交。
  if (Object.keys(answers).length === 0) {
    return { action: "cancel" };
  }
  return { action: "accept", content: { answers } };
}
