// harness 命令目录的界面单测（slashCommandHelpers / slashApplyMentionPayload /
// 面板分组过滤）。覆盖：buildExternalSlashCommandSuggestions（不过滤 plan、去前导
// 斜杠、id 前缀、inputHint 的 label 用法）、isExternalSlashCommandSuggestion 前缀判定、
// panelSectionsForHarnessCommands（harness 模式只保留 commands 分组），以及选中后
// buildSlashApplyMentionPayload 的 payload 形状（与 CLI 命令同形：markdown `/${value}`，
// 发送时 getMarkdown() 原样成文本）。harness 命令来自快照 config.harness.commands。
import { describe, expect, it } from "vitest";
import type { HarnessCommand } from "@zcode/shared/zcode-protocol-v4";
import { buildSlashApplyMentionPayload } from "@/lib/slashApplyMentionPayload.js";
import type { MentionPanelSection } from "@/mentions/components/MentionPanel.js";
import { resolveSlashPanelSections } from "@/slashCommandPanelSections.js";
import {
  buildExternalSlashCommandSuggestions,
  buildSlashSuggestions,
  isAppSlashCommandSuggestion,
  isExternalSlashCommandSuggestion,
  type SlashCommandPluginProps,
} from "@/slashCommandHelpers.js";

const commands: HarnessCommand[] = [
  { name: "init", description: "初始化项目", inputHint: "<模板>" },
  { name: "plan", description: "计划模式" },
  { name: "/review", description: "" },
];

describe("buildExternalSlashCommandSuggestions", () => {
  it("plan 不过滤、去前导斜杠、id 用 harness-slash: 前缀", () => {
    const suggestions = buildExternalSlashCommandSuggestions(commands);
    expect(suggestions.map((item) => item.value)).toEqual(["init", "plan", "review"]);
    expect(suggestions.map((item) => item.id)).toEqual([
      "harness-slash:init",
      "harness-slash:plan",
      "harness-slash:review",
    ]);
    expect(suggestions.every((item) => item.trigger === "/")).toBe(true);
  });

  it("label 有 inputHint 时用 hint，否则用 /value；keywords 含 value/name/description", () => {
    const suggestions = buildExternalSlashCommandSuggestions(commands);
    expect(suggestions[0]).toMatchObject({ label: "<模板>", description: "初始化项目" });
    expect(suggestions[1]).toMatchObject({ label: "/plan", description: "计划模式" });
    const keywords = suggestions[2]!.keywords;
    expect(new Set(keywords)).toEqual(new Set(["review", "/review", ""]));
    // keywords 里有 name 原文（含斜杠），保证按原文搜索也能命中。
    expect(keywords).toContain("/review");
  });

  it("空 name（去斜杠后）的条目丢弃；空目录返回 []", () => {
    expect(buildExternalSlashCommandSuggestions([{ name: "  ", description: "" }])).toEqual([]);
    expect(buildExternalSlashCommandSuggestions([])).toEqual([]);
  });

  it("与 CLI 建议的关键差异：buildSlashSuggestions 过滤 plan，harness 不过滤", () => {
    const cli = buildSlashSuggestions(
      commands.map((command) => ({ name: command.name, description: command.description })),
    );
    expect(cli.map((item) => item.value)).toEqual(["init", "review"]);
    const external = buildExternalSlashCommandSuggestions(commands);
    expect(external.map((item) => item.value)).toContain("plan");
  });
});

describe("isExternalSlashCommandSuggestion", () => {
  it("harness-slash: 前缀为 true；CLI slash: 与 app-slash: 为 false", () => {
    const [external] = buildExternalSlashCommandSuggestions(commands);
    expect(isExternalSlashCommandSuggestion(external!)).toBe(true);
    expect(isAppSlashCommandSuggestion(external!)).toBe(false);
    expect(
      isExternalSlashCommandSuggestion({
        id: "slash:init",
        trigger: "/",
        value: "init",
        label: "/init",
        description: "",
        keywords: [],
      }),
    ).toBe(false);
    expect(
      isExternalSlashCommandSuggestion({
        id: "app-slash:side",
        trigger: "/",
        value: "side",
        label: "side",
        description: "",
        keywords: [],
      }),
    ).toBe(false);
  });

  it("SlashCommandPluginProps 承载 externalCommands（undefined = 非 harness 模式）", () => {
    const props: SlashCommandPluginProps = { workspacePath: "/tmp/ws" };
    expect(props.externalCommands).toBeUndefined();
    const harnessProps: SlashCommandPluginProps = {
      workspacePath: "/tmp/ws",
      externalCommands: commands,
    };
    expect(harnessProps.externalCommands?.length).toBe(3);
  });
});

describe("resolveSlashPanelSections（面板分组裁决的唯一入口）", () => {
  const sectionOf = (id: string): MentionPanelSection => ({
    id,
    title: id,
    options: [],
    loading: false,
    emptyText: `${id} empty`,
  });
  const allSections = [sectionOf("commands"), sectionOf("skills"), sectionOf("subagents")];

  it("externalMode=true：三个分组只剩 commands（空的技能/子智能体分组不渲染噪音行）", () => {
    const resolved = resolveSlashPanelSections(allSections, true);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.id).toBe("commands");
    // 分组对象引用原样保留（不做浅拷贝，交给 MentionPanel 的行为不变）。
    expect(resolved[0]).toBe(allSections[0]);
  });

  it("externalMode=false：三个分组原样返回、顺序与引用不变（ZCode 会话不丢分组）", () => {
    const resolved = resolveSlashPanelSections(allSections, false);
    expect(resolved).toBe(allSections); // 同一数组引用：顺序与内容都未被改动
    expect(resolved.map((section) => section.id)).toEqual(["commands", "skills", "subagents"]);
    expect(resolved[0]).toBe(allSections[0]);
    expect(resolved[1]).toBe(allSections[1]);
    expect(resolved[2]).toBe(allSections[2]);
  });
});

describe("buildSlashApplyMentionPayload（harness-slash: 分支）", () => {
  it("payload 与 CLI commands 分支同形：markdown /${value}，value 去斜杠", () => {
    const [suggestion] = buildExternalSlashCommandSuggestions([
      { name: "plan", description: "计划模式" },
    ]);
    const payload = buildSlashApplyMentionPayload(suggestion!);
    expect(payload).toEqual({
      id: "harness-slash:plan",
      category: "commands",
      label: "plan",
      value: "plan",
      markdown: "/plan",
      description: "计划模式",
    });
  });

  it("harness 目录里带斜杠的原文也不产生 //前缀（/review → /review 而非 //review）", () => {
    const [suggestion] = buildExternalSlashCommandSuggestions([
      { name: "/review", description: "" },
    ]);
    const payload = buildSlashApplyMentionPayload(suggestion!);
    expect(payload.value).toBe("review");
    expect(payload.markdown).toBe("/review");
  });
});
