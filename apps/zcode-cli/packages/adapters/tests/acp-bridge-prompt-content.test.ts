import { describe, expect, it } from "vitest";
import {
  ACP_PROMPT_MAX_CONTENT_CHARS,
  ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS,
  buildPromptPayload,
} from "../src/acp/session-config.js";

// buildPromptPayload 的纯函数单测（文本与大小上限部分）：输入未知形状的 wire
// content blocks，断言折叠出的 app-server session/send 参数（content + attachments），
// 以及各类非法输入的 -32602 拒绝（拒绝发生在 session/send 之前，不静默丢弃）。
// image 块的映射用例在 acp-bridge-prompt-image.test.ts，additionalDirectories 在
// acp-bridge-session-dirs.test.ts。

/** 捕获映射函数抛出的错误（预期 -32602 的 RequestError）。 */
function errorOf(action: () => unknown): { code?: number; message?: string } {
  try {
    action();
  } catch (error) {
    return error as { code?: number; message?: string };
  }
  throw new Error("expected the mapping call to throw");
}

describe("buildPromptPayload: 文本折叠", () => {
  it("text + 文本 resource + resource_link 组合：按序拼入、单换行分隔，无 attachments 键", () => {
    const payload = buildPromptPayload([
      { type: "text", text: "look:" },
      {
        type: "resource",
        resource: { uri: "file:///a.txt", text: "EMBED", mimeType: "text/plain" },
      },
      { type: "resource_link", name: "spec", uri: "https://example.com/spec" },
    ]);
    expect(payload.content).toBe("look:\nEMBED\n@spec (https://example.com/spec)");
    expect("attachments" in payload).toBe(false);
  });

  it("空块列表与缺省 → -32602（F7：空 prompt 没有合理语义，旧实现透传空 content）", () => {
    for (const blocks of [undefined, []]) {
      const error = errorOf(() => buildPromptPayload(blocks));
      expect(error.code).toBe(-32602);
      expect(error.message).toContain("zcode acp: prompt must contain at least one content block");
    }
    expect("attachments" in buildPromptPayload([{ type: "text", text: "hi" }])).toBe(false);
  });

  it("空 text 块与空 resource.text 不产生分隔残渣", () => {
    expect(
      buildPromptPayload([
        { type: "text", text: "" },
        { type: "resource", resource: { uri: "file:///a.txt", text: "" } },
        { type: "text", text: "real" },
      ]).content,
    ).toBe("real");
  });

  it("resource_link 缺 name：退化成裸 uri（SDK name 必填，wire 缺省防御）", () => {
    expect(buildPromptPayload([{ type: "resource_link", uri: "https://a.b/c" }]).content).toBe(
      "https://a.b/c",
    );
  });
});

describe("buildPromptPayload: 图片占位行", () => {
  it("image 块在其正文位置留 [image N]（N 按出现顺序从 1 起），文本按原位拼入", () => {
    const payload = buildPromptPayload([
      { type: "text", text: "before" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "text", text: "middle" },
      { type: "image", data: "BBBB", mimeType: "image/jpeg" },
      { type: "text", text: "after" },
    ]);
    expect(payload.content).toBe("before\n[image 1]\nmiddle\n[image 2]\nafter");
    expect(payload.attachments).toHaveLength(2);
  });

  it("text + image：占位行拼在文本之后", () => {
    const payload = buildPromptPayload([
      { type: "text", text: "see" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
    expect(payload.content).toBe("see\n[image 1]");
  });

  it("纯图片 prompt：content 是占位行（app-server content 为 z.string() 无 min(1)，非空串允许）", () => {
    const payload = buildPromptPayload([
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "image", data: "BBBB", mimeType: "image/jpeg" },
    ]);
    expect(payload.content).toBe("[image 1]\n[image 2]");
    expect(payload.attachments).toEqual([
      { kind: "image", dataBase64: "AAAA", mimeType: "image/png" },
      { kind: "image", dataBase64: "BBBB", mimeType: "image/jpeg" },
    ]);
  });
});

describe("buildPromptPayload: 内嵌正文大小上限", () => {
  it("resource.text 超过 200K 字符 → -32602；边界 200K 通过", () => {
    const oversized = errorOf(() =>
      buildPromptPayload([
        {
          type: "resource",
          resource: {
            uri: "file:///big.txt",
            text: "x".repeat(ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS + 1),
          },
        },
      ]),
    );
    expect(oversized.code).toBe(-32602);
    expect(oversized.message).toContain(String(ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS));
    const edge = buildPromptPayload([
      {
        type: "resource",
        resource: { uri: "file:///big.txt", text: "x".repeat(ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS) },
      },
    ]);
    expect(edge.content).toBe("x".repeat(ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS));
  });

  it("content 总长超过 1M 字符 → -32602（每块各自合法，拼接后超限）", () => {
    const chunk = "x".repeat(ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS);
    const blocks = Array.from({ length: 6 }, () => ({
      type: "resource",
      resource: { uri: "file:///big.txt", text: chunk },
    }));
    const error = errorOf(() => buildPromptPayload(blocks));
    expect(error.code).toBe(-32602);
    expect(error.message).toContain(String(ACP_PROMPT_MAX_CONTENT_CHARS));
  });
});

describe("buildPromptPayload: 不可表达块拒绝（整条 prompt 失败）", () => {
  it("audio → -32602", () => {
    const error = errorOf(() =>
      buildPromptPayload([{ type: "audio", data: "AAAA", mimeType: "audio/wav" }]),
    );
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("audio");
  });

  it("二进制 resource（blob）→ -32602 且 message 含 binary blob", () => {
    const error = errorOf(() =>
      buildPromptPayload([{ type: "resource", resource: { uri: "file:///a.bin", blob: "AAAA" } }]),
    );
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("binary blob");
  });

  it("无 text 无 blob 的 resource → -32602；未知类型 → -32602", () => {
    expect(errorOf(() => buildPromptPayload([{ type: "resource", resource: {} }])).code).toBe(
      -32602,
    );
    const unknown = errorOf(() => buildPromptPayload([{ type: "video", data: "AAAA" }]));
    expect(unknown.code).toBe(-32602);
    expect(unknown.message).toContain("video");
  });

  it("前面的合法块不能救后面的非法块：抛错且不返回部分结果", () => {
    const error = errorOf(() =>
      buildPromptPayload([
        { type: "text", text: "first" },
        { type: "audio", data: "AAAA", mimeType: "audio/wav" },
      ]),
    );
    expect(error.code).toBe(-32602);
  });
});
