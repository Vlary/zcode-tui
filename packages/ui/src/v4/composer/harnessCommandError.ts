/**
 * harness 命令被拒的错误（界面侧）。
 *
 * 服务端拒绝 harness 会话的 createSession / sendText 时，ACK 的 `message` 是写给人看的说明
 * （如未登录时 harness 的原话「Authentication required」、连接失效时的「请新建任务」），
 * `reasonCode` 只是机器码。发送失败的横幅对这类错误直接显示原话，而不是通用的
 * 「发送失败，请稍后重试。」——其它路径的错误展示完全不变。
 */
const HARNESS_REJECTED_ERROR_NAME = "HarnessCommandRejected";

export function harnessRejectedError(message: string): Error {
  return Object.assign(new Error(message), { name: HARNESS_REJECTED_ERROR_NAME });
}

export function isHarnessRejectedError(error: unknown): boolean {
  return error instanceof Error && error.name === HARNESS_REJECTED_ERROR_NAME;
}

/** 发送失败横幅对 harness 被拒错误使用的错误码（横幅对没有专门文案的错误码显示 message）。 */
export const HARNESS_COMMAND_REJECTED_CODE = "HARNESS_COMMAND_REJECTED";

/**
 * 该错误码是否来自 harness 会话的回合失败（runPromptTurn 的收尾）：fault.harness. 前缀
 * 系，或 commandHandler 对 harnessSessionGone 系分类出的两个 command 码（恢复失败 /
 * 初始化中断）。横幅据此把这些错误显示成「<agent>：<原话>」。
 */
export function isHarnessTurnFailureCode(code: string): boolean {
  return (
    code.startsWith("fault.harness.") ||
    code === "fault.command.sessionRestoreFailed" ||
    code === "fault.command.harnessSessionGone"
  );
}

/** 一条登录方式的展示形状（管理接口 authMethods 的归一化结果；不可信输入）。 */
export interface HarnessAuthMethodHint {
  name: string;
  description?: string;
}

/**
 * 管理接口 authMethods（unknown JSON）→ 展示形状：name 非字符串的条目丢弃，
 * description 非字符串省略；其余原样（服务端已做净化与截断）。非数组返回 []。
 */
export function authMethodHintsOf(raw: unknown): HarnessAuthMethodHint[] {
  if (!Array.isArray(raw)) return [];
  const methods: HarnessAuthMethodHint[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name === "") continue;
    const method: HarnessAuthMethodHint = { name: record.name };
    if (typeof record.description === "string" && record.description !== "") {
      method.description = record.description;
    }
    methods.push(method);
  }
  return methods;
}

/**
 * harness 失败横幅下方追加的登录指引行（无指引返回 null）。
 *
 * 只在「登录相关」的失败上显示，判定只看结构化的 `code`（**不看 Error 实例与
 * name**——横幅里的错误是 ZCodeUiError 对象字面量，草稿首发被拒时
 * `harnessRejectedError` 的原始 Error 已在 setSendSubmissionError 处被转换，形如
 * `{ code: HARNESS_COMMAND_REJECTED_CODE, message: "<agent>：<原话>" }`）：
 * - `HARNESS_COMMAND_REJECTED_CODE`：草稿首发被拒（createSession 被 harness 拒绝，
 *   未登录是典型原因）；
 * - `fault.harness.promptFailed`：会话态 prompt 被 harness 以原话拒绝（未登录的
 *   Claude Code 适配器是这个形态；`toComposerUiError` 原样透传投影 lastError 的 code）。
 * 其余 harness 失败（会话无法恢复 / harness 退出 / 初始化中断）与登录无关，不加指引
 * ——「请新建任务」「请重试」之下出现登录提示会误导。不对 harness 原话做字符串匹配。
 * authMethods 非空时逐条给「登录方式」行（formatLoginMethod 由调用方按 locale 拼），
 * 末行固定追加通用短提示；authMethods 为空（握手里没有 authMethods 的 harness）时
 * 只给通用短提示。
 */
export function harnessAuthHintLines(args: {
  failure: { code?: string } | null;
  authMethods: readonly HarnessAuthMethodHint[] | undefined;
  formatLoginMethod: (method: HarnessAuthMethodHint) => string;
  genericShortHint: string;
}): string[] | null {
  const failure = args.failure;
  const isLoginRelatedFailure =
    failure !== null &&
    (failure.code === HARNESS_COMMAND_REJECTED_CODE ||
      failure.code === "fault.harness.promptFailed");
  if (!isLoginRelatedFailure) return null;
  const lines = (args.authMethods ?? []).map((method) => args.formatLoginMethod(method));
  lines.push(args.genericShortHint);
  return lines;
}
