import { describe, expect, it } from "vitest";
import {
  fromAcpElicitationResponse,
  toAcpElicitationRequest,
  type ZcodeUserInputRequestParamsLike,
} from "../src/acp/elicitation.js";

// questions <-> requestedSchema 映射单测。键名依据 interaction-broker.ts：
// AskUserQuestion 读 content.answers[question 文本]（normalizeAskUserQuestionAnswers
// 625-653 行）；ExitPlanMode 审批读同键（normalizePlanApprovalAnswer 587-598 行），
// 值须为 "approve"（EXIT_PLAN_MODE_APPROVAL_APPROVE 58-59 行）。因此 ACP 表单的
// 枚举值与应答都用 option.value（协议必填，zcodeUserInputOptionSchema 2891-2898 行）。

const askParams: ZcodeUserInputRequestParamsLike = {
  requestId: "req-2",
  sessionId: "sess_1",
  toolName: "AskUserQuestion",
  questions: [
    {
      question: "Which color?",
      header: "Color",
      multiSelect: false,
      options: [
        { value: "Red", label: "Red", description: "warm" },
        { value: "Blue", label: "Blue", description: "cool" },
      ],
    },
  ],
};

describe("toAcpElicitationRequest", () => {
  it("单题构造 form 请求（enum 用 option.value，title=header，description=question）", () => {
    const request = toAcpElicitationRequest(askParams, "sess_1");
    expect(request).toEqual({
      mode: "form",
      sessionId: "sess_1",
      message: "Which color?",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Color",
            description: "Which color?",
            enum: ["Red", "Blue"],
          },
        },
        required: ["q0"],
      },
    });
  });

  it("多题拼接 message，题序对齐 q0/q1", () => {
    const request = toAcpElicitationRequest(
      {
        ...askParams,
        prompt: undefined,
        questions: [
          { question: "Q one?", header: "One", options: [{ value: "a", label: "a" }] },
          { question: "Q two?", header: "Two", options: [{ value: "b", label: "b" }] },
        ],
      },
      "sess_1",
    );
    expect(request).toMatchObject({ message: "Q one?\nQ two?" });
    const schema = (
      request as { requestedSchema: { required: string[]; properties: Record<string, unknown> } }
    ).requestedSchema;
    expect(schema.required).toEqual(["q0", "q1"]);
    expect(Object.keys(schema.properties)).toEqual(["q0", "q1"]);
  });

  it("multiSelect 用 array + items.enum（SDK MultiSelectPropertySchema.items = {type:'string',enum}）", () => {
    const request = toAcpElicitationRequest(
      {
        ...askParams,
        questions: [
          {
            question: "Pick tags",
            header: "Tags",
            multiSelect: true,
            options: [
              { value: "x", label: "x" },
              { value: "y", label: "y" },
            ],
          },
        ],
      },
      "sess_1",
    );
    expect(
      (request as { requestedSchema: { properties: Record<string, Record<string, unknown>> } })
        .requestedSchema.properties["q0"],
    ).toEqual({
      type: "array",
      title: "Tags",
      description: "Pick tags",
      items: { type: "string", enum: ["x", "y"] },
    });
  });

  it("prompt 优先于 question 拼接；toolCallId 透传", () => {
    const request = toAcpElicitationRequest(
      { ...askParams, prompt: "Please answer", toolCallId: "tc7" },
      "sess_1",
    );
    expect(request).toMatchObject({ message: "Please answer", toolCallId: "tc7" });
  });

  it("MCP elicitation（schema.interaction === mcp_elicitation）：用 requestedSchema 构造 ACP 表单", () => {
    // 真实 wire（bootstrap interaction-broker.ts:308-324）：schema 是
    // { interaction, serverName, requestedSchema } 包裹对象，questions 恒为合成项；
    // 旧「无 questions 时原样透传 schema」分支在真实 wire 上不可达，已删除。
    const schemaParams: ZcodeUserInputRequestParamsLike = {
      prompt: "Pick your name",
      schema: {
        interaction: "mcp_elicitation",
        serverName: "demo",
        requestedSchema: {
          type: "object",
          properties: {
            name: { type: "string", title: "Name", description: "Your name" },
            count: { type: "integer", title: "Count" },
            ok: { type: "boolean", title: "Ok" },
            mode: { type: "string", title: "Mode", enum: ["fast", "slow"] },
          },
          required: ["name"],
        },
      },
    };
    const request = toAcpElicitationRequest(schemaParams, "sess_1");
    // question 文本对齐 broker 的 mcpElicitationQuestions：
    // question = field.description ?? `${message}\n\n${header}`、header = title ?? name。
    expect(request).toEqual({
      mode: "form",
      sessionId: "sess_1",
      message: "Pick your name",
      requestedSchema: {
        type: "object",
        properties: {
          q0: { type: "string", title: "Your name", description: "Your name" },
          q1: {
            type: "integer",
            title: "Pick your name\n\nCount",
            description: "Pick your name\n\nCount",
          },
          q2: {
            type: "boolean",
            title: "Pick your name\n\nOk",
            description: "Pick your name\n\nOk",
          },
          q3: {
            type: "string",
            title: "Pick your name\n\nMode",
            description: "Pick your name\n\nMode",
            enum: ["fast", "slow"],
          },
        },
        required: ["q0"],
      },
    });
  });

  it("无 questions 且非 mcp_elicitation 包裹的 schema 返回 null（真实 wire 上不可达，保守 decline）", () => {
    expect(toAcpElicitationRequest({}, "sess_1")).toBeNull();
    expect(toAcpElicitationRequest({ prompt: "hi" }, "sess_1")).toBeNull();
    // 旧透传分支锚定的裸 requestedSchema 已不可达
    expect(
      toAcpElicitationRequest(
        { schema: { type: "object", properties: { name: { type: "string" } } } },
        "sess_1",
      ),
    ).toBeNull();
    expect(toAcpElicitationRequest({ schema: { type: "string" } }, "sess_1")).toBeNull();
    expect(toAcpElicitationRequest({ schema: "nope" }, "sess_1")).toBeNull();
  });

  it("question 非空的题目才参与（to/from 下标一致）", () => {
    const request = toAcpElicitationRequest(
      {
        questions: [
          { question: "", header: "bad", options: [{ value: "a", label: "a" }] },
          { question: "Real?", header: "Real", options: [{ value: "b", label: "b" }] },
        ],
      },
      "sess_1",
    );
    const schema = (
      request as { requestedSchema: { properties: Record<string, unknown>; required: string[] } }
    ).requestedSchema;
    expect(schema.required).toEqual(["q0"]);
    expect(schema.properties["q0"]).toMatchObject({ description: "Real?", enum: ["b"] });
  });
});

describe("fromAcpElicitationResponse", () => {
  it("accept 折叠成 content.answers[question 文本]=option.value（broker 解析键名）", () => {
    const mapped = fromAcpElicitationResponse(
      { action: "accept", content: { q0: "Blue" } },
      askParams,
    );
    expect(mapped).toEqual({ action: "accept", content: { answers: { "Which color?": "Blue" } } });
  });

  it("多选答案传数组（broker normalizeAnswerValue 会 join）", () => {
    const multiParams: ZcodeUserInputRequestParamsLike = {
      questions: [
        {
          question: "Pick tags",
          header: "Tags",
          multiSelect: true,
          options: [
            { value: "x", label: "x" },
            { value: "y", label: "y" },
          ],
        },
      ],
    };
    const mapped = fromAcpElicitationResponse(
      { action: "accept", content: { q0: ["x", "y"] } },
      multiParams,
    );
    expect(mapped).toEqual({ action: "accept", content: { answers: { "Pick tags": ["x", "y"] } } });
  });

  it("ExitPlanMode 审批：value 'approve' 命中 broker 的 allow 分支", () => {
    const planParams: ZcodeUserInputRequestParamsLike = {
      toolName: "ExitPlanMode",
      questions: [
        {
          question: "Review this implementation plan.",
          header: "Plan",
          options: [
            {
              value: "approve",
              label: "Approve",
              description: "Exit plan mode and start implementation.",
            },
          ],
        },
      ],
    };
    const mapped = fromAcpElicitationResponse(
      { action: "accept", content: { q0: "approve" } },
      planParams,
    );
    expect(mapped).toEqual({
      action: "accept",
      content: { answers: { "Review this implementation plan.": "approve" } },
    });
  });

  it("decline / cancel 原样；accept 但必答题全空 → 保守 cancel（broker 会把空 answers 当自动继续）", () => {
    expect(fromAcpElicitationResponse({ action: "decline" }, askParams)).toEqual({
      action: "decline",
    });
    expect(fromAcpElicitationResponse({ action: "cancel" }, askParams)).toEqual({
      action: "cancel",
    });
    expect(fromAcpElicitationResponse({ action: "accept", content: {} }, askParams)).toEqual({
      action: "cancel",
    });
  });

  it("未知形态保守 cancel", () => {
    expect(fromAcpElicitationResponse(undefined, askParams)).toEqual({ action: "cancel" });
    expect(fromAcpElicitationResponse("junk", askParams)).toEqual({ action: "cancel" });
    expect(fromAcpElicitationResponse({ action: "later" }, askParams)).toEqual({
      action: "cancel",
    });
  });

  it("MCP elicitation：accept 折叠成 content.answers[question 文本]，原始类型字符串化（broker firstString 只收 string）", () => {
    const schemaParams: ZcodeUserInputRequestParamsLike = {
      prompt: "Pick your name",
      schema: {
        interaction: "mcp_elicitation",
        serverName: "demo",
        requestedSchema: {
          type: "object",
          properties: {
            name: { type: "string", title: "Name", description: "Your name" },
            count: { type: "integer", title: "Count" },
            ok: { type: "boolean", title: "Ok" },
          },
          required: ["name"],
        },
      },
    };
    const mapped = fromAcpElicitationResponse(
      { action: "accept", content: { q0: "abc", q1: 3, q2: true } },
      schemaParams,
    );
    expect(mapped).toEqual({
      action: "accept",
      content: {
        answers: {
          // question 文本与 mcpElicitationQuestions 逐字段对齐
          "Your name": "abc",
          "Pick your name\n\nCount": "3",
          "Pick your name\n\nOk": "true",
        },
      },
    });
  });

  it("MCP elicitation：必答字段全空的 accept → cancel", () => {
    const schemaParams: ZcodeUserInputRequestParamsLike = {
      prompt: "Pick your name",
      schema: {
        interaction: "mcp_elicitation",
        serverName: "demo",
        requestedSchema: {
          type: "object",
          properties: { name: { type: "string", title: "Name" } },
          required: ["name"],
        },
      },
    };
    expect(
      fromAcpElicitationResponse({ action: "accept", content: { q0: "" } }, schemaParams),
    ).toEqual({ action: "cancel" });
    expect(fromAcpElicitationResponse({ action: "accept", content: {} }, schemaParams)).toEqual({
      action: "cancel",
    });
  });
});
