import type { PromptInputSuggestionItem } from "@/lib/promptInputTriggers.js";
import {
  buildSkillMentionMarkdown,
  buildSubagentMentionMarkdown,
} from "@/mentions/mentionMarkdown.js";
import { normalizeSlashCommandValue } from "@/slashCommandHelpers.js";
import type { PromptMentionPayload } from "@/mentions/nodes/PromptMentionNode.js";

/** 将 `/` 面板选中的建议转成 PromptMention 载荷；skill/subagent 仍复用既有 $skill 与 @agent markdown 语义。 */
export function buildSlashApplyMentionPayload(
  suggestion: PromptInputSuggestionItem,
): PromptMentionPayload {
  // harness 命令（harness-slash: 前缀）与 CLI 命令同形：category commands、markdown
  // `/${value}`，发送时原样成文本交给外部 agent 解释。显式分支守住这一契约——默认
  // commands 分支若引入 CLI 特有处理时，harness 命令不被误伤。
  if (suggestion.id.startsWith("harness-slash:")) {
    const commandValue = normalizeSlashCommandValue(suggestion.value);
    return {
      id: suggestion.id,
      category: "commands",
      label: commandValue,
      value: commandValue,
      markdown: `/${commandValue}`,
      description: suggestion.description,
    };
  }

  if (suggestion.id.startsWith("skill:")) {
    return {
      id: suggestion.id,
      category: "skills",
      label: suggestion.value,
      value: suggestion.value,
      markdown: buildSkillMentionMarkdown(suggestion.value, suggestion.data?.path),
      description: suggestion.description,
      data: suggestion.data,
    };
  }

  if (suggestion.id.startsWith("subagent:")) {
    return {
      id: suggestion.id,
      category: "subagents",
      label: suggestion.value,
      value: suggestion.value,
      markdown: buildSubagentMentionMarkdown(suggestion.value),
      description: suggestion.description,
      data: suggestion.data,
    };
  }

  const commandValue = normalizeSlashCommandValue(suggestion.value);
  return {
    id: suggestion.id,
    category: "commands",
    label: commandValue,
    value: commandValue,
    markdown: `/${commandValue}`,
    description: suggestion.description,
  };
}
