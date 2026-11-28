/**
 * harness 投影用的纯函数映射（不依赖 child_process / SDK 连接层）。
 *
 * 从 acpConnection.ts 拆出的原因：sessionProjection 只需要权限选项与 elicitation
 * 的形状映射，不该为了两个纯函数拖进子进程模块。elicitation 的应答折回对齐
 * packages/ui/src/ElicitationDialog.tsx 的 buildElicitationResponseContent：
 * UI 实际提交 `content.answers[问题文本]`（逗号连接字符串）、`content.answer_<i>`
 * （多选 string[] / 单选 string）、单题 `content.answer`——不是 `content[属性名]`。
 */
import type { ElicitationContentValue, PermissionOption } from "@agentclientprotocol/sdk";

/** V4 userInput payload 的选项形状（snapshot.ts 的 userInputOptionPayloadSchema）。 */
export interface V4UserInputOption {
  value: string;
  label: string;
}

/** V4 userInput payload 的问题形状。 */
export interface V4UserInputQuestion {
  question: string;
  header: string;
  options: V4UserInputOption[];
  multiSelect?: boolean;
}

/** 「跳过」选项的固定 value：折回时按它省略该键（非必填题）。 */
export const ELICITATION_SKIP_VALUE = "__skip__";

/** 形如 `key=...` / `token: ...` / `Bearer ...` / `Set-Cookie: ...` 的片段替换为 `***`。 */
export function redactSecrets(text: string): string {
  return (
    text
      // Bearer 凭据（先替换，避免被下面的赋值规则把 "Bearer" 当值吃掉）。
      .replace(/\bbearer\s+[^\s"',;]+/gi, "bearer ***")
      // Set-Cookie 整行（header 值可能含多个敏感段，整行打码）。
      .replace(/\bset-cookie\s*:\s*[^\r\n]+/gi, "set-cookie: ***")
      // URL query 里的 key=/token=/sig=/signature=（& 前截断）。
      // 键值对赋值：键名与值两侧允许引号，覆盖 "api_key":"…"、API_KEY="…"、token: '…'。
      // 值在 & 处截断：URL query 的多个参数各自独立打码，不把后续参数吞进同一个值。
      .replace(
        /(["']?[\w.-]*(?:api[-_]?key|private[-_]?key|access[-_]?token|key|token|sig|signature|secret|password|passwd|pwd|passphrase|auth|authorization|cookie|session|sid|credential|credentials)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"',;&\r\n]+)/gi,
        "$1***",
      )
      // URL query 兜底：赋值规则漏掉的 ?key=/&token=/#sig= 形态（已打码的段不再命中）。
      .replace(/([?&#](?:key|token|sig|signature|access[-_]?token|api[-_]?key)=)[^&\s]+/gi, "$1***")
  );
}

/** stderr 尾部脱敏后的诊断摘要（只声明字节数与内容，不含 env）。 */
export function stderrTailSummary(raw: string, tailBytes: number): string {
  const tail = raw.length > tailBytes ? raw.slice(raw.length - tailBytes) : raw;
  return redactSecrets(tail);
}

/**
 * ACP 权限选项 → V4 permission payload options。
 * optionId 原样保留 ACP 值（回传 session/request_permission 时必须用它）；
 * label 取 ACP 的 name；未知 kind 兜底为 "custom"（ACP kind 是闭集，正常不会命中）。
 */
export function acpPermissionOptionsToV4(options: readonly PermissionOption[]): Array<{
  optionId: string;
  label: string;
  kind: "allowOnce" | "allowAlways" | "deny" | "custom";
}> {
  return options.map((option) => {
    let kind: "allowOnce" | "allowAlways" | "deny" | "custom";
    switch (option.kind) {
      case "allow_once":
        kind = "allowOnce";
        break;
      case "allow_always":
        kind = "allowAlways";
        break;
      case "reject_once":
      case "reject_always":
        kind = "deny";
        break;
      default:
        kind = "custom";
        break;
    }
    return { optionId: option.optionId, label: option.name, kind };
  });
}

interface RawElicitationProperty {
  type?: string;
  title?: string | null;
  description?: string | null;
  required?: boolean;
  enum?: Array<string> | null;
  oneOf?: Array<{ const?: string; title?: string }> | null;
  anyOf?: Array<{ const?: string; title?: string }> | null;
  items?: {
    type?: string;
    enum?: Array<string> | null;
    oneOf?: Array<{ const?: string; title?: string }> | null;
    anyOf?: Array<{ const?: string; title?: string }> | null;
  };
  default?: unknown;
}

interface EnumOptionRaw {
  const?: string;
  title?: string;
}

function enumOptionsFrom(list: Array<EnumOptionRaw> | null | undefined): V4UserInputOption[] {
  return (list ?? [])
    .filter((option) => typeof option.const === "string")
    .map((option) => ({
      value: option.const as string,
      label: option.title ?? (option.const as string),
    }));
}

/** 把 default 值提到选项首位（V4 问题 schema 无 default 字段，用选项承载默认建议）。 */
function withDefaultFirst(
  options: V4UserInputOption[],
  defaultValue: unknown,
): V4UserInputOption[] {
  if (defaultValue === undefined || defaultValue === null) return options;
  const value = String(defaultValue);
  const rest = options.filter((option) => option.value !== value);
  return [{ value, label: value }, ...rest];
}

/** 非必填题给「跳过」选项（多选不需要：不选任何即跳过）。 */
function withSkipOption(options: V4UserInputOption[], required: boolean): V4UserInputOption[] {
  if (required) return options;
  return [...options, { value: ELICITATION_SKIP_VALUE, label: "Skip" }];
}

/**
 * ACP elicitation form 的 requestedSchema → V4 问题列表 + 折回映射。
 * 按 SDK 属性联合逐成员映射（types.gen.d.ts 的 ElicitationPropertySchema）：
 * string(枚举)→选项；string(自由)→freeText 题；boolean→true/false 两选项；
 * number/integer→freeText 题（回传时转数字）；array→多选题（items 的 anyOf/enum）。
 */
export function mapElicitationForm(requestedSchema: unknown): {
  questions: V4UserInputQuestion[];
  mapping: Array<{
    key: string;
    question: string;
    kind: "enum" | "multi" | "boolean" | "number" | "integer" | "freeText";
  }>;
} {
  const schema = requestedSchema as
    | {
        properties?: Record<string, RawElicitationProperty>;
        required?: Array<string> | null;
      }
    | undefined;
  const requiredSet = new Set(schema?.required ?? []);
  const questions: V4UserInputQuestion[] = [];
  const mapping: Array<{
    key: string;
    question: string;
    kind: "enum" | "multi" | "boolean" | "number" | "integer" | "freeText";
  }> = [];
  for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
    const question = prop.description ?? prop.title ?? key;
    const header = prop.title ?? "Question";
    const required = requiredSet.has(key);
    if (prop.type === "boolean") {
      mapping.push({ key, question, kind: "boolean" });
      const options = withSkipOption(
        withDefaultFirst(
          [
            { value: "true", label: "True" },
            { value: "false", label: "False" },
          ],
          prop.default,
        ),
        required,
      );
      questions.push({ question, header, options });
      continue;
    }
    if (prop.type === "number" || prop.type === "integer") {
      mapping.push({ key, question, kind: prop.type });
      questions.push({
        question,
        header,
        options: withSkipOption([], required),
        // freeText 输入框接收数字文本；折回时 parseFloat 校验 NaN。
      });
      continue;
    }
    if (prop.type === "array") {
      // SDK titled 多选是 items.anyOf（TitledMultiSelectItems），untitled 是 items.enum。
      const items = prop.items ?? {};
      const options =
        enumOptionsFrom(items.anyOf).length > 0
          ? enumOptionsFrom(items.anyOf)
          : (items.enum ?? []).map((value) => ({ value, label: value }));
      mapping.push({ key, question, kind: "multi" });
      questions.push({ question, header, options, multiSelect: true });
      continue;
    }
    // string（含 SDK 联合的未知扩展类型按 string 处理）。
    const options =
      enumOptionsFrom(prop.oneOf).length > 0
        ? enumOptionsFrom(prop.oneOf)
        : enumOptionsFrom(prop.anyOf).length > 0
          ? enumOptionsFrom(prop.anyOf)
          : (prop.enum ?? []).map((value) => ({ value, label: value }));
    mapping.push({ key, question, kind: options.length > 0 ? "enum" : "freeText" });
    const finalOptions =
      options.length > 0
        ? withSkipOption(withDefaultFirst(options, prop.default), required)
        : withSkipOption(
            prop.default !== undefined && prop.default !== null
              ? [{ value: String(prop.default), label: String(prop.default) }]
              : [],
            required,
          );
    questions.push({ question, header, options: finalOptions });
  }
  return { questions, mapping };
}

/** 单题 content.answer 的兜底读取（UI 的单题兼容路径）。 */
function readAnswerRaw(
  content: Record<string, unknown>,
  entry: { question: string; key: string },
  index: number,
  onlyQuestion: boolean,
): unknown {
  const answers = content.answers;
  if (typeof answers === "object" && answers !== null) {
    const byQuestion = (answers as Record<string, unknown>)[entry.question];
    if (byQuestion !== undefined) return byQuestion;
  }
  const byIndex = content[`answer_${index}`];
  if (byIndex !== undefined) return byIndex;
  if (onlyQuestion && content.answer !== undefined) return content.answer;
  // 兼容直接按属性名/问题文本提交的形状（旧测试与部分 agent 直连场景）。
  const byKey = content[entry.question] ?? content[entry.key];
  if (byKey !== undefined) return byKey;
  return undefined;
}

/** 把 skip 选项过滤掉（省略该键）；多选的 "a, b" 连接串拆回数组。 */
function toMultiValue(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) return raw.map((item) => String(item));
  if (typeof raw === "string") {
    const parts = raw.split(/,\s*/).filter((part) => part !== "");
    return parts.length > 0 ? parts : undefined;
  }
  return undefined;
}

/**
 * V4 交互应答 → ACP elicitation 的 accept content。
 * action=decline/cancel 原样；accept 按映射把 UI 形状折回属性键。
 */
export function foldAnswersToAcpContent(
  mapping: Array<{
    key: string;
    question: string;
    kind: "enum" | "multi" | "boolean" | "number" | "integer" | "freeText";
  }>,
  content: Record<string, unknown> | undefined,
): Record<string, ElicitationContentValue> {
  const result: Record<string, ElicitationContentValue> = {};
  const onlyQuestion = mapping.length === 1;
  mapping.forEach((entry, index) => {
    const raw = readAnswerRaw(content ?? {}, entry, index, onlyQuestion);
    if (raw === undefined || raw === null) return;
    if (raw === ELICITATION_SKIP_VALUE) return;
    switch (entry.kind) {
      case "boolean": {
        if (raw === true || raw === "true") {
          result[entry.key] = true;
        } else if (raw === false || raw === "false") {
          result[entry.key] = false;
        }
        return;
      }
      case "number":
      case "integer": {
        const num = typeof raw === "number" ? raw : Number.parseFloat(String(raw));
        if (Number.isNaN(num)) return;
        if (entry.kind === "integer" && !Number.isInteger(num)) return;
        result[entry.key] = num;
        return;
      }
      case "multi": {
        const values = toMultiValue(raw);
        if (values !== undefined) result[entry.key] = values;
        return;
      }
      default: {
        result[entry.key] = String(raw);
        return;
      }
    }
  });
  return result;
}
