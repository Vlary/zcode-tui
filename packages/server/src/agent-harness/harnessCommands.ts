/**
 * ACP `available_commands_update` → 快照 `config.harness.commands` 的归一化（纯函数）。
 *
 * 命令目录来自外部 harness（不可信输入）：name 剥控制字符/双向控制并去前导 `/`，
 * 含空白的命令丢弃；description/inputHint 净化控制字符；字段截断、同名去重、条数封顶；
 * 任何异常形状返回 []，绝不抛错（投影路径不能被 harness 的坏数据打断）。
 * `sameHarnessCommands` 做浅比较去重：Claude Code 在每条消息开始时重发同一目录
 * （OpenCode 只在建会话后推一次），不去重会话文件会被无谓膨胀。
 */
import type { HarnessCommand } from "@zcode/shared/zcode-protocol-v4";

const MAX_COMMANDS = 200;
const MAX_NAME_CHARS = 128;
const MAX_DESCRIPTION_CHARS = 512;
const MAX_INPUT_HINT_CHARS = 256;

/** 截断到 max 字符；非字符串返回 ""。 */
function boundedText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

/**
 * name 检测：命中控制字符（\p{Cc}）、格式字符（\p{Cf}：软连字符/零宽空格/词连接符/
 * 变体选择符等不可见字符）、双向控制（U+202E）或任何空白 → 整条丢弃。不做「剥离后
 * 保留」——剥离会造出上游不存在的名字（如 "foo\nbar" → foobar），与含空格即丢弃的
 * 口径不一致；面板显示与实际发送文本必须逐字符一致。
 */
const FORBIDDEN_IN_NAME = /[\p{Cc}\p{Cf}\p{Bidi_Control}\s]/u;
/** 文本净化：除 \n、\t 外的控制字符与双向控制替换为空格（换行/制表有展示语义）。 */
const REPLACE_IN_TEXT = /[^\P{Cc}\t\n]|\p{Bidi_Control}/gu;

/**
 * 归一化命令目录：name trim/去前导 `/` 后含控制、格式、双向控制字符或任何空白即整条
 * 丢弃；同名重复丢弃（保留首个）；description 缺省 ""，input.hint 净化 trim 后非空才
 * 带 inputHint（两字段的净化是替换为空格，不做剥离保留）；字段按上限截断，最多
 * MAX_COMMANDS 条（超出的丢弃，由调用方打 debug 日志）。
 */
export function normalizeHarnessCommands(input: unknown): HarnessCommand[] {
  if (!Array.isArray(input)) return [];
  const commands: HarnessCommand[] = [];
  const seenNames = new Set<string>();
  for (const item of input) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const name = boundedText(record.name, MAX_NAME_CHARS).trim().replace(/^\/+/u, "").trim();
    if (name === "" || FORBIDDEN_IN_NAME.test(name) || seenNames.has(name)) continue;
    seenNames.add(name);
    const command: HarnessCommand = {
      name,
      description: boundedText(record.description, MAX_DESCRIPTION_CHARS).replace(
        REPLACE_IN_TEXT,
        " ",
      ),
    };
    const inputHint = boundedText(
      typeof record.input === "object" && record.input !== null
        ? (record.input as Record<string, unknown>).hint
        : undefined,
      MAX_INPUT_HINT_CHARS,
    )
      .replace(REPLACE_IN_TEXT, " ")
      .trim();
    if (inputHint !== "") command.inputHint = inputHint;
    commands.push(command);
    if (commands.length >= MAX_COMMANDS) break;
  }
  return commands;
}

/** 原始目录超出封顶条数（调用方据此打 debug 日志）；非数组输入恒为 false。 */
export function hasExcessHarnessCommands(input: unknown): boolean {
  return Array.isArray(input) && input.length > MAX_COMMANDS;
}

/** 浅比较：长度相同且逐项 name/description/inputHint 三字段相等。 */
export function sameHarnessCommands(
  a: readonly HarnessCommand[],
  b: readonly HarnessCommand[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((command, index) => {
    const other = b[index]!;
    return (
      command.name === other.name &&
      command.description === other.description &&
      command.inputHint === other.inputHint
    );
  });
}
