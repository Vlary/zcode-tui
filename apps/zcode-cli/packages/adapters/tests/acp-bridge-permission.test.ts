import { describe, expect, it } from "vitest";
import { buildAcpPermissionOptions, resolveAcpPermissionResponse } from "../src/acp/permissions.js";

// 权限中继映射的单测（修复回归锚点）。注意：直接 import src（不是
// @zcode/adapters/acp）——后者指向 dist 构建产物，测试必须对当前源码生效；
// 权限辅助已从 index.ts 拆到 permissions.ts：
// 旧实现按 optionId 字符串猜测 decision（'deny'?'deny':'allow'），存在两类缺陷——
// escalate/modify 被 静默放大为 allow（权限放大），allow_project 的
// permissionUpdates（项目持久规则）与 allowSession 语义被丢弃。正确语义是
// optionId→原 option 映射、应答原样回选 option.response。

const wireOptions = [
  {
    optionId: "allow_once",
    kind: "allow_once",
    name: "Allow once",
    response: { decision: "allow", reason: "Approved once" },
  },
  {
    optionId: "allowSession",
    kind: "allow_session",
    name: "Always allow in this session",
    response: { decision: "allow", reason: "Approved for this session" },
  },
  {
    optionId: "allow_project",
    kind: "allow_always",
    name: "Always allow in this project",
    response: {
      decision: "allow",
      reason: "Approved for this project",
      permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash" }] }],
    },
  },
  {
    optionId: "deny",
    kind: "deny",
    name: "Deny",
    response: { decision: "deny", reason: "rejected by user" },
  },
  {
    // schema 合法值：decision 枚举还有 escalate/modify，绝不能映射成 allow。
    optionId: "escalate_once",
    kind: "allow_once",
    name: "Escalate",
    response: { decision: "escalate", reason: "needs elevation" },
  },
];

describe("buildAcpPermissionOptions", () => {
  it("按 wire 的 optionId 建映射（不再只读 option.name）", () => {
    const { optionById, request } = buildAcpPermissionOptions(wireOptions);
    expect(optionById.size).toBe(5);
    expect(request.map((option) => option.optionId)).toEqual([
      "allow_once",
      "allowSession",
      "allow_project",
      "deny",
      "escalate_once",
    ]);
    // 展示 kind 按闭集投影：deny→reject_once、allow_always/allow_project→allow_always。
    expect(request.find((option) => option.optionId === "deny")?.kind).toBe("reject_once");
    expect(request.find((option) => option.optionId === "allow_project")?.kind).toBe(
      "allow_always",
    );
    expect(request.find((option) => option.optionId === "allowSession")?.kind).toBe("allow_once");
  });

  it("optionId 缺失时回退 option.name（防御读取）", () => {
    const { optionById } = buildAcpPermissionOptions([{ name: "allow" }]);
    expect(optionById.has("allow")).toBe(true);
  });
});

describe("resolveAcpPermissionResponse", () => {
  it("selected 原样回选 option.response（含 permissionUpdates，不猜测 decision）", () => {
    const { optionById } = buildAcpPermissionOptions(wireOptions);
    const resolved = resolveAcpPermissionResponse(
      { outcome: { outcome: "selected", optionId: "allow_project" } },
      optionById,
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.result).toEqual(wireOptions[2]!.response);
      expect(resolved.result["permissionUpdates"]).toBeDefined();
    }
  });

  it("escalate 决定不会被静默放大为 allow", () => {
    const { optionById } = buildAcpPermissionOptions(wireOptions);
    const resolved = resolveAcpPermissionResponse(
      { outcome: { outcome: "selected", optionId: "escalate_once" } },
      optionById,
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.result["decision"]).toBe("escalate");
    }
  });

  it("cancelled 与未知形态保守 deny（绝不回退 allow）", () => {
    const { optionById } = buildAcpPermissionOptions(wireOptions);
    for (const response of [
      { outcome: { outcome: "cancelled" } },
      undefined,
      { something: true },
    ]) {
      const resolved = resolveAcpPermissionResponse(response, optionById);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.result["decision"]).toBe("deny");
      }
    }
  });

  it("未知 optionId 回错误（不猜测应答）", () => {
    const { optionById } = buildAcpPermissionOptions(wireOptions);
    const resolved = resolveAcpPermissionResponse(
      { outcome: { outcome: "selected", optionId: "allow" } },
      optionById,
    );
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error.code).toBe(-32602);
    }
  });
});
