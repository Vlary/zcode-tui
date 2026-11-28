import { describe, expect, it } from "vitest";
import {
  ACP_PROMPT_IMAGE_MAX_BYTES,
  ACP_PROMPT_MAX_IMAGE_ATTACHMENTS,
  buildPromptPayload,
} from "../src/acp/session-config.js";

// buildPromptPayload 的 image 块映射单测：data/file:// 两条产物路径、mimeType 与
// base64 校验、20MiB 大小上限、16 张数量上限（检查前置）。文本折叠与占位行用例在
// acp-bridge-prompt-content.test.ts。

/** 捕获映射函数抛出的错误（预期 -32602 的 RequestError）。 */
function errorOf(action: () => unknown): { code?: number; message?: string } {
  try {
    action();
  } catch (error) {
    return error as { code?: number; message?: string };
  }
  throw new Error("expected the mapping call to throw");
}

describe("buildPromptPayload: image 块 → attachments（data 路径）", () => {
  it("data 与 file:// uri 并存：data 优先，产物是 dataBase64 而非 localPath", () => {
    const payload = buildPromptPayload([
      { type: "image", data: "AAAA", mimeType: "image/png", uri: "file:///tmp/pic.png" },
    ]);
    expect(payload.attachments).toEqual([
      { kind: "image", dataBase64: "AAAA", mimeType: "image/png" },
    ]);
  });

  it("data 含 whitespace：剥掉空白后接受（base64 容忍空白）", () => {
    expect(
      buildPromptPayload([{ type: "image", data: "QQ==\n  ", mimeType: "image/png" }]).attachments,
    ).toEqual([{ kind: "image", dataBase64: "QQ==", mimeType: "image/png" }]);
    expect(
      buildPromptPayload([{ type: "image", data: "SGVs bG8=", mimeType: "image/png" }]).attachments,
    ).toEqual([{ kind: "image", dataBase64: "SGVsbG8=", mimeType: "image/png" }]);
  });

  it("mimeType 缺失或空串 → -32602（app-server 会拼出不合法的 data:image/*;base64）", () => {
    const missing = errorOf(() => buildPromptPayload([{ type: "image", data: "AAAA" }]));
    expect(missing.code).toBe(-32602);
    expect(missing.message).toContain("mimeType");
    const empty = errorOf(() =>
      buildPromptPayload([{ type: "image", data: "AAAA", mimeType: "" }]),
    );
    expect(empty.code).toBe(-32602);
    expect(empty.message).toContain("mimeType");
  });

  it("空 data 且无 uri → -32602；data 非 base64 → -32602", () => {
    const empty = errorOf(() =>
      buildPromptPayload([{ type: "image", data: "", mimeType: "image/png" }]),
    );
    expect(empty.code).toBe(-32602);
    expect(empty.message).toContain("without base64 data");
    const bad = errorOf(() =>
      buildPromptPayload([{ type: "image", data: "a@bc", mimeType: "image/png" }]),
    );
    expect(bad.code).toBe(-32602);
    expect(bad.message).toContain("not valid base64");
  });

  it("解码后超过 20MiB → -32602（对齐 app-server attachmentMaxBytes）；边界 20MiB 放行", () => {
    const oversized = Buffer.alloc(ACP_PROMPT_IMAGE_MAX_BYTES + 1024, 0x41).toString("base64");
    const error = errorOf(() =>
      buildPromptPayload([{ type: "image", data: oversized, mimeType: "image/png" }]),
    );
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("too large");
    const within = Buffer.alloc(ACP_PROMPT_IMAGE_MAX_BYTES, 0x41).toString("base64");
    expect(
      buildPromptPayload([{ type: "image", data: within, mimeType: "image/png" }]).attachments,
    ).toHaveLength(1);
  });
});

describe("buildPromptPayload: image 数量上限（检查前置）", () => {
  it("恰好 16 张通过（上限边界），17 张 → -32602 且 message 含上限", () => {
    const blocks = Array.from({ length: ACP_PROMPT_MAX_IMAGE_ATTACHMENTS }, () => ({
      type: "image",
      data: "AAAA",
      mimeType: "image/png",
    }));
    expect(buildPromptPayload(blocks).attachments).toHaveLength(ACP_PROMPT_MAX_IMAGE_ATTACHMENTS);
    const tooMany = errorOf(() =>
      buildPromptPayload([...blocks, { type: "image", data: "AAAA", mimeType: "image/png" }]),
    );
    expect(tooMany.code).toBe(-32602);
    expect(tooMany.message).toContain(String(ACP_PROMPT_MAX_IMAGE_ATTACHMENTS));
  });

  it("数量检查先于逐张校验：第 1 张是非法 base64 的 17 张请求也先抛 too many", () => {
    const blocks = [
      { type: "image", data: "a@bc", mimeType: "image/png" },
      ...Array.from({ length: ACP_PROMPT_MAX_IMAGE_ATTACHMENTS }, () => ({
        type: "image",
        data: "AAAA",
        mimeType: "image/png",
      })),
    ];
    const error = errorOf(() => buildPromptPayload(blocks));
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("too many");
  });
});

describe("buildPromptPayload: image 块的 file:// uri 防御分支（仅无 data 时走）", () => {
  it("file:///abs/path → localPath；localhost host 等价本地；percent-encoding 解码", () => {
    expect(
      buildPromptPayload([{ type: "image", uri: "file:///tmp/pic.png", mimeType: "image/png" }])
        .attachments,
    ).toEqual([{ kind: "image", localPath: "/tmp/pic.png", mimeType: "image/png" }]);
    expect(
      buildPromptPayload([
        { type: "image", uri: "file://localhost/tmp/pic.png", mimeType: "image/png" },
      ]).attachments,
    ).toEqual([{ kind: "image", localPath: "/tmp/pic.png", mimeType: "image/png" }]);
    expect(
      buildPromptPayload([{ type: "image", uri: "file:///tmp/a%20b.png", mimeType: "image/png" }])
        .attachments,
    ).toEqual([{ kind: "image", localPath: "/tmp/a b.png", mimeType: "image/png" }]);
  });

  it("指向目录的 file:///tmp/（结尾分隔符）→ -32602", () => {
    const error = errorOf(() =>
      buildPromptPayload([{ type: "image", uri: "file:///tmp/", mimeType: "image/png" }]),
    );
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("without base64 data");
  });

  it("Windows drive-letter 形态在 POSIX 宿主 → -32602（fileURLToPath 不抛错但产物无意义）", () => {
    const error = errorOf(() =>
      buildPromptPayload([
        { type: "image", uri: "file:///C:/Users/me/pic.png", mimeType: "image/png" },
      ]),
    );
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("without base64 data");
  });

  it("非 file 协议 uri / 远端 host → -32602", () => {
    const https = errorOf(() =>
      buildPromptPayload([{ type: "image", uri: "https://a.b/c.png", mimeType: "image/png" }]),
    );
    expect(https.code).toBe(-32602);
    const remoteHost = errorOf(() =>
      buildPromptPayload([
        { type: "image", uri: "file://server/share/pic.png", mimeType: "image/png" },
      ]),
    );
    expect(remoteHost.code).toBe(-32602);
    expect(remoteHost.message).toContain("without base64 data");
  });
});
