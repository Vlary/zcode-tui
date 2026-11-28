/**
 * Agent Harness 配置文件（阶段 2b-1）。
 *
 * 文件形状：`{ version: 1, harnesses: [...] }`；每项一个外部 harness（ACP 适配器）：
 * id 配置内唯一（`^[a-z0-9][a-z0-9-]{0,63}$`）、command 非空且必须是绝对路径或纯
 * 命令名（PATH 查找）——含分隔符的相对路径拒绝（M3：harness 的 cwd 是 RPC 指定的
 * 工作区目录，相对路径会在不可信目录下解析执行）、args/env/enabled 可选
 * （enabled 缺省 true）。未知键忽略（向前兼容）。解析逐项校验，任一项失败整体判
 * 失败并指出第几项哪里错；错误消息只描述结构与位置，不回显任何值（env 值可能
 * 是 token，绝不能进日志）。
 *
 * 存储纪律：目录 0700、文件 0600；写走「同目录临时文件（0600）→ rename」原子替换，
 * 崩溃不会留下半份配置。read 时文件不存在 = 未配置（返回 undefined，调用方按
 * 「harness 功能未启用」处理）；存在但损坏则抛错——静默当成未配置会让用户以为
 * 配置生效了。抛错消息只含路径与原因，不含文件内容（Node 的 JSON.parse 错误消息
 * 自带文档片段，必须吞掉换成固定文案）。
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

/** id 规则：小写字母/数字开头，随后小写字母/数字/连字符，总长 1..64。 */
const HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/**
 * id 规则校验（复审 N3：管理接口 upsert 的调用方也用同一套规则——配置文件与
 * 接口写入的 id 恒同源，不再有接口侧自造占位 id 的旁路）。
 */
export function isValidHarnessId(id: unknown): id is string {
  return typeof id === "string" && HARNESS_ID_PATTERN.test(id);
}

export interface HarnessConfigEntry {
  id: string;
  /** 展示名，缺省用 id。 */
  name?: string;
  /** 非空命令（可执行文件路径或 PATH 可解析名）。 */
  command: string;
  args?: string[];
  /** 只经 spawn 注入子进程，绝不进日志（sessionStore/acpConnection 同款纪律）。 */
  env?: Record<string, string>;
  /** 缺省 true。 */
  enabled?: boolean;
}

export interface HarnessConfigFile {
  version: 1;
  harnesses: HarnessConfigEntry[];
}

export type HarnessConfigParseResult =
  | { ok: true; config: HarnessConfigFile }
  | { ok: false; error: string };

/** 逐项校验的类型收窄（解析器内部用；错误消息不回显值）。 */
function validateEntry(entry: unknown, index: number, seenIds: Set<string>): string | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return `harnesses[${index}] must be an object`;
  }
  const record = entry as Record<string, unknown>;
  if (typeof record.id !== "string") return `harnesses[${index}].id must be a string`;
  if (!HARNESS_ID_PATTERN.test(record.id)) {
    return `harnesses[${index}].id must match ^[a-z0-9][a-z0-9-]{0,63}$: ${record.id}`;
  }
  if (seenIds.has(record.id)) {
    return `harnesses[${index}].id duplicate: ${record.id}`;
  }
  seenIds.add(record.id);
  if (typeof record.name !== "undefined" && typeof record.name !== "string") {
    return `harnesses[${index}].name must be a string`;
  }
  if (typeof record.command !== "string" || record.command.trim() === "") {
    return `harnesses[${index}].command must be a non-empty string`;
  }
  // 审查修复 M3：只放行绝对路径或不含路径分隔符的纯命令名（交 PATH 查找）。含
  // `/`、`\` 等分隔符的相对路径会在 spawn 时按进程 cwd 解析，而 harness 子进程的
  // cwd 是 RPC 指定的任意工作区目录——等于让配置在不可信目录下解析可执行文件，
  // 判为配置错误（错误消息说明原因，不回显命令值）。
  const commandValue: string = record.command;
  if (
    (commandValue.includes("/") || commandValue.includes("\\")) &&
    !path.isAbsolute(commandValue)
  ) {
    return `harnesses[${index}].command must be an absolute path or a bare command name resolved via PATH; relative paths are rejected because the harness process working directory is the RPC-provided workspace`;
  }
  if (typeof record.args !== "undefined") {
    if (!Array.isArray(record.args)) return `harnesses[${index}].args must be an array`;
    if (record.args.some((item) => typeof item !== "string")) {
      return `harnesses[${index}].args must contain only strings`;
    }
  }
  if (typeof record.env !== "undefined") {
    if (typeof record.env !== "object" || record.env === null || Array.isArray(record.env)) {
      return `harnesses[${index}].env must be an object`;
    }
    const values = Object.values(record.env);
    if (values.some((value) => typeof value !== "string")) {
      return `harnesses[${index}].env must contain only string values`;
    }
  }
  if (typeof record.enabled !== "undefined" && typeof record.enabled !== "boolean") {
    return `harnesses[${index}].enabled must be a boolean`;
  }
  return undefined;
}

/**
 * 解析并校验 harness 配置。未知键忽略；只挑已知键进入产物（多余键不透传）。
 * 全部错误一次性收集（调用方拿到完整的「第几项哪里错」清单）。
 */
export function parseHarnessConfig(raw: unknown): HarnessConfigParseResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "config root must be an object" };
  }
  const root = raw as Record<string, unknown>;
  if (root.version !== 1) {
    return { ok: false, error: `version must be 1, got ${String(root.version)}` };
  }
  if (!Array.isArray(root.harnesses)) {
    return { ok: false, error: "harnesses must be an array" };
  }
  const seenIds = new Set<string>();
  const errors: string[] = [];
  const entries: HarnessConfigEntry[] = [];
  for (let index = 0; index < root.harnesses.length; index += 1) {
    const entry: unknown = root.harnesses[index];
    const error = validateEntry(entry, index, seenIds);
    if (error !== undefined) {
      errors.push(error);
      continue;
    }
    const record = entry as Record<string, unknown>;
    entries.push({
      id: record.id as string,
      // name: "" 规范化为不带 name 字段（与 upsert 清除展示名的语义同形：文件里没有 name）。
      ...(typeof record.name === "string" && record.name !== "" ? { name: record.name } : {}),
      command: record.command as string,
      ...(Array.isArray(record.args) ? { args: record.args as string[] } : {}),
      ...(typeof record.env === "object" && record.env !== null
        ? { env: record.env as Record<string, string> }
        : {}),
      ...(typeof record.enabled === "boolean" ? { enabled: record.enabled } : {}),
    });
  }
  if (errors.length > 0) return { ok: false, error: errors.join("; ") };
  return { ok: true, config: { version: 1, harnesses: entries } };
}

/**
 * 供接口/日志使用的单条脱敏视图：env 只暴露键名，值一律不出。args 原文同样不出
 * （GET /api/agent-harness 无鉴权，任何能访问 server 的人都能调用，而参数原文可能
 * 含密钥，如 `--api-key=…`）——只给 argCount；需要原文走 revealEntry（受写接口
 * 同款门禁链保护的回填视图）。
 */
export interface RedactedHarnessConfigEntry {
  id: string;
  name: string;
  command: string;
  /** 参数个数（args 原文可能含密钥，只暴露数量）。 */
  argCount: number;
  enabled: boolean;
  envKeys: string[];
}

/** 受保护端点的单条回填视图（编辑表单用）：args 原文可见，env 值仍然不出。 */
export interface RevealedHarnessConfigEntry {
  id: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  envKeys: string[];
}

export interface HarnessConfigStore {
  /** 文件不存在 → undefined（视为「未配置」）；存在但解析失败 → 抛错。 */
  read(): Promise<HarnessConfigFile | undefined>;
  /** 目录 0700、文件 0600，原子写（同目录临时文件 0600 → rename）。 */
  write(config: HarnessConfigFile): Promise<void>;
  /** 脱敏视图：JSON.stringify 整个返回值也不会泄漏任何 env 值与 args 原文。 */
  redacted(config: HarnessConfigFile): Array<RedactedHarnessConfigEntry>;
  /**
   * 回填视图：按 id 取单条（不存在 → null）；args 原文可见，env 值仍然不出
   * （只暴露键名）。调用方（harnessAdmin.reveal）必须挂在受门禁保护的端点上。
   */
  revealEntry(config: HarnessConfigFile, id: string): RevealedHarnessConfigEntry | null;
}

export interface HarnessConfigStoreDeps {
  filePath: string;
  log?(message: string): void;
}

export function createHarnessConfigStore(deps: HarnessConfigStoreDeps): HarnessConfigStore {
  const filePath = deps.filePath;
  // 日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（审查修复 S3），内层透传。
  const log = (message: string): void => deps.log?.(message);

  return {
    async read(): Promise<HarnessConfigFile | undefined> {
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Node 的 JSON.parse 错误消息会内嵌文档片段（可能含 env 值），必须吞掉，
        // 只留下「路径 + 固定原因」。
        throw new Error(`${filePath}: invalid harness config JSON`);
      }
      const result = parseHarnessConfig(parsed);
      if (!result.ok) throw new Error(`${filePath}: ${result.error}`);
      return result.config;
    },

    async write(config: HarnessConfigFile): Promise<void> {
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      // 同目录临时文件 → rename 原子替换；rename 后 chmod 一次兜底 umask 差异。
      const tmpPath = `${filePath}.${randomUUID()}.tmp`;
      await writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, filePath);
      log(`wrote ${path.basename(filePath)} (${config.harnesses.length} harnesses)`);
    },

    redacted(config: HarnessConfigFile): Array<RedactedHarnessConfigEntry> {
      return config.harnesses.map((entry) => ({
        id: entry.id,
        name: entry.name ?? entry.id,
        command: entry.command,
        // 参数原文可能含密钥（--api-key=… 等），只暴露数量。
        argCount: (entry.args ?? []).length,
        enabled: entry.enabled !== false,
        envKeys: Object.keys(entry.env ?? {}),
      }));
    },

    revealEntry(config: HarnessConfigFile, id: string): RevealedHarnessConfigEntry | null {
      const entry = config.harnesses.find((candidate) => candidate.id === id);
      if (entry === undefined) return null;
      return {
        id: entry.id,
        name: entry.name ?? entry.id,
        command: entry.command,
        args: entry.args ?? [],
        enabled: entry.enabled !== false,
        envKeys: Object.keys(entry.env ?? {}),
      };
    },
  };
}
