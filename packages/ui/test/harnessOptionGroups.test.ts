// harnessOptionGroups 纯函数单测：分组固定顺序、未知 category 兜底、可渲染过滤
// （select 无 options 丢弃、boolean 保留）。目录来自快照 config.harness.options。
import { describe, expect, it } from "vitest";
import type { HarnessConfigOption } from "@zcode/shared/zcode-protocol-v4";
import {
  groupHarnessOptions,
  renderableHarnessOptions,
  shouldRenderHarnessOptions,
} from "@/v4/composer/harnessOptionGroups.js";

const option = (overrides: Partial<HarnessConfigOption> & { id: string }): HarnessConfigOption => ({
  name: overrides.id,
  type: "select",
  ...overrides,
});

describe("renderableHarnessOptions", () => {
  it("select 无 options 的项丢弃；boolean 保留；select 有值列表保留", () => {
    const options = [
      option({ id: "model", type: "select", options: [{ value: "a", name: "A" }] }),
      option({ id: "broken", type: "select" }), // 目录不完整：无可切换值
      option({ id: "fast", type: "boolean" }),
    ];
    expect(renderableHarnessOptions(options).map((entry) => entry.id)).toEqual(["model", "fast"]);
    expect(renderableHarnessOptions([])).toEqual([]);
  });
});

describe("shouldRenderHarnessOptions", () => {
  it("空目录 / 只有 select 无值列表 → false；有 boolean 或有值列表的 select → true", () => {
    expect(shouldRenderHarnessOptions([])).toBe(false);
    expect(shouldRenderHarnessOptions([{ id: "broken", name: "B", type: "select" }])).toBe(false);
    expect(shouldRenderHarnessOptions([{ id: "fast", name: "Fast", type: "boolean" }])).toBe(true);
    expect(
      shouldRenderHarnessOptions([
        { id: "model", name: "Model", type: "select", options: [{ value: "a", name: "A" }] },
      ]),
    ).toBe(true);
  });
});

describe("groupHarnessOptions", () => {
  it("已知 category 按固定顺序（model/thought_level/speed/model_config/mode）", () => {
    const options = [
      option({ id: "mode", category: "mode", options: [{ value: "build", name: "Build" }] }),
      option({ id: "model", category: "model", options: [{ value: "a", name: "A" }] }),
      option({
        id: "effort",
        category: "thought_level",
        options: [{ value: "high", name: "High" }],
      }),
      option({ id: "fast", category: "speed", type: "boolean" }),
      option({ id: "ultra", category: "model_config", options: [{ value: "on", name: "On" }] }),
    ];
    const groups = groupHarnessOptions(options);
    expect(groups.map((group) => group.category)).toEqual([
      "model",
      "thought_level",
      "speed",
      "model_config",
      "mode",
    ]);
    expect(groups[0]?.labelKey).toBe("chat.harness.options.group.model");
    expect(groups[4]?.labelKey).toBe("chat.harness.options.group.mode");
  });

  it("未知 category 用 other 的 labelKey 并按出现顺序排在最后，category 原文保留", () => {
    const options = [
      option({ id: "voice", category: "voice", options: [{ value: "on", name: "On" }] }),
      option({ id: "model", category: "model", options: [{ value: "a", name: "A" }] }),
      option({ id: "lang", category: "language", options: [{ value: "zh", name: "ZH" }] }),
    ];
    const groups = groupHarnessOptions(options);
    expect(groups.map((group) => group.category)).toEqual(["model", "voice", "language"]);
    expect(groups[1]?.labelKey).toBe("chat.harness.options.group.other");
    expect(groups[2]?.labelKey).toBe("chat.harness.options.group.other");
  });

  it("category 缺省按 unknown 处理；空目录返回 []", () => {
    expect(groupHarnessOptions([{ id: "mystery", name: "M", type: "boolean" }])).toEqual([
      {
        category: "",
        labelKey: "chat.harness.options.group.other",
        options: [{ id: "mystery", name: "M", type: "boolean" }],
      },
    ]);
    expect(groupHarnessOptions([])).toEqual([]);
    // groupHarnessOptions 不过滤不可渲染项（那是 renderableHarnessOptions 的职责，
    // 菜单先过滤再分组）：select 无 options 的项照常进它自己的 category 分组。
    const only = groupHarnessOptions([option({ id: "model", category: "model", type: "select" })]);
    expect(only.map((group) => group.category)).toEqual(["model"]);
  });
});
