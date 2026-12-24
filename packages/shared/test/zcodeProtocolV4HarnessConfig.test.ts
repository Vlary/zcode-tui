// createSession.config.harness additive 字段守护测试（fork：Agent Harness 路由层）。
// 该字段是 createSessionRequestedConfigSchema 与快照 sessionConfigStateSchema 两侧的
// additive 可选项：请求侧带字段必须原样保留（路由层据此选择 harness），快照侧带字段
// 必须保留（UI 识别 harness 会话）；不带字段/旧快照必须照常解析（向后兼容）。
// commands（斜杠命令目录）随 harness 键整体替换/清除（state.updated 键级替换语义，
// 键级替换的 apply 行为由投影测试覆盖）；这里守护 wire 校验链（statePatchSchema 复用
// sessionConfigStateSchema）parse 后 commands 不被剥离。
import { describe, expect, it } from "vitest";
import { createSessionRequestedConfigSchema } from "../src/zcode-protocol-v4/create-session-config.js";
import { commandPayloadSchemas } from "../src/zcode-protocol-v4/command.js";
import { conversationDeltaSchema } from "../src/zcode-protocol-v4/delta.js";
import { sessionConfigStateSchema } from "../src/zcode-protocol-v4/snapshot.js";

describe("createSession.config.harness（additive）", () => {
  it("请求侧：带 harness 字段 parse 后字段保留且形状正确", () => {
    const parsed = createSessionRequestedConfigSchema.parse({
      harness: { id: " echo " },
    });
    expect(parsed.harness).toEqual({ id: "echo" }); // trim 生效
  });

  it("请求侧：不带 harness 字段 parse 通过且字段缺席；空 id / 超长 id 拒绝", () => {
    const parsed = createSessionRequestedConfigSchema.parse({});
    expect(parsed.harness).toBeUndefined();
    expect(createSessionRequestedConfigSchema.safeParse({ harness: { id: "" } }).success).toBe(
      false,
    );
    expect(
      createSessionRequestedConfigSchema.safeParse({ harness: { id: "x".repeat(129) } }).success,
    ).toBe(false);
  });

  it("快照侧：带 harness 字段 parse 后保留；不带字段照常解析（旧快照兼容）", () => {
    const base = {
      provider: "harness",
      model: "harness",
      thought: "",
      followupMode: "queue",
    };
    const withHarness = sessionConfigStateSchema.parse({
      ...base,
      harness: { id: "echo", name: "Echo" },
    });
    expect(withHarness.harness).toEqual({ id: "echo", name: "Echo" });
    const withoutHarness = sessionConfigStateSchema.parse(base);
    expect(withoutHarness.harness).toBeUndefined();
  });

  it("快照侧：config.harness.commands 可解析；wire 校验链 parse 不剥离；替换/清除的 delta 合法", () => {
    const base = {
      provider: "harness",
      model: "harness",
      thought: "",
      followupMode: "queue",
    };
    // 带 commands 的快照 config 可解析（含 inputHint 可选项）。
    const withCommands = sessionConfigStateSchema.parse({
      ...base,
      harness: {
        id: "echo",
        name: "Echo",
        commands: [
          { name: "init", description: "初始化项目", inputHint: "<模板>" },
          { name: "review", description: "" },
        ],
      },
    });
    expect(withCommands.harness?.commands).toEqual([
      { name: "init", description: "初始化项目", inputHint: "<模板>" },
      { name: "review", description: "" },
    ]);
    // state.updated 的 config 键是键级整体替换：替换成另一组 commands / 不带 commands
    // 的 harness 键（清除）都必须过 delta schema（帧校验用同一 schema，不剥离 commands）。
    const replacedDelta = conversationDeltaSchema.safeParse({
      op: "state.updated",
      patch: {
        config: {
          ...withCommands,
          harness: { id: "echo", name: "Echo", commands: [{ name: "plan", description: "计划" }] },
        },
      },
    });
    expect(replacedDelta.success).toBe(true);
    expect(
      replacedDelta.success ? replacedDelta.data.patch.config?.harness?.commands : undefined,
    ).toEqual([{ name: "plan", description: "计划" }]);
    const clearedDelta = conversationDeltaSchema.safeParse({
      op: "state.updated",
      patch: { config: { ...withCommands, harness: { id: "echo", name: "Echo" } } },
    });
    expect(clearedDelta.success).toBe(true);
    expect(
      clearedDelta.success ? clearedDelta.data.patch.config?.harness?.commands : undefined,
    ).toBeUndefined();
    // 旧快照（无 commands 字段）照常解析。
    const legacy = sessionConfigStateSchema.parse(base);
    expect(legacy.harness).toBeUndefined();
  });
});

describe("config.harness.options/modes（additive）", () => {
  it("快照侧：options/modes 可解析且形状保留", () => {
    const parsed = sessionConfigStateSchema.parse({
      provider: "harness",
      model: "harness",
      thought: "",
      followupMode: "queue",
      harness: {
        id: "echo",
        name: "Echo",
        options: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "alt", name: "Alt" },
            ],
          },
          { id: "fast", name: "Fast", type: "boolean", currentValue: false },
          { id: "weird", name: "Weird", type: "select", currentValue: null, placeholder: null },
        ],
        modes: {
          currentModeId: "build",
          availableModes: [
            { id: "build", name: "Build", description: "默认" },
            { id: "plan", name: "Plan" },
          ],
        },
      },
    });
    expect(parsed.harness?.options?.length).toBe(3);
    expect(parsed.harness?.options?.[0]?.options?.[1]).toEqual({ value: "alt", name: "Alt" });
    expect(parsed.harness?.options?.[2]?.currentValue).toBeNull();
    expect(parsed.harness?.modes).toEqual({
      currentModeId: "build",
      availableModes: [
        { id: "build", name: "Build", description: "默认" },
        { id: "plan", name: "Plan" },
      ],
    });
  });

  it("命令面：setHarnessConfigOption 载荷解析与边界", () => {
    expect(
      commandPayloadSchemas.setHarnessConfigOption.parse({ configId: "model", value: "alt" }),
    ).toEqual({ configId: "model", value: "alt" });
    expect(
      commandPayloadSchemas.setHarnessConfigOption.parse({ configId: "fast", value: true }),
    ).toEqual({ configId: "fast", value: true });
    expect(
      commandPayloadSchemas.setHarnessConfigOption.safeParse({ configId: "level", value: 3 })
        .success,
    ).toBe(true);
    expect(
      commandPayloadSchemas.setHarnessConfigOption.safeParse({ configId: "", value: "x" }).success,
    ).toBe(false);
    expect(
      commandPayloadSchemas.setHarnessConfigOption.safeParse({
        configId: "x".repeat(129),
        value: "x",
      }).success,
    ).toBe(false);
    expect(
      commandPayloadSchemas.setHarnessConfigOption.safeParse({ configId: "model", value: null })
        .success,
    ).toBe(false);
  });
});
