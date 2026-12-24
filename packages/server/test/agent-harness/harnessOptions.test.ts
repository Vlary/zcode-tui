// normalizeHarnessConfigOptions / isAllowedHarnessOptionValue / sameHarnessConfigOptions
// 纯函数边界测试（不可信 harness 选项目录的归一化契约）。
import { describe, expect, it } from "vitest";
import {
  isAllowedHarnessOptionValue,
  normalizeHarnessConfigOptions,
  sameHarnessConfigOptions,
} from "../../src/agent-harness/harnessOptions.js";

const modelOption = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "default",
  options: [
    { value: "default", name: "Default" },
    { value: "alt", name: "Alt" },
  ],
};

describe("normalizeHarnessConfigOptions", () => {
  it("异常形状返回 [] 且不抛错：非数组 / null / undefined", () => {
    expect(normalizeHarnessConfigOptions(undefined)).toEqual([]);
    expect(normalizeHarnessConfigOptions(null)).toEqual([]);
    expect(normalizeHarnessConfigOptions("model")).toEqual([]);
    expect(normalizeHarnessConfigOptions(42)).toEqual([]);
  });

  it("归一化：丢弃非对象/无 id/type 非法项；select 无值列表的项保留（UI 层过滤）", () => {
    expect(
      normalizeHarnessConfigOptions([
        null,
        42,
        { id: "", type: "select" },
        { id: "bad-type", type: "radio" },
        { id: "no-opts", name: "NoOpts", type: "select" },
        { id: "fast", name: "Fast", type: "boolean", currentValue: false },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default" },
            { value: "", name: "丢弃" },
            { value: "alt", name: "Alt" },
            { value: "alt", name: "重复" },
          ],
        },
      ]),
    ).toEqual([
      { id: "no-opts", name: "NoOpts", type: "select" },
      { id: "fast", name: "Fast", type: "boolean", currentValue: false },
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
    ]);
  });

  it("截断：id/name 128、description 512、值列表 value/name 128；封顶 64 个选项", () => {
    const [command] = normalizeHarnessConfigOptions([
      {
        id: `i${"i".repeat(300)}`,
        name: `n${"n".repeat(300)}`,
        description: "d".repeat(1000),
        type: "select",
        options: Array.from({ length: 300 }, (_, index) => ({
          value: `v${index}`,
          name: `n${index}`,
        })),
      },
    ]);
    expect(command?.id).toBe(`i${"i".repeat(127)}`);
    expect(command?.name).toBe(`n${"n".repeat(127)}`);
    expect(command?.description).toBe("d".repeat(512));
    expect(command?.options?.length).toBe(200);
    const many = normalizeHarnessConfigOptions(
      Array.from({ length: 70 }, (_, index) => ({ id: `opt_${index}`, name: "", type: "boolean" })),
    );
    expect(many.length).toBe(64);
  });

  it("currentValue 只保留 string|boolean|number|null；placeholder 只在 select 保留", () => {
    const options = normalizeHarnessConfigOptions([
      { id: "a", name: "", type: "boolean", currentValue: true },
      { id: "b", name: "", type: "boolean", currentValue: { nested: true } },
      { id: "c", name: "", type: "boolean", currentValue: 3 },
      { id: "d", name: "", type: "select", currentValue: null, placeholder: null },
      { id: "e", name: "", type: "boolean", placeholder: "should-drop" },
    ]);
    expect(options.find((option) => option.id === "a")?.currentValue).toBe(true);
    expect(options.find((option) => option.id === "b")?.currentValue).toBeUndefined();
    expect(options.find((option) => option.id === "c")?.currentValue).toBe(3);
    // placeholder 非字符串（含 null）丢弃（建议 C：截断 256、非字符串丢弃）。
    expect(options.find((option) => option.id === "d")?.placeholder).toBeUndefined();
    expect(options.find((option) => option.id === "e")?.placeholder).toBeUndefined();
  });
});

describe("isAllowedHarnessOptionValue", () => {
  const select = {
    id: "model",
    name: "Model",
    type: "select",
    options: [
      { value: "default", name: "Default" },
      { value: "alt", name: "Alt" },
    ],
  };
  const boolean = { id: "fast", name: "Fast", type: "boolean" };

  it("select：value 必须等于某个 options[].value；boolean：必须 boolean；未知 option false", () => {
    expect(isAllowedHarnessOptionValue(select, "alt")).toBe(true);
    expect(isAllowedHarnessOptionValue(select, "nope")).toBe(false);
    expect(isAllowedHarnessOptionValue(select, true)).toBe(false);
    expect(isAllowedHarnessOptionValue(boolean, true)).toBe(true);
    expect(isAllowedHarnessOptionValue(boolean, false)).toBe(true);
    expect(isAllowedHarnessOptionValue(boolean, "true")).toBe(false);
    expect(isAllowedHarnessOptionValue(undefined, "alt")).toBe(false);
  });
});

describe("sameHarnessConfigOptions", () => {
  it("逐项 JSON 相等为 true；长度/内容差异为 false", () => {
    const a = [modelOption];
    expect(sameHarnessConfigOptions(a, structuredClone(a))).toBe(true);
    expect(sameHarnessConfigOptions([], [])).toBe(true);
    expect(sameHarnessConfigOptions(a, [])).toBe(false);
    expect(sameHarnessConfigOptions(a, [{ ...modelOption, currentValue: "alt" }])).toBe(false);
  });
});

describe("normalizeOptionValues（分组形态拍平）", () => {
  it("跳过重复/空值继续收同组后面的值；跨组重复跳过；组前缀用组显示名", () => {
    const [option] = normalizeHarnessConfigOptions([
      {
        id: "model",
        name: "Model",
        type: "select",
        options: [
          {
            group: "g1",
            name: "Group 1",
            options: [
              { value: "a", name: "A" },
              { value: "", name: "空值跳过" },
              { value: "c", name: "C" },
            ],
          },
          {
            group: "g2",
            name: "Group 2",
            options: [
              { value: "a", name: "A 重复" },
              { value: "d", name: "D" },
            ],
          },
        ],
      },
    ]);
    expect(option?.options).toEqual([
      { value: "a", name: "Group 1 / A" },
      { value: "c", name: "Group 1 / C" },
      { value: "d", name: "Group 2 / D" },
    ]);
  });

  it("分组缺 name 时用 group id 作前缀；扁平与分组混排保序", () => {
    const [option] = normalizeHarnessConfigOptions([
      {
        id: "model",
        name: "Model",
        type: "select",
        options: [
          { value: "flat", name: "Flat" },
          { group: "vendor-id", options: [{ value: "x", name: "X" }] },
        ],
      },
    ]);
    expect(option?.options).toEqual([
      { value: "flat", name: "Flat" },
      { value: "x", name: "vendor-id / X" },
    ]);
  });
});

describe("字段上限（建议 D）", () => {
  it("category 64、currentValue 256、placeholder 256", () => {
    const [command] = normalizeHarnessConfigOptions([
      {
        id: "x",
        name: "",
        category: "c".repeat(300),
        type: "select",
        currentValue: "v".repeat(300),
        placeholder: "p".repeat(300),
        options: [{ value: "a", name: "A" }],
      },
    ]);
    expect(command?.category).toBe("c".repeat(64));
    expect(command?.currentValue).toBe("v".repeat(256));
    expect(command?.placeholder).toBe("p".repeat(256));
  });
});
