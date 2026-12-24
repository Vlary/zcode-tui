import type { ToolCallContent, ToolCallLocation, ToolKind } from "@agentclientprotocol/sdk";
import { isAbsolute, normalize, resolve } from "node:path";

// ============================================================
// tool_call 信息补全：name / locations / diff 的纯函数
// ============================================================
// ACP 客户端要靠 ToolCall 的 name（程序名）、locations（跟随定位）与 content 里的
// diff 才能显示「改了哪个文件、改了什么」；zcode 的 wire 只带 toolName + 工具输入
// （`tool.updated` 的 payload.kind 是生命周期而不是工具类别），result/error 事件
// 甚至不带 toolName。本文件集中三件事，实时转发（session-events.ts）、权限请求
// （server-requests.ts）与历史回放（session-replay.ts）共用同一套纯函数：
// - acpToolKind：工具名 → ACP ToolKind 闭集投影；
// - inferToolLocations：从工具输入推出绝对路径列表（file_path / path / 补丁）；
// - buildToolDiffContent：Edit / Write / ApplyPatch 的 diff 内容（含补丁解析与
//   单条文本的 64KiB 截断）。
// 三个函数对 wire 的宽松输入都必须安全：字段都是 optional、形状可能漂移，任何
// 异常输入只降级为「不产出」，绝不抛错——转发路径不能因为一次脏输入丢事件。

/** 单条 diff 的 oldText / newText 各自允许的最大字节数（UTF-8）。 */
export const ACP_DIFF_TEXT_MAX_BYTES = 64 * 1024;

/** diff 构造选项：路径解析基准与截断上限。 */
export interface ToolDiffLimits {
  /**
   * 会话 cwd：工具输入里的相对路径按它解析为绝对路径（ACP 的 Diff.path /
   * ToolCallLocation.path 都要求绝对路径）。缺省时相对路径无法表达，宁可不发。
   */
  cwd?: string;
  /** 单条文本上限（UTF-8 字节），缺省 ACP_DIFF_TEXT_MAX_BYTES。 */
  maxBytes?: number;
}

/**
 * 补丁里一个文件段的宽松解析结果（只保留 diff 展示需要的字段）。形状对齐 core 的
 * ParsedPatch（tool/patch-parser.ts）：Add 段在 core 侧是拼好的文本（空段 = "\n"），
 * Update 段是 hunk 的**行数组**（空数组表示没有行，与「一个空行」不同）——桥保留
 * 同样的区分，diff 文本只在构造 diff 条目时才拼接。
 */
export type ParsedApplyPatchFile =
  | {
      kind: "add";
      /** 补丁里的文件路径。 */
      path: string;
      /** 文件内容：`${contents.join("\n")}\n`（空 Add 段 = "\n"，与 core 逐字一致）。 */
      newText: string;
    }
  | {
      kind: "delete";
      /** 补丁里的文件路径。 */
      path: string;
      /** Delete 段没有正文：恒为空串。 */
      oldText: string;
      /** Delete 段没有正文：恒为空串。 */
      newText: string;
    }
  | {
      kind: "update";
      /** 补丁里的文件路径（Move 时是 `*** Update File` 的原路径）。 */
      path: string;
      /** `*** Move to:` 的目标路径（原样，未解析为绝对路径）。 */
      moveTo?: string;
      /** 所有 hunk 的上下文行 + `-` 行（空数组 = 没有行）。 */
      oldLines: string[];
      /** 所有 hunk 的上下文行 + `+` 行（空数组 = 没有行）。 */
      newLines: string[];
    };

/** ApplyPatch 补丁的格式标记（与 core 的 patch-parser.ts 一致）。 */
const PATCH_BEGIN = "*** Begin Patch";
const PATCH_END = "*** End Patch";
const PATCH_ADD = "*** Add File:";
const PATCH_DELETE = "*** Delete File:";
const PATCH_UPDATE = "*** Update File:";
const PATCH_MOVE = "*** Move to:";
const PATCH_EOF = "*** End of File";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 工具名比较用小写（wire 上工具名大小写不稳定：Bash/bash、TodoWrite/todo_write）。 */
function normalizedToolName(toolName: unknown): string {
  return typeof toolName === "string" ? toolName.toLowerCase() : "";
}

/**
 * zcode 工具名到 ACP ToolKind 闭集的投影。未知工具落 `other`：ACP 的 ToolKind
 * 是闭集，塞一个客户端不认识的值会破坏图标与展示；`think` 只给已知的编排类工具。
 */
export function acpToolKind(toolName: string | undefined): ToolKind {
  const lower = normalizedToolName(toolName);
  if (lower === "bash" || lower === "shell") return "execute";
  if (lower === "read") return "read";
  if (lower === "edit" || lower === "write" || lower === "applypatch") return "edit";
  if (lower === "grep" || lower === "search" || lower === "glob") return "search";
  if (lower === "webfetch" || lower === "websearch" || lower === "fetch") return "fetch";
  if (
    lower === "todowrite" ||
    lower === "todo_write" ||
    lower === "todoread" ||
    lower === "task" ||
    lower === "agent"
  ) {
    return "think";
  }
  return "other";
}

/**
 * 工具输入里的路径 → 绝对路径。空串/非字符串/无法解析（相对路径且没有可用
 * cwd）一律返回 undefined：ACP 的 path 要求绝对路径，发相对路径会让客户端的
 * 「跟随定位」落到错误位置。
 *
 * `~` **刻意不展开**：core 的 resolveWorkspacePath（tool/path-policy.ts:32-34）
 * 只做 `isAbsolute ? normalize : resolve(workingDirectory, path)`，各文件工具
 * handler 也不预展开——`~/x` 实际读写的是 `<cwd>/~/x`。桥报的路径必须与实际
 * 操作的文件一致，否则客户端的跟随定位会指向一个从未被改动的路径。
 */
function absolutePath(value: unknown, cwd: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (isAbsolute(trimmed)) return normalize(trimmed);
  const base = typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
  if (!base) return undefined;
  // cwd 本身也可能是相对路径（客户端透传），resolve 以进程 cwd 收口。
  return normalize(resolve(base, trimmed));
}

/** 追加一条 location，按 path+line 去重（补丁里同一文件出现多次）。 */
function pushLocation(target: ToolCallLocation[], path: string | undefined, line?: number): void {
  if (!path) return;
  const exists = target.some(
    (entry) => entry.path === path && (entry.line ?? null) === (line ?? null),
  );
  if (exists) return;
  target.push(line === undefined ? { path } : { path, line });
}

/** Read 的 offset：只有 ≥1 的整数才是有效起始行号（wire 上是 optional number）。 */
function readStartLine(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/**
 * 解析失败时的路径抢救：只按段头行扫 `*** Add/Delete File: <path>` 与
 * `*** Update File: <path>` + 紧随其后的 `*** Move to: <path>`，不校验 hunk 正文。
 * 段头里的路径本身是合法的（解析器失败点在 hunk），能拿到就已足够支撑跟随定位。
 */
function salvagePatchPaths(text: unknown): Array<{ path: string; moveTo?: string }> {
  if (typeof text !== "string" || text.length === 0) return [];
  const lines = stripHeredoc(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const salvaged: Array<{ path: string; moveTo?: string }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const prefix = [PATCH_ADD, PATCH_DELETE, PATCH_UPDATE].find((candidate) =>
      line.startsWith(candidate),
    );
    if (!prefix) continue;
    const path = line.slice(prefix.length).trim();
    if (path.length === 0) continue;
    const next = (lines[index + 1] ?? "").trim();
    const moveTo = next.startsWith(PATCH_MOVE) ? next.slice(PATCH_MOVE.length).trim() : "";
    salvaged.push(moveTo.length > 0 ? { path, moveTo } : { path });
  }
  return salvaged;
}

/**
 * 工具输入 → 受影响文件位置（绝对路径）。映射规则：
 * - Read / Edit / Write：`file_path`；Read 另带 `line = offset`（≥1 整数才带）；
 * - Glob / Grep：`path`（目录或文件；没有就不产出）；
 * - ApplyPatch：解析补丁，每段文件一条，`Move to` 的目标也算一条；
 * - 其余工具（Bash/WebFetch/TodoWrite/Agent…）不涉及已知文件路径，返回空数组。
 */
export function inferToolLocations(
  toolName: string | undefined,
  input: unknown,
  cwd?: string,
): ToolCallLocation[] {
  const name = normalizedToolName(toolName);
  const record = asRecord(input);
  if (!record) return [];
  const locations: ToolCallLocation[] = [];
  if (name === "read") {
    pushLocation(locations, absolutePath(record.file_path, cwd), readStartLine(record.offset));
    return locations;
  }
  if (name === "edit" || name === "write") {
    pushLocation(locations, absolutePath(record.file_path, cwd));
    return locations;
  }
  if (name === "glob" || name === "grep") {
    pushLocation(locations, absolutePath(record.path, cwd));
    return locations;
  }
  if (name === "applypatch") {
    const files = parseApplyPatch(record.patch_text);
    if (!files) {
      // 解析失败（畸形 hunk / 缺标记）：diff 不产出，但路径仍可从段头尽量捞出——
      // 客户端的跟随定位只需要路径，不该因为补丁格式错就整条丢失。
      for (const salvaged of salvagePatchPaths(record.patch_text)) {
        pushLocation(locations, absolutePath(salvaged.path, cwd));
        if (salvaged.moveTo) pushLocation(locations, absolutePath(salvaged.moveTo, cwd));
      }
      return locations;
    }
    for (const file of files) {
      pushLocation(locations, absolutePath(file.path, cwd));
      if (file.kind === "update" && file.moveTo) {
        pushLocation(locations, absolutePath(file.moveTo, cwd));
      }
    }
    return locations;
  }
  return [];
}

/** UTF-8 字节截断：按码点切，绝不切出半个字符；未超限原样返回。 */
function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  let used = 0;
  let output = "";
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > maxBytes) break;
    output += char;
    used += size;
  }
  return { text: output, truncated: true };
}

/** 单条 diff 的公共收尾：按上限截断 oldText / newText，超限加 _meta 标记。 */
function buildDiffEntry(options: {
  path: string;
  oldText?: string;
  newText: string;
  maxBytes: number;
  moveTo?: string;
  replaceAll?: boolean;
  patchKind?: "add" | "update" | "delete";
}): ToolCallContent {
  // 截断标记在两条文本都过一遍之后才能确定（每次只超一条也要标）。
  let truncated = false;
  const truncatedText = (value: string): string => {
    const result = truncateUtf8(value, options.maxBytes);
    if (result.truncated) truncated = true;
    return result.text;
  };
  const newText = truncatedText(options.newText);
  const oldText = options.oldText === undefined ? undefined : truncatedText(options.oldText);
  const zcode: Record<string, unknown> = {};
  if (truncated) zcode.truncated = true;
  if (options.moveTo) zcode.moveTo = options.moveTo;
  if (options.replaceAll) zcode.replaceAll = true;
  // 只给补丁段标 patchKind：Delete 的双空串 diff 靠它才能被客户端识别为「删除」。
  if (options.patchKind) zcode.patchKind = options.patchKind;
  return {
    type: "diff",
    path: options.path,
    ...(oldText === undefined ? {} : { oldText }),
    newText,
    ...(Object.keys(zcode).length > 0 ? { _meta: { zcode } } : {}),
  };
}

/**
 * 工具输入 → 首条 tool_call 的 diff 内容（授权弹窗与工具卡片据此显示改动）。
 * - Edit：oldText = old_string、newText = new_string；
 * - Write：只有 newText = content（旧内容在 input 里没有，省略 oldText）；
 * - ApplyPatch：每段文件一条，oldText/newText 由 hunk 的上下文行与 `-`/`+` 行拼成；
 *   Add 只有 newText（空段 = "\n"，与 core 落盘内容一致），Delete 只有 oldText（空串）
 *   且 newText 为空串，Update 的行数组为空即 ""（纯删除 hunk 的 newText、纯新增 hunk
 *   的 oldText、Move 无 hunk 的两边），Move 用原路径作 path、目标路径放
 *   _meta.zcode.moveTo；
 * - 其它工具不产出 diff。
 * 解析失败 / 路径无法转成绝对路径 / 输入形状不符时返回空数组。
 */
export function buildToolDiffContent(
  toolName: string | undefined,
  input: unknown,
  limits?: ToolDiffLimits,
): ToolCallContent[] {
  const name = normalizedToolName(toolName);
  const record = asRecord(input);
  if (!record) return [];
  const cwd = limits?.cwd;
  const maxBytes =
    typeof limits?.maxBytes === "number" && limits.maxBytes > 0
      ? limits.maxBytes
      : ACP_DIFF_TEXT_MAX_BYTES;

  if (name === "edit") {
    const path = absolutePath(record.file_path, cwd);
    const newText = typeof record.new_string === "string" ? record.new_string : undefined;
    if (!path || newText === undefined) return [];
    const oldText = typeof record.old_string === "string" ? record.old_string : undefined;
    // replace_all 只在真为 true 时透出：客户端据此提示「全部替换」。
    return [
      buildDiffEntry({
        path,
        oldText,
        newText,
        maxBytes,
        ...(record.replace_all === true ? { replaceAll: true } : {}),
      }),
    ];
  }
  if (name === "write") {
    const path = absolutePath(record.file_path, cwd);
    const newText = typeof record.content === "string" ? record.content : undefined;
    if (!path || newText === undefined) return [];
    return [buildDiffEntry({ path, newText, maxBytes })];
  }
  if (name === "applypatch") {
    const files = parseApplyPatch(record.patch_text);
    if (!files) return [];
    const content: ToolCallContent[] = [];
    for (const file of files) {
      const path = absolutePath(file.path, cwd);
      if (!path) continue;
      // Update 段的行数组在这里才拼成文本：空数组 → ""（没有行），与 Add 段的
      // 「空段 = 一个换行」区分开，也与 Edit 的删除语义（new_string: "" → ""）一致。
      const oldText =
        file.kind === "add"
          ? undefined
          : file.kind === "delete"
            ? file.oldText
            : joinPatchLines(file.oldLines, "");
      const newText = file.kind === "update" ? joinPatchLines(file.newLines, "") : file.newText;
      const moveTo =
        file.kind === "update" && file.moveTo ? absolutePath(file.moveTo, cwd) : undefined;
      content.push(
        buildDiffEntry({
          path,
          oldText,
          newText,
          maxBytes,
          ...(moveTo ? { moveTo } : {}),
          // 只给补丁段标 patchKind：Delete 的双空串 diff 靠它才能被客户端识别为
          // 「删除」（Edit / Write 的 diff 本身就是改动表达，不带该键）。
          patchKind: file.kind,
        }),
      );
    }
    return content;
  }
  return [];
}

/** heredoc 包裹的补丁（`cat <<'EOF' … EOF`）与 core 解析器同口径剥壳。 */
function stripHeredoc(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/^(?:cat\s+)?<<['"]?([A-Za-z0-9_]+)['"]?\s*\n([\s\S]*?)\n\1\s*$/);
  return match ? (match[2] ?? "") : input;
}

function readHeaderPath(line: string, prefix: string): string {
  const value = line.slice(prefix.length).trim();
  if (value.length === 0) throw new Error(`missing path for ${prefix}`);
  return value;
}

/** 段头判定：补丁段的起始行（Move 只在 Update 段内合法，不单独成段）。 */
function isPatchSectionHeader(line: string): boolean {
  return (
    line.startsWith(PATCH_ADD) ||
    line.startsWith(PATCH_DELETE) ||
    line.startsWith(PATCH_UPDATE) ||
    line.trim() === PATCH_END
  );
}

/**
 * 行数组 → diff 文本：按行拼接并保留行尾换行（hunk 是整行语义，末行也有换行）。
 *
 * `empty` 决定空数组的结果，两种段语义不同：
 * - Add 段用 "\n"：与 core 的 parseAddFile（tool/patch-parser.ts:86
 *   `${contents.join("\n")}\n`）逐字一致——空的 `*** Add File` 段在 core 侧会落盘
 *   一个只含换行的文件，桥的 diff 必须同样表达，否则客户端显示的「新增内容」与
 *   实际写入不一致；
 * - Update 段用 ""：core 对 Update 段给出的是行数组（PatchChunk.oldLines /
 *   newLines），空数组表示**没有行**，不是「一个空行」。纯删除 hunk 的 newLines、
 *   纯新增 hunk 的 oldLines、Move 无 hunk 的两边都是空数组；拼成 "\n" 会显示成
 *   「换成一个空行」，且「一个空行」与「没有行」再也无法区分（也不符合 Edit 的
 *   删除语义：new_string: "" → newText: ""）。
 */
function joinPatchLines(lines: string[], empty: "\n" | ""): string {
  if (lines.length === 0) return empty;
  return `${lines.join("\n")}\n`;
}

/**
 * ApplyPatch 的 `patch_text` 宽松解析（格式对齐 core 的 patch-parser.ts）：
 * `*** Begin Patch` / `*** End Patch` 之间是若干段文件，段类型有
 * `*** Add File: <path>`（正文行以 `+` 开头）、`*** Delete File: <path>`（无正文）、
 * `*** Update File: <path>`（可跟 `*** Move to: <path>`，随后是 `@@` hunk；hunk 行
 * 以 ` ` / `-` / `+` 开头，`*** End of File` 收尾）。
 * 返回 undefined 表示格式不合法（桥只降级为「不产出 diff」，不抛错）；空补丁
 * 返回空数组。段的正文保留 core 的形状：Add 段直接是拼好的文本（空段 = "\n"），
 * Update 段是 hunk 的行数组（oldLines 取上下文行 + `-` 行、newLines 取上下文行 +
 * `+` 行），diff 文本在 buildToolDiffContent 里才拼接。
 */
export function parseApplyPatch(text: unknown): ParsedApplyPatchFile[] | undefined {
  if (typeof text !== "string" || text.length === 0) return undefined;
  const normalized = stripHeredoc(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.trim().split("\n");
  const beginIndex = lines.findIndex((line) => line.trim() === PATCH_BEGIN);
  const endIndex = lines.findIndex((line) => line.trim() === PATCH_END);
  if (beginIndex === -1 || endIndex === -1 || beginIndex >= endIndex) return undefined;

  const sections: ParsedApplyPatchFile[] = [];
  try {
    let index = beginIndex + 1;
    while (index < endIndex) {
      const line = lines[index] ?? "";
      if (line.startsWith(PATCH_ADD)) {
        const path = readHeaderPath(line, PATCH_ADD);
        const contents: string[] = [];
        index += 1;
        while (index < endIndex && !isPatchSectionHeader(lines[index] ?? "")) {
          const contentLine = lines[index] ?? "";
          if (!contentLine.startsWith("+")) {
            throw new Error(`invalid add file line: ${contentLine}`);
          }
          contents.push(contentLine.slice(1));
          index += 1;
        }
        sections.push({
          kind: "add",
          path,
          newText: joinPatchLines(contents, "\n"),
        });
        continue;
      }
      if (line.startsWith(PATCH_DELETE)) {
        sections.push({
          kind: "delete",
          path: readHeaderPath(line, PATCH_DELETE),
          oldText: "",
          newText: "",
        });
        index += 1;
        continue;
      }
      if (line.startsWith(PATCH_UPDATE)) {
        const path = readHeaderPath(line, PATCH_UPDATE);
        let moveTo: string | undefined;
        index += 1;
        if (index < endIndex && (lines[index] ?? "").startsWith(PATCH_MOVE)) {
          moveTo = readHeaderPath(lines[index] ?? "", PATCH_MOVE);
          index += 1;
        }
        const oldLines: string[] = [];
        const newLines: string[] = [];
        while (index < endIndex && !isPatchSectionHeader(lines[index] ?? "")) {
          const header = lines[index] ?? "";
          if (!header.startsWith("@@")) {
            if (header.trim().length === 0) {
              index += 1;
              continue;
            }
            throw new Error(`invalid update hunk header: ${header}`);
          }
          index += 1;
          while (index < endIndex && !startsNextHunkOrSection(lines[index] ?? "")) {
            const hunkLine = lines[index] ?? "";
            if (hunkLine === PATCH_EOF) {
              index += 1;
              break;
            }
            if (hunkLine.startsWith(" ")) {
              oldLines.push(hunkLine.slice(1));
              newLines.push(hunkLine.slice(1));
            } else if (hunkLine.startsWith("-")) {
              oldLines.push(hunkLine.slice(1));
            } else if (hunkLine.startsWith("+")) {
              newLines.push(hunkLine.slice(1));
            } else {
              throw new Error(`invalid update hunk line: ${hunkLine}`);
            }
            index += 1;
          }
        }
        sections.push({
          kind: "update",
          path,
          ...(moveTo ? { moveTo } : {}),
          oldLines,
          newLines,
        });
        continue;
      }
      if (line.trim().length === 0) {
        index += 1;
        continue;
      }
      throw new Error(`invalid patch section header: ${line}`);
    }
  } catch {
    return undefined;
  }
  return sections;
}

/** hunk 的结束判定：下一个 hunk 头或下一个文件段头。 */
function startsNextHunkOrSection(line: string): boolean {
  return line.startsWith("@@") || isPatchSectionHeader(line);
}
