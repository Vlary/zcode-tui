import { RequestError, type SessionConfigOption } from "@agentclientprotocol/sdk";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeModelSelection, BridgeSessionSettings } from "./session-events.js";

// ============================================================
// ACP 桥的模式/配置/内容块映射工具（index.ts 的纯函数部分）
// ============================================================
// 这里的函数都是「wire 宽松读取 → 纯数据构造」：输入是未知形状的 wire 对象，
// 输出是 ACP 协议的精确形状或明确的「无法表达」信号。拆出独立文件既是为了
// 单测可达，也避免 index.ts（桥主体 + 请求处理器）超过 oxlint 的 800 行上限。

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * 桥侧映射失败的统一出口：-32602（invalid params）并带原因——明确拒绝而不是
 * 静默丢弃。普通 Error 会被 SDK 序列化成 message "Internal error"（index.ts
 * wrapBridgeError 注释），这里直接抛 RequestError 让客户端看到原因。
 */
function invalidParams(message: string): RequestError {
  return RequestError.invalidParams(undefined, `zcode acp: ${message}`);
}

/**
 * 会话类请求（session/new|load|resume|list|fork）的 cwd 校验（F7 / R2）。
 *
 * SDK 只保证 new/fork 的 cwd 是字符串；空串会静默回落 process.cwd()、相对路径
 * 直接透传给 spawn（spawn 以它作为子进程 cwd，相对路径按桥进程的 cwd 解析，
 * 语义漂移且不可诊断）。统一收口成：非空、绝对路径；`requireExisting` 时额外要求
 * 是已存在的目录。
 *
 * **异步**（R2）：WS 宿主是多连接的常驻进程，cwd 落在失联/很慢的网络文件系统上时
 * 同步 stat 会冻结整个 Web server 的所有连接。调用方必须 await，且在 await 期间
 * 不要登记会话去重键（否则并发请求会绕过）。
 *
 * 只有 session/new 传 requireExisting——load/resume/list/fork 的 cwd 是客户端
 * 手里的路径：WS 宿主下 Zed 打开旧线程时发的是客户端本地路径、「查看已删项目的旧
 * 线程」时目录本就不存在，app-server 的 resolveResumeWorkspaceRef 会回落到持久化
 * 目录，存在性校验会把这两种正常用法都拒掉。
 *
 * 返回判别式结果而不是抛错：调用方对「缺省」与「非法」的处理不同——缺省回落
 * process.cwd()（既有行为），带了才校验。
 */
export async function validateSessionCwd(
  raw: unknown,
  options: { requireExisting: boolean },
): Promise<{ ok: true; cwd?: string } | { ok: false; message: string }> {
  if (raw === undefined || raw === null) return { ok: true };
  // 空串与相对路径同归「不是绝对路径」：空串在旧实现里被静默换成 process.cwd()，
  // 相对路径被原样交给 spawn（按桥进程的 cwd 解析），两者都不该放行。
  if (typeof raw !== "string" || !isAbsolute(raw)) {
    return { ok: false, message: `zcode acp: cwd must be an absolute path: ${String(raw)}` };
  }
  if (!options.requireExisting) return { ok: true, cwd: raw };
  const failure = await statDirectoryFailure(raw);
  if (failure) return { ok: false, message: failure };
  return { ok: true, cwd: raw };
}

/**
 * stat 的诊断上限：失联的硬挂载（NFS/SMB）上 stat 可以挂到分钟级，而它在**会话
 * 请求的关键路径**上（session/new 的 cwd 校验、spawn 的 cwd 探测）——不封顶的话
 * 该连接的所有会话请求都卡在启动 Promise 上。超时一律当作「不可用」处理。
 */
const STAT_DIRECTORY_TIMEOUT_MS = 5000;

/**
 * stat 一个路径并判定是否目录：能用于校验的失败原因按错误码分类（R2 第 4 条），
 * 成功且是目录返回 undefined。spawn 的 cwd 回落也复用它（见 session-lifecycle）。
 *
 * 超时（STAT_DIRECTORY_TIMEOUT_MS）按「无法访问」返回，迟到的 stat 结果丢弃：
 * 对 session/new 是 -32602，对子进程 cwd 探测是回落 process.cwd()。
 */
export async function statDirectoryFailure(path: string): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const stats = await Promise.race([
      stat(path),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`zcode acp: stat timed out: ${path}`));
        }, STAT_DIRECTORY_TIMEOUT_MS);
      }),
    ]);
    if (stats.isDirectory()) return undefined;
    return `zcode acp: cwd must be a directory, not a file: ${path}`;
  } catch (error) {
    if (timedOut) {
      return `zcode acp: cannot access the working directory ${path} (timeout)`;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return `zcode acp: cwd must be an existing directory: ${path}`;
    }
    return `zcode acp: cannot access the working directory ${path} (${code ?? "unknown"})`;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 发给 app-server `session/send` 的图片附件（zcodeSessionSendParamsSchema.attachments）。 */
export interface BridgeImageAttachment {
  kind: "image";
  dataBase64?: string;
  localPath?: string;
  mimeType?: string;
}

/** buildPromptPayload 的产物：content 恒存在（schema 必填），attachments 按需。 */
export interface PromptPayload {
  content: string;
  attachments?: BridgeImageAttachment[];
}

/** 单条 prompt 允许携带的图片块上限（超限整条拒绝）。 */
export const ACP_PROMPT_MAX_IMAGE_ATTACHMENTS = 16;

/**
 * 图片解码后的字节上限，对齐 app-server 的 attachmentMaxBytes
 * （packages/shared/src/zcode-protocol-v4/core.ts:85，20MiB）：超限的图片
 * app-server 会降级为路径引用（reason "image_too_large"），ACP 的 base64
 * 没有路径可降级，桥侧直接拒绝。
 */
export const ACP_PROMPT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * embeddedContext 声明后 Zed 会把文件/符号/选区的整段正文放进 resource.text，
 * 而 app-server 的 `session/send.content` 是无上限的 z.string()：NDJSON 单行放大
 * 会在 stdio 线路与模型输入两侧同时翻倍，桥侧收口到保守上限——单个资源正文
 * 200K 字符、一条 prompt 的拼接总长 1M 字符，超出整条拒绝（-32602）。
 */
export const ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS = 200_000;
export const ACP_PROMPT_MAX_CONTENT_CHARS = 1_000_000;

// 标准 base64（容忍空白由调用方先剥掉）；base64url 的 -/_ 不接受——Zed 发标准 base64。
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * 单个 image 块（SDK ImageContent：data 必填 base64、mimeType 必填、uri?）→
 * app-server attachments 项：
 * - mimeType 缺失/空串即拒绝：app-server 的 image 分支缺省会拼出
 *   `data:image/*;base64,…` 这个不合法 MIME，宁可拒绝整条 prompt（经 SDK 解析的
 *   客户端不会缺，纯函数层面对裸 wire 防御）；
 * - data 与 file:// uri 并存时 data 优先（uri 只是来源标注，不作为转换输入）；
 * - 有 data：剥掉空白后校验 base64 字符集与解码大小，>20MiB 拒绝；
 * - 无 data：防御分支（ACP 规范 data 必填、Zed 恒带）——仅接受 file:// uri（转
 *   localPath 由 app-server 读文件），其它一律拒绝。
 * filename 恒省略：ACP image 块没有文件名字段。
 */
function imageAttachment(record: Record<string, unknown> | undefined): BridgeImageAttachment {
  const mimeType = optionalString(record?.mimeType);
  if (!mimeType) {
    throw invalidParams("image block requires a non-empty mimeType");
  }
  const data = (typeof record?.data === "string" ? record.data : "").replace(/\s+/g, "");
  if (data.length > 0) {
    if (!BASE64_PATTERN.test(data)) {
      throw invalidParams("image block data is not valid base64");
    }
    const bytes = Buffer.from(data, "base64").length;
    if (bytes > ACP_PROMPT_IMAGE_MAX_BYTES) {
      throw invalidParams(
        `image block is too large (${bytes} bytes decoded); the limit is ${ACP_PROMPT_IMAGE_MAX_BYTES} bytes`,
      );
    }
    return { kind: "image", dataBase64: data, mimeType };
  }
  const uri = optionalString(record?.uri);
  const localPath = uri ? fileUriToPath(uri) : undefined;
  if (!localPath) {
    throw invalidParams("image block without base64 data or a local file:// uri");
  }
  return { kind: "image", localPath, mimeType };
}

/**
 * file:// uri → 本地路径，走 node:url 的 fileURLToPath（按宿主平台语义：Windows
 * 宿主上 file:///C:/... → C:\...；POSIX 上按 pathname 解码）。无法表达为本地图片
 * 路径时返回 undefined（调用方 -32602）：
 * - 非 file 协议、URL 解析/解码失败；
 * - 远端 host：POSIX 的 fileURLToPath 不校验 host（file://server/share 会被吞成
 *   /share），必须在这里先拦；
 * - 目录形态（转换结果是目录：结尾是路径分隔符）；
 * - POSIX 宿主上的 Windows drive-letter 形态：fileURLToPath 对 file:///C:/...
 *   不抛错、只解码 pathname 得 /C:/...，产物在本平台无意义，不转发给 app-server。
 */
function fileUriToPath(uri: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "file:") return undefined;
  if (parsed.hostname && parsed.hostname !== "localhost") return undefined;
  let localPath: string;
  try {
    localPath = fileURLToPath(parsed);
  } catch {
    return undefined;
  }
  if (localPath.endsWith("/") || localPath.endsWith("\\")) return undefined;
  if (process.platform !== "win32" && /^\/[A-Za-z]:[\\/]/.test(localPath)) return undefined;
  return localPath;
}

/**
 * ACP ContentBlock 联合（SDK types.gen.d.ts：text/image/audio/resource_link/
 * resource）折叠为发送给 app-server `session/send` 的参数（content 是
 * zcodeSessionSendParamsSchema 的必填 string，无 min(1)——纯图片 prompt 允许
 * content 为空串；attachments 每项形状见 bootstrap server-operations.ts
 * mapProtocolPromptAttachment：kind/localPath/dataBase64/mimeType/filename）：
 * - text 块原样拼入；
 * - resource（EmbeddedResource）：文本资源（TextResourceContents.resource.text）
 *   拼入（声明 promptCapabilities.embeddedContext 后 Zed 会内嵌文件/符号/选区
 *   正文）；二进制资源（BlobResourceContents）无法表达，拒绝；
 * - resource_link（URL 引用与目录提及，非内容本身）：以「@name (uri)」拼入；
 * - image 块 → attachments 项（上限 ACP_PROMPT_MAX_IMAGE_ATTACHMENTS 张，检查前置
 *   在逐张校验之前），并在其正文位置留 "[image N]" 占位行；
 * - audio/未知块：无法表达，拒绝。
 * content 的文本块之间用单换行分隔（既有行为：多块不粘连即可，不加标注或包装）；
 * 文本资源与 content 总长的上限见 ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS /
 * ACP_PROMPT_MAX_CONTENT_CHARS。
 * 抛出 RequestError（-32602）——整条 prompt 失败，不静默丢弃。
 */
export function buildPromptPayload(blocks: readonly unknown[] | undefined): PromptPayload {
  // F7：空数组（或缺省）透传的是空 content——app-server 的 z.string() 没有 min(1)
  // 会照单全收，模型收到一个空回合。空 prompt 没有合理语义，直接拒绝。
  if (!blocks || blocks.length === 0) {
    throw invalidParams("prompt must contain at least one content block");
  }
  // 数量上限前置：先数清 image 块（纯计数、不解码），超限直接拒绝——逐张 base64
  // 解码不是免费的，超限请求不值得付出解码成本（含部分块非法的请求也先报数量）。
  const imageBlockCount = (blocks ?? []).filter(
    (block) => optionalString(asRecord(block)?.type) === "image",
  ).length;
  if (imageBlockCount > ACP_PROMPT_MAX_IMAGE_ATTACHMENTS) {
    throw invalidParams(
      `too many image blocks in one prompt (${imageBlockCount}); the limit is ${ACP_PROMPT_MAX_IMAGE_ATTACHMENTS}`,
    );
  }
  const parts: string[] = [];
  const attachments: BridgeImageAttachment[] = [];
  for (const block of blocks ?? []) {
    const record = asRecord(block);
    const type = optionalString(record?.type) ?? "";
    if (type === "text") {
      const text = typeof record?.text === "string" ? record.text : "";
      if (text) parts.push(text);
      continue;
    }
    if (type === "resource") {
      const resource = asRecord(record?.resource);
      if (typeof resource?.text === "string") {
        if (resource.text.length > ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS) {
          throw invalidParams(
            `embedded resource text is too large (${resource.text.length} chars); the limit is ${ACP_PROMPT_MAX_RESOURCE_TEXT_CHARS} chars`,
          );
        }
        if (resource.text) parts.push(resource.text);
        continue;
      }
      throw invalidParams(
        typeof resource?.blob === "string"
          ? "unsupported prompt content block (resource binary blob); only text, text resources, resource_link and image are expressible"
          : "unsupported prompt content block (resource); only text, text resources, resource_link and image are expressible",
      );
    }
    if (type === "resource_link") {
      const uri = optionalString(record?.uri) ?? "";
      const name = optionalString(record?.name);
      // SDK 的 ResourceLink.name 必填；wire 缺省时退化成裸 uri，不让引用整块丢失。
      parts.push(name ? `@${name} (${uri})` : uri);
      continue;
    }
    if (type === "image") {
      // 数量已在上方前置检查（这里恒 ≤ 上限），无需再判。
      attachments.push(imageAttachment(record));
      // 占位行：图片在其正文位置留 [image N]（N 按出现顺序，从 1 起），多图时模型
      // 能对应正文与附件；纯图片 prompt 的 content 因此是 "[image 1]"（app-server
      // 的 content 是 z.string() 无 min(1)，非空串允许）。
      parts.push(`[image ${attachments.length}]`);
      continue;
    }
    throw invalidParams(
      `unsupported prompt content block (${type || "unknown"}); only text, text resources, resource_link and image are expressible`,
    );
  }
  const content = parts.join("\n");
  if (content.length > ACP_PROMPT_MAX_CONTENT_CHARS) {
    throw invalidParams(
      `prompt content is too large (${content.length} chars); the limit is ${ACP_PROMPT_MAX_CONTENT_CHARS} chars`,
    );
  }
  return {
    content,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/** ACP additionalDirectories 的项数上限（app-server 同名 schema 的 max(256)）。 */
export const ACP_MAX_ADDITIONAL_DIRECTORIES = 256;

/**
 * ACP `session/new` / `session/load` / `session/resume` 的 additionalDirectories
 * （SDK NewSessionRequest 等：string[]，每项绝对路径）→ app-server
 * session/create | session/resume 的同名字段（zcodeSessionCreateParamsSchema：
 * z.array(nonEmptyString).max(256)，只进环境提示，不影响文件/命令的
 * workingDirectory）。校验每项为非空绝对路径，去重并剔除与 cwd 相同的项；
 * 请求未带（或剔除后为空）返回 undefined，调用方不发该字段。
 * 抛出 RequestError（-32602）。
 */
export function normalizeAdditionalDirectories(raw: unknown, cwd: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw invalidParams("additionalDirectories must be an array of absolute paths");
  }
  if (raw.length > ACP_MAX_ADDITIONAL_DIRECTORIES) {
    throw invalidParams(
      `too many additionalDirectories (${raw.length}); the limit is ${ACP_MAX_ADDITIONAL_DIRECTORIES}`,
    );
  }
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.length === 0 || !isAbsolute(entry)) {
      throw invalidParams(
        `additionalDirectories entries must be non-empty absolute paths (got ${JSON.stringify(entry)})`,
      );
    }
    if (entry !== cwd) seen.add(entry);
  }
  return seen.size > 0 ? [...seen] : undefined;
}

/**
 * ACP `session/new` / `session/load` 的 mcpServers（SDK McpServer：stdio 无 type
 * 字段、http/sse/acp 三种显式 type）到 zcodeProtocolMcpServerSchema（stdio 与
 * http|sse 两态，packages/shared zcode-protocol/index.ts 808 行起）的映射。
 * ACP 的 acp 传输（McpServerAcp）没有对应的 zcode 形态，映射不了。
 */
export function toZcodeMcpServers(
  servers: readonly unknown[] | undefined,
): { servers: Array<Record<string, unknown>> } | { unsupported: string } {
  const mapped: Array<Record<string, unknown>> = [];
  for (const server of servers ?? []) {
    const record = asRecord(server);
    // ACP McpServerStdio 没有 type 字段；缺省按 stdio 处理。
    const type = optionalString(record?.type) ?? "stdio";
    const name = optionalString(record?.name);
    if (type === "stdio") {
      const command = optionalString(record?.command);
      if (!name || !command) {
        return { unsupported: `stdio (${name ? "missing command" : "missing name"})` };
      }
      mapped.push({
        name,
        command,
        args: Array.isArray(record?.args)
          ? record.args.filter((arg): arg is string => typeof arg === "string")
          : [],
        env: Array.isArray(record?.env)
          ? record.env
              .filter((entry): entry is Record<string, unknown> => asRecord(entry) !== undefined)
              .map((entry) => ({
                name: optionalString(entry.name) ?? "",
                value: typeof entry.value === "string" ? entry.value : "",
              }))
              .filter((entry) => entry.name)
          : [],
      });
      continue;
    }
    if (type === "http" || type === "sse") {
      const url = optionalString(record?.url);
      if (!name || !url)
        return { unsupported: `${type} (${name ? "missing url" : "missing name"})` };
      mapped.push({
        name,
        type,
        url,
        headers: Array.isArray(record?.headers)
          ? record.headers
              .filter((entry): entry is Record<string, unknown> => asRecord(entry) !== undefined)
              .map((entry) => ({
                name: optionalString(entry.name) ?? "",
                value: typeof entry.value === "string" ? entry.value : "",
              }))
              .filter((entry) => entry.name)
          : [],
      });
      continue;
    }
    return { unsupported: type };
  }
  return { servers: mapped };
}

/**
 * ZCode 6 个会话模式（packages/shared zcode-protocol-legacy-types.ts:76
 * zcodeSessionModeSchema）与首字母大写可读名的映射表。
 */
export const ACP_SESSION_MODE_IDS = ["plan", "build", "edit", "yolo", "guarded", "auto"] as const;

const ACP_SESSION_MODE_NAMES: Record<(typeof ACP_SESSION_MODE_IDS)[number], string> = {
  plan: "Plan",
  build: "Build",
  edit: "Edit",
  yolo: "Yolo",
  guarded: "Guarded",
  auto: "Auto",
};

/** 拿不到 settings.mode.current 时的回落模式。 */
export const ACP_FALLBACK_MODE_ID = "build";

/** ACP SessionModeState 的构造：availableModes 恒为 6 个模式。 */
export function buildSessionModes(currentModeId: string): {
  currentModeId: string;
  availableModes: Array<{ id: string; name: string }>;
} {
  return {
    currentModeId,
    availableModes: ACP_SESSION_MODE_IDS.map((id) => ({
      id,
      name: ACP_SESSION_MODE_NAMES[id] ?? id,
    })),
  };
}

/** model 配置项的 value 约定：「providerId/modelId」（modelSelectionSchema 的两段拼接）。 */
function modelSelectionValue(
  selection: { providerId?: string; modelId?: string } | undefined,
): string {
  const providerId = optionalString(selection?.providerId);
  const modelId = optionalString(selection?.modelId);
  return providerId && modelId ? `${providerId}/${modelId}` : "";
}

/**
 * 从缓存的 settings 构造 ACP SessionConfigOption 数组（SDK SessionConfigOption：
 * { id, name, type: "select", currentValue, options: [{ value, name }], category? }）。
 * - model：settings.model.available 投影；未绑定时 currentValue 为空串；
 * - thought_level：仅当 thoughtLevel.enabled 且 available 非空时给出（空选择器
 *   对客户端只是噪音）；
 * - settings 缺省时返回空数组，调用方据此决定整个 configOptions 是否返回。
 */
export function buildConfigOptions(
  settings: BridgeSessionSettings | undefined,
): SessionConfigOption[] {
  if (!settings) return [];
  const options: SessionConfigOption[] = [];
  const modelOptions = (settings.model?.available ?? [])
    .map((option) => ({
      // 可逆编码（providerId/modelId[?reasoningLevel=...]），set_config_option
      // 回传时由 parseModelSelectionValue 还原完整 modelSelection。
      value: encodeModelSelectionValue(option.ref),
      name: optionalString(option.label) ?? "",
    }))
    .filter((option) => option.value);
  options.push({
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: encodeModelSelectionValue(settings.model?.current),
    options: modelOptions,
  });
  const thoughtLevel = settings.thoughtLevel;
  const thoughtOptions = (thoughtLevel?.available ?? [])
    .map((option) => ({
      value: optionalString(option.value) ?? "",
      name: optionalString(option.label) ?? "",
    }))
    .filter((option) => option.value);
  if (thoughtLevel?.enabled === true && thoughtOptions.length > 0) {
    options.push({
      id: "thought_level",
      name: "Thought level",
      category: "thought_level",
      type: "select",
      currentValue:
        optionalString(thoughtLevel.current) ?? optionalString(thoughtLevel.defaultLevel) ?? "",
      options: thoughtOptions,
    });
  }
  return options;
}

/**
 * app-server 快照里会话 cwd 的宽松读取（只读，不做路径解析）。
 * 来源优先级：
 * 1) `session.workspace.workspacePath`（zcodeSessionInfoSchema，packages/shared
 *    zcode-protocol-legacy-types.ts:148-175）—— bootstrap 的
 *    resolveResumeWorkspaceRef（zcode-protocol/workspace.ts:69-85）在「请求路径与
 *    持久化目录不同」时回落到持久化目录（:80 起：带 workspaceIdentity 的请求直接
 *    沿用请求路径；路径相同也用请求路径），worktree 会话因此取的是 worktree；
 * 2) 最后一条 assistant 消息的 `info.path.cwd`（同 schema，:262-267）—— 消息记录
 *    的是**当轮**执行 cwd（Bash 成功后 core 会改会话 cwd，逐消息记录比快照
 *    session 级字段更细），作为旧快照/字段漂移时的回退。
 * 都取不到返回 undefined（调用方再回落到请求 cwd）。
 *
 * 注意：这是会话**初始/快照时刻**的 cwd，不是实时的。core 的 Bash `cd` 会改执行
 * 目录（core/src/tool/handlers/bash.ts:280-284），wire 上没有对应的变更事件，
 * 桥的实时增量无法跟随（见 session-events.ts 的 BridgeSessionState.cwd 注释）。
 */
export function readSnapshotSessionCwd(snapshot: unknown): string | undefined {
  const record = asRecord(snapshot);
  const workspacePath = optionalString(
    asRecord(asRecord(record?.session)?.workspace)?.workspacePath,
  );
  if (workspacePath) return workspacePath;
  const messages = Array.isArray(record?.messages) ? record.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const info = asRecord(asRecord(messages[index])?.info);
    if (optionalString(info?.role) !== "assistant") continue;
    const cwd = optionalString(asRecord(info?.path)?.cwd);
    if (cwd) return cwd;
  }
  return undefined;
}

/**
 * app-server 快照（session/read、setMode/setModel/setThoughtLevel 的
 * afterStateMutation 响应，zcodeSessionStateSnapshotSchema）里 settings 的宽松
 * 读取：桥只需要 mode/model/thoughtLevel 三个键，形状漂移时返回 undefined。
 */
export function readSnapshotSettings(snapshot: unknown): BridgeSessionSettings | undefined {
  const record = asRecord(snapshot);
  const settings = asRecord(record?.settings);
  if (!settings) return undefined;
  const model = asRecord(settings.model);
  const thoughtLevel = asRecord(settings.thoughtLevel);
  const mode = asRecord(settings.mode);
  const result: BridgeSessionSettings = {};
  if (mode) {
    result.mode = {
      current: typeof mode.current === "string" ? mode.current : undefined,
    };
  }
  if (model) {
    const current = asRecord(model.current);
    const lastUsed = asRecord(model.lastUsed);
    // 键只在 wire 上出现时才写入：state.updated 的局部 patch 依赖这一点做浅合并，
    // 不会把缺省键覆盖成 undefined。
    result.model = {
      ...(current ? { current: readModelSelection(current) } : {}),
      ...(lastUsed ? { lastUsed: readModelSelection(lastUsed) } : {}),
      ...(Array.isArray(model.available)
        ? {
            available: model.available
              .filter((option): option is Record<string, unknown> => asRecord(option) !== undefined)
              .map((option) => {
                const ref = asRecord(option.ref);
                return {
                  ref: ref ? readModelSelection(ref) : undefined,
                  label: optionalString(option.label),
                  // usage_update 的 size 来源之一（zcodeModelOptionSchema.contextWindow，
                  // packages/shared zcode-protocol/index.ts:1241）。
                  contextWindow:
                    typeof option.contextWindow === "number" &&
                    Number.isFinite(option.contextWindow)
                      ? option.contextWindow
                      : undefined,
                };
              }),
          }
        : {}),
    };
  }
  if (thoughtLevel) {
    const current = optionalString(thoughtLevel.current);
    const defaultLevel = optionalString(thoughtLevel.defaultLevel);
    result.thoughtLevel = {
      ...(typeof thoughtLevel.enabled === "boolean" ? { enabled: thoughtLevel.enabled } : {}),
      ...(current ? { current } : {}),
      ...(defaultLevel ? { defaultLevel } : {}),
      ...(Array.isArray(thoughtLevel.available)
        ? {
            available: thoughtLevel.available
              .filter((option): option is Record<string, unknown> => asRecord(option) !== undefined)
              .map((option) => ({
                value: optionalString(option.value),
                label: optionalString(option.label),
              })),
          }
        : {}),
    };
  }
  return result;
}

/** modelSelectionSchema 的宽松读取（含 options.reasoningLevel，不再丢弃）。 */
function readModelSelection(record: Record<string, unknown>): BridgeModelSelection {
  const options = asRecord(record.options);
  const reasoningLevel = optionalString(options?.reasoningLevel);
  return {
    providerId: typeof record.providerId === "string" ? record.providerId : undefined,
    modelId: typeof record.modelId === "string" ? record.modelId : undefined,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
}

/**
 * model 配置项 value 的可逆编码：`providerId/modelId`（无 reasoningLevel）或
 * `providerId/modelId?reasoningLevel=<level>`。set_config_option(model) 回传时由
 * parseModelSelectionValue 逆向还原完整 modelSelection。
 */
export function encodeModelSelectionValue(selection: BridgeModelSelection | undefined): string {
  const base = modelSelectionValue(selection);
  const reasoningLevel = optionalString(selection?.options?.reasoningLevel);
  return reasoningLevel ? `${base}?reasoningLevel=${reasoningLevel}` : base;
}

/** encodeModelSelectionValue 的逆运算；格式非法（缺 providerId/modelId/level）返回 undefined。 */
export function parseModelSelectionValue(
  rawValue: string,
): { providerId: string; modelId: string; options?: { reasoningLevel: string } } | undefined {
  const queryIndex = rawValue.indexOf("?");
  const base = queryIndex >= 0 ? rawValue.slice(0, queryIndex) : rawValue;
  const slashIndex = base.indexOf("/");
  const providerId = slashIndex > 0 ? base.slice(0, slashIndex) : "";
  const modelId = slashIndex > 0 ? base.slice(slashIndex + 1) : "";
  if (!providerId || !modelId) return undefined;
  if (queryIndex < 0) return { providerId, modelId };
  const match = /^reasoningLevel=([^&]+)$/u.exec(rawValue.slice(queryIndex + 1));
  const reasoningLevel = match?.[1];
  if (!reasoningLevel) return undefined;
  return { providerId, modelId, options: { reasoningLevel } };
}

/**
 * MCP elicitation 字段的桥侧合成，索引与 question 文本必须与 broker 的
 * mcpElicitationQuestions（bootstrap zcode-protocol-v4/mcp-elicitation.ts:47-79，
 * question = field.description ?? `${message}\n\n${header}`、header = title ?? name）
 * 逐字段对齐——broker 的 mcpElicitationContentFromAnswers（:121-151）按
 * content.answers[question 文本] 折叠应答，文本错位即答非所问。字段过滤规则同样
 * 对齐 readMcpElicitationFields（:41-66）：enum/number/integer/boolean/string 之外
 * 跳过，保持 index 一致。
 */
export interface BridgeMcpElicitationField {
  name: string;
  acpType: "string" | "number" | "integer" | "boolean";
  enumValues?: string[];
  question: string;
  required: boolean;
}

export function bridgeMcpElicitationFields(
  requestedSchema: unknown,
  message: string,
): BridgeMcpElicitationField[] {
  const schema = asRecord(requestedSchema);
  const properties = schema ? asRecord(schema.properties) : undefined;
  if (!schema || !properties) return [];
  const requiredNames = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const fields: BridgeMcpElicitationField[] = [];
  for (const [name, raw] of Object.entries(properties)) {
    const property = asRecord(raw);
    if (!property) continue;
    const enumValues = Array.isArray(property.enum)
      ? property.enum.filter((item): item is string => typeof item === "string")
      : undefined;
    const acpType = enumValues
      ? "string"
      : property.type === "number" || property.type === "integer" || property.type === "boolean"
        ? property.type
        : property.type === "string"
          ? "string"
          : null;
    if (!acpType) continue;
    const header = optionalString(property.title) ?? name;
    const question = optionalString(property.description) ?? `${message}\n\n${header}`;
    fields.push({
      name,
      acpType,
      ...(enumValues ? { enumValues } : {}),
      question,
      required: requiredNames.has(name),
    });
  }
  return fields;
}
