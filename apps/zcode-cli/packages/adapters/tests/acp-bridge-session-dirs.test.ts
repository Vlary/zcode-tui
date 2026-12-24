import { describe, expect, it } from "vitest";
import {
  ACP_MAX_ADDITIONAL_DIRECTORIES,
  normalizeAdditionalDirectories,
} from "../src/acp/session-config.js";

// normalizeAdditionalDirectories 的纯函数单测：ACP session/new|load|resume 的
// additionalDirectories → app-server session/create|resume 的同名字段（校验、
// 去重、剔除与 cwd 相同项）。非法输入在 spawn 之前同步 -32602。

/** 捕获映射函数抛出的错误（预期 -32602 的 RequestError）。 */
function errorOf(action: () => unknown): { code?: number; message?: string } {
  try {
    action();
  } catch (error) {
    return error as { code?: number; message?: string };
  }
  throw new Error("expected the mapping call to throw");
}

describe("normalizeAdditionalDirectories", () => {
  const CWD = "/work";

  it("请求未带（undefined）→ undefined，调用方不发该字段", () => {
    expect(normalizeAdditionalDirectories(undefined, CWD)).toBeUndefined();
  });

  it("去重、剔除与 cwd 相同项；全被剔除或空数组 → undefined", () => {
    expect(normalizeAdditionalDirectories(["/a", "/a", CWD, "/b"], CWD)).toEqual(["/a", "/b"]);
    expect(normalizeAdditionalDirectories([CWD], CWD)).toBeUndefined();
    expect(normalizeAdditionalDirectories([], CWD)).toBeUndefined();
  });

  it("相对路径 / 空串 / 非字符串项 → -32602", () => {
    for (const bad of ["relative/path", "", ".", 42, null]) {
      const error = errorOf(() => normalizeAdditionalDirectories([bad], CWD));
      expect(error.code).toBe(-32602);
      expect(error.message).toContain("absolute paths");
    }
  });

  it("非数组 → -32602；超过 256 项 → -32602", () => {
    expect(errorOf(() => normalizeAdditionalDirectories("/a", CWD)).code).toBe(-32602);
    const oversized = Array.from(
      { length: ACP_MAX_ADDITIONAL_DIRECTORIES + 1 },
      (_, index) => `/dir-${index}`,
    );
    const error = errorOf(() => normalizeAdditionalDirectories(oversized, CWD));
    expect(error.code).toBe(-32602);
    expect(error.message).toContain(String(ACP_MAX_ADDITIONAL_DIRECTORIES));
    // 边界内（256 项）放行。
    expect(normalizeAdditionalDirectories(oversized.slice(0, -1), CWD)).toHaveLength(
      ACP_MAX_ADDITIONAL_DIRECTORIES,
    );
  });
});
