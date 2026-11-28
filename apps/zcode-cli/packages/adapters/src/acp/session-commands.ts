// ============================================================
// A：create/resume 快照的 slashCommands → ACP available_commands_update（纯函数）
// ============================================================
// zcode-protocol 没有斜杠命令目录的变更事件：目录只在 session/create 与
// session/resume 响应快照里出现（zcodeSessionStateSnapshotSchema.slashCommands 可选键，
// 条目形状 zcodeSlashCommandSchema：{ name, description, inputHint?, source? }）。桥在
// 会话激活后置（session-lifecycle.ts activateSessionFromSnapshot）读快照发一次
// available_commands_update；此后不做增量推送——运行期新增/删除自定义命令不会同步给
// ACP 客户端，重新 load 会话后刷新（已知限制，协议侧无事件可用）。
//
// 目录内容与 ZCode 自己的 `/` 面板一致（bootstrap slash-commands.ts
// listProtocolSlashCommands 同时供给 App 面板）：不做业务过滤（`/plan` 这类客户端
// 本地命令本就不在快照里，保留名仅防自定义命令接管），只做与消费端
// packages/server agent-harness/harnessCommands.ts 同口径的净化，上限也一致。
//
// 本文件刻意不 import 任何兄弟模块（asRecord 本地持有）：session-events →
// session-signals → 本文件的引用链不能经 session-config（其 import session-events
// 的类型）回头成环——architecture check 的 cycle 门禁。

/** 目录条数上限（与 harnessCommands.ts MAX_COMMANDS 一致，超出的丢弃）。 */
export const ACP_AVAILABLE_COMMANDS_MAX = 200;

const NAME_MAX_CHARS = 128;
const DESCRIPTION_MAX_CHARS = 512;
const HINT_MAX_CHARS = 256;

/**
 * name 检测（消费端同口径）：命中控制字符（\p{Cc}）、格式字符（\p{Cf}：零宽空格/
 * 软连字符等不可见字符）、双向控制（\p{Bidi_Control}）或任何空白 → 整条丢弃。不做
 * 「剥离后保留」——剥离会造出上游不存在的名字（如 "tab\tname" → tabname），面板
 * 显示与实际发送文本必须逐字符一致。
 */
const FORBIDDEN_IN_NAME = /[\p{Cc}\p{Cf}\p{Bidi_Control}\s]/u;

/**
 * 文本净化（消费端同口径）：除 \n、\t 外的控制字符与双向控制替换为空格（换行/
 * 制表有展示语义）。零宽等格式字符消费端在文本里也保留，这里同样不处理。
 */
const REPLACE_IN_TEXT = /[^\P{Cc}\t\n]|\p{Bidi_Control}/gu;

/** 截断到 max 字符；非字符串返回 ""（消费端 boundedText 同形）。 */
export function boundedText(value: unknown, maxChars: number): string {
  return typeof value === "string" ? value.slice(0, maxChars) : "";
}

/** 文本净化：先按上限截断，再把不可见控制/双向控制字符替换为空格。 */
export function sanitizeWireText(value: unknown, maxChars: number): string {
  return boundedText(value, maxChars).replace(REPLACE_IN_TEXT, " ");
}

/**
 * plan content 净化（消费端 harnessPlan.ts 同口径，比上面的 REPLACE_IN_TEXT 多剥
 * \p{Cf} 格式字符）：除 \n、\t 外的控制字符（\p{Cc}）、格式字符（\p{Cf}：零宽空格/
 * 软连字符等）与双向控制替换为空格。负向前瞻排除保留的 \t\n——负类里并排多个 \P
 * 项是交集语义，不能写 [^\P{Cc}\t\n\p{Cf}] 这种形式。
 */
const REPLACE_IN_PLAN_TEXT = /(?![\t\n])[\p{Cc}\p{Cf}\p{Bidi_Control}]/gu;

/** plan 条目 content 净化：先按上限截断，再替换不可见控制/格式/双向控制字符。 */
export function sanitizePlanText(value: unknown, maxChars: number): string {
  return boundedText(value, maxChars).replace(REPLACE_IN_PLAN_TEXT, " ");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * 快照 → available_commands_update 的 update 体（不含外层 sessionId）。name trim 后
 * 为空或命中禁用字符即整条丢弃；description 是 ACP 必填字段，净化后为空也保留 ""；
 * inputHint 净化 trim 后非空才带 `input: { hint }`。快照缺 slashCommands 键（旧
 * server）返回 undefined（不发）；键存在但为空数组发空目录——「没有命令」是有意义的
 * 状态。
 */
export function buildAvailableCommandsUpdate(
  snapshot: unknown,
): Record<string, unknown> | undefined {
  const entries = asRecord(snapshot)?.slashCommands;
  if (!Array.isArray(entries)) return undefined;
  const availableCommands: Array<Record<string, unknown>> = [];
  for (const entry of entries) {
    if (availableCommands.length >= ACP_AVAILABLE_COMMANDS_MAX) break;
    const item = asRecord(entry);
    if (!item) continue;
    const name = boundedText(item.name, NAME_MAX_CHARS).trim();
    if (name === "" || FORBIDDEN_IN_NAME.test(name)) continue;
    const hint = sanitizeWireText(item.inputHint, HINT_MAX_CHARS).trim();
    availableCommands.push({
      name,
      description: sanitizeWireText(item.description, DESCRIPTION_MAX_CHARS),
      ...(hint ? { input: { hint } } : {}),
    });
  }
  return { sessionUpdate: "available_commands_update", availableCommands };
}
