// harness 会话身份 additive 字段守护测试（fork：Agent Harness 任务索引打通）。
// 两个 schema 两侧都是 additive 可选项：任务行 meta_json 带字段必须原样保留
// （zcodeTaskMetaSchema 非 strict——不加字段会被 zod 静默剥离，读行时身份丢失）；
// 旧协议 session 快照带字段必须保留（zcodeSessionInfoSchema 是 strict——不加字段
// 整个 parse 直接失败）；不带字段/旧数据必须照常解析（向后兼容）。
import { describe, expect, it } from "vitest";
import { zcodeSessionInfoSchema } from "../src/zcode-protocol-legacy-types.js";
import { zcodeTaskMetaSchema } from "../src/validation.js";

const sessionInfoBase = {
  sessionId: "sess_harness_1",
  workspace: { workspacePath: "/tmp/ws", workspaceKey: "/tmp/ws" },
  sessionKind: "interactive",
  title: "t",
  mode: "build",
  status: "idle",
  createdAt: 1,
  updatedAt: 2,
};

describe("zcodeTaskMetaSchema.harness（additive）", () => {
  it("带 harness parse 后字段保留且形状正确", () => {
    const base = {
      taskId: "t1",
      traceId: "tr1",
      title: "标题",
      workspacePath: "/tmp/ws",
      createdAt: 1,
      updatedAt: 2,
      mode: "default",
    };
    const parsed = zcodeTaskMetaSchema.parse({
      ...base,
      harness: { id: "echo", name: "Echo" },
    });
    expect(parsed.harness).toEqual({ id: "echo", name: "Echo" });
    // name 缺席合法；空 id 拒绝。
    expect(zcodeTaskMetaSchema.safeParse({ ...base, harness: { id: "echo" } }).success).toBe(true);
    expect(zcodeTaskMetaSchema.safeParse({ ...base, harness: { id: "" } }).success).toBe(false);
  });

  it("不带 harness parse 通过且字段缺席（旧数据兼容）", () => {
    const parsed = zcodeTaskMetaSchema.parse({
      taskId: "t1",
      traceId: "tr1",
      title: "",
      workspacePath: "/tmp/ws",
      createdAt: 0,
      updatedAt: 0,
      mode: "default",
    });
    expect(parsed.harness).toBeUndefined();
  });
});

describe("zcodeSessionInfoSchema.harness（additive，strict schema）", () => {
  it("带 harness parse 后字段保留；内层空 id 拒绝", () => {
    const withHarness = zcodeSessionInfoSchema.parse({
      ...sessionInfoBase,
      harness: { id: "echo", name: "Echo" },
    });
    expect(withHarness.harness).toEqual({ id: "echo", name: "Echo" });
    expect(
      zcodeSessionInfoSchema.safeParse({ ...sessionInfoBase, harness: { id: "" } }).success,
    ).toBe(false);
  });

  it("不带 harness 照常解析（旧快照兼容）", () => {
    const parsed = zcodeSessionInfoSchema.parse(sessionInfoBase);
    expect(parsed.harness).toBeUndefined();
  });
});
