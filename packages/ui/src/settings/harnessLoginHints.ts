/**
 * 预设 harness 的登录提示（纯函数 + 数据，无 React / i18n 依赖）。
 *
 * 「界面一键登录」做不成（实测，2026-11-29）：ACP 的 authenticate 响应是空对象，
 * Codex 适配器选 API Key 报「CODEX_API_KEY or OPENAI_API_KEY is not set」、选 ChatGPT
 * 在无头环境直接内部错误，OpenCode 的唯一登录方式调用后什么都不做。登录只能在
 * **运行 ZCode 服务端的机器上**完成——界面能做的是把登录方式与命令提示摆到用户
 * 看得到的地方（编辑对话框应用预设后 / 测试连接结果区 / 会话失败横幅）。
 *
 * 命令是通用做法、未逐一实测，i18n 文案里保留「通常」的余地。
 */

export type HarnessPresetId = "claude-code" | "gemini-cli" | "codex" | "opencode";

/**
 * 四个预设的单一数据源（启动命令已逐一核对握手通过，2026-11-29；见 spec §7）：编辑
 * 对话框的预设按钮与 matchHarnessPreset 都从这里取，保证「应用预设」与「命令行匹配」
 * 永远一致。统一用 npx 形式开箱即用；首次启动要联网下载，也可全局安装后改填命令名。
 */
export const HARNESS_PRESETS: ReadonlyArray<{
  id: HarnessPresetId;
  name: string;
  command: string;
  args: readonly string[];
}> = [
  {
    id: "claude-code",
    name: "Claude Code",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    command: "npx",
    args: ["-y", "@google/gemini-cli", "--experimental-acp"],
  },
  { id: "codex", name: "Codex", command: "npx", args: ["-y", "@agentclientprotocol/codex-acp"] },
  { id: "opencode", name: "OpenCode", command: "npx", args: ["-y", "opencode-ai", "acp"] },
];

/**
 * 命令行 → 预设 id：命令与参数**逐项相等**（忽略参数首尾空白），否则 null。
 * 非 harness 预设的命令行（自定义命令、只改了包名的近似形式）一律 null。
 */
export function matchHarnessPreset(
  command: unknown,
  args: readonly unknown[],
): HarnessPresetId | null {
  if (typeof command !== "string") return null;
  const trimmedCommand = command.trim();
  const trimmedArgs = args.map((arg) => (typeof arg === "string" ? arg.trim() : ""));
  for (const preset of HARNESS_PRESETS) {
    if (preset.command !== trimmedCommand) continue;
    if (preset.args.length !== trimmedArgs.length) continue;
    if (preset.args.every((arg, index) => arg === trimmedArgs[index])) return preset.id;
  }
  return null;
}

/** 预设 id → i18n 键的最后一段（camelCase 段，与 locale 键名逐字一致）。 */
const HINT_KEY_SEGMENTS: Record<HarnessPresetId, string> = {
  "claude-code": "claudeCode",
  "gemini-cli": "geminiCli",
  codex: "codex",
  opencode: "opencode",
};

/** 预设 id → 完整 i18n 键（`settings.agentHarness.loginHint.<claudeCode|geminiCli|…>`）。 */
export function harnessPresetHintKey(id: HarnessPresetId): string {
  return `settings.agentHarness.loginHint.${HINT_KEY_SEGMENTS[id]}`;
}
