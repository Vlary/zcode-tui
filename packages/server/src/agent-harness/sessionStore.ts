/**
 * harness 会话的 JSONL 持久化与重放。
 *
 * 文件格式（`<sessionId>.jsonl`）：首行 `{ type: "meta", ... }`，其后每行
 * `{ type: "delta", delta }`（V4 delta 原样）；renameSession 追加新的 meta 行，
 * readMeta 以最后一条 meta 为准。重放走 projection.importDeltas（内部仍经
 * applyConversationDelta）；损坏行跳过继续重放（停在损坏点会让之后全部历史
 * 永久读不回），不让整个文件变不可用。首行不是 meta 的文件视为损坏，整体忽略。
 *
 * dir 由调用方注入（测试用临时目录，生产目录由后续阶段的 facade 决定）。
 * sessionId 在进路径前先过白名单（含 Windows 保留名拒绝），防路径穿越。
 * 对外 sessionId 由运行时生成（D1）；meta.acpSessionId 只是数据，永不进路径。
 *
 * list 容错（审查修复 M2）：白名单外的杂散 `.jsonl` 与内容损坏的文件逐个跳过并记
 * 日志——一个坏文件绝不能让池级归属索引预热整体失败（全部冷会话失联）；只有
 * 「目录不可读」这类整体性错误才上抛。权限（审查修复 S2）：目录 0700、新文件
 * 0600（会话文件是完整对话内容，与配置文件的 0600/0700 同口径；已存在文件不改）。
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ConversationDelta } from "@zcode/shared/zcode-protocol-v4";
import type { HarnessSessionProjection } from "./sessionProjection.js";

// 日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（审查修复 S3），内层透传。
/** 会话目录/文件权限（审查修复 S2）：会话文件是完整对话内容，收紧到 0700/0600。 */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** sessionId 白名单：只允许字母数字下划线连字符，1..128 位。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
/** Windows 保留设备名（不区分大小写）；跨平台部署面的路径卫生。 */
const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

export interface HarnessSessionMeta {
  type: "meta";
  sessionId: string;
  harnessId: string;
  harnessName: string;
  cwd: string;
  createdAt: number;
  title: string;
  titleSource: string;
  /** harness 侧会话 ID（D1：只作为数据持久化，永不参与路径或对外身份）。 */
  acpSessionId?: string;
  modes?: unknown;
  configOptions?: unknown;
  model?: string;
}

/** sessionId 白名单校验（pattern + Windows 保留名），供 runtime 复用。 */
export function isValidHarnessSessionId(sessionId: string): boolean {
  if (!SESSION_ID_PATTERN.test(sessionId)) return false;
  if (WINDOWS_RESERVED_NAMES.has(sessionId.toUpperCase())) return false;
  return true;
}

interface StoredMetaLine extends HarnessSessionMeta {
  type: "meta";
}

interface StoredDeltaLine {
  type: "delta";
  delta: ConversationDelta;
}

type StoredLine = StoredMetaLine | StoredDeltaLine;

function isStoredMeta(line: unknown): line is StoredMetaLine {
  return typeof line === "object" && line !== null && (line as { type?: unknown }).type === "meta";
}

function isStoredDelta(line: unknown): line is StoredDeltaLine {
  return (
    typeof line === "object" &&
    line !== null &&
    (line as { type?: unknown }).type === "delta" &&
    typeof (line as { delta?: unknown }).delta === "object" &&
    (line as { delta?: unknown }).delta !== null
  );
}

export interface HarnessSessionStoreDeps {
  dir: string;
  log?(message: string): void;
}

export interface HarnessSessionStore {
  /** 新会话首行 meta（文件已存在时跳过，保持首行不变）。 */
  create(meta: HarnessSessionMeta): Promise<void>;
  /** 追加 meta 行（renameSession 等；以最后一条 meta 为准）。 */
  appendMeta(meta: HarnessSessionMeta): Promise<void>;
  /** 追加 delta 行（串行化写入，单会话内部有序）。 */
  append(sessionId: string, deltas: readonly ConversationDelta[]): Promise<void>;
  readMeta(sessionId: string): Promise<HarnessSessionMeta | undefined>;
  /**
   * 重放到 projection；返回读到的 meta（文件不存在 / 损坏时 undefined）与文件
   * mtime（冷恢复时作为「最近一次提交时间」——delta 追加即改 mtime）。
   */
  replay(
    sessionId: string,
    projection: HarnessSessionProjection,
  ): Promise<{
    meta: HarnessSessionMeta | undefined;
    replayedDeltas: number;
    mtimeMs: number | undefined;
  }>;
  /** 持久化文件字节数（批量删除预览的尺寸展示）；文件不存在时 undefined。 */
  statBytes(sessionId: string): Promise<number | undefined>;
  /** 全部 meta，按 createdAt 倒序。 */
  list(): Promise<Array<HarnessSessionMeta>>;
  /** 删除持久化文件（进该会话的写链，不与在途 append 交错）。 */
  delete(sessionId: string): Promise<void>;
}

export function createHarnessSessionStore(deps: HarnessSessionStoreDeps): HarnessSessionStore {
  const log = (message: string): void => deps.log?.(message);
  const dir = deps.dir;
  // 单会话写链：串行化 append，保证行序；上一个写入失败不阻断后续写入。
  const writeChains = new Map<string, Promise<void>>();

  function validateSessionId(sessionId: string): void {
    if (!isValidHarnessSessionId(sessionId)) {
      throw new Error(`invalid sessionId rejected: ${JSON.stringify(sessionId.slice(0, 8))}`);
    }
  }

  function filePath(sessionId: string): string {
    validateSessionId(sessionId);
    return path.join(dir, `${sessionId}.jsonl`);
  }

  function enqueue(sessionId: string, task: () => Promise<void>): Promise<void> {
    const previous = writeChains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(task, task);
    writeChains.set(
      sessionId,
      next.catch(() => undefined),
    );
    return next;
  }

  async function appendLines(sessionId: string, lines: Array<StoredLine>): Promise<void> {
    const text = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
    await enqueue(sessionId, async () => {
      await mkdir(dir, { recursive: true, mode: DIR_MODE });
      // mode 只作用于新建文件（已存在文件不改，S2）；追加写与配置文件同口径 0600。
      await writeFile(filePath(sessionId), text, {
        encoding: "utf8",
        flag: "a",
        mode: FILE_MODE,
      });
    });
  }

  /**
   * 读出全部合法行与文件 mtime；损坏行 log 后**跳过继续**（停在损坏点会让之后
   * 全部历史永久读不回）。首行不是 meta 视为整文件损坏（返回空 + 日志）。
   */
  async function parseLines(
    sessionId: string,
  ): Promise<{ lines: Array<StoredLine>; mtimeMs: number | undefined }> {
    validateSessionId(sessionId);
    let raw: string;
    let mtimeMs: number | undefined;
    try {
      raw = await readFile(filePath(sessionId), "utf8");
      mtimeMs = (await stat(filePath(sessionId))).mtimeMs;
    } catch {
      return { lines: [], mtimeMs: undefined };
    }
    const result: Array<StoredLine> = [];
    const rawLines = raw.split("\n").filter((line) => line !== "");
    for (let index = 0; index < rawLines.length; index += 1) {
      const rawLine: string | undefined = rawLines[index];
      if (rawLine === undefined) continue;
      let line: unknown;
      try {
        line = JSON.parse(rawLine);
      } catch {
        log(`corrupt JSON line at ${sessionId}.jsonl:${index + 1}; skipping`);
        continue;
      }
      if (!isStoredMeta(line) && !isStoredDelta(line)) {
        log(`unexpected line type at ${sessionId}.jsonl:${index + 1}; skipping`);
        continue;
      }
      // 首行必须是 meta：否则这是一个我们无法建立身份的文件（整体损坏）。
      if (index === 0 && !isStoredMeta(line)) {
        log(`${sessionId}.jsonl has no meta first line; treating the file as corrupt`);
        return { lines: [], mtimeMs: undefined };
      }
      result.push(line);
    }
    return { lines: result, mtimeMs };
  }

  /** readMeta 的闭包实现（list 复用；对象字面量方法不依赖 this）。 */
  async function readMetaInternal(sessionId: string): Promise<HarnessSessionMeta | undefined> {
    const { lines } = await parseLines(sessionId);
    let meta: StoredMetaLine | undefined;
    for (const line of lines) {
      if (isStoredMeta(line)) meta = line;
    }
    return meta;
  }

  return {
    async create(meta: HarnessSessionMeta): Promise<void> {
      validateSessionId(meta.sessionId);
      await mkdir(dir, { recursive: true, mode: DIR_MODE });
      // create 幂等：已有文件保持不动（重放/追加继续用旧文件）。
      try {
        await readFile(filePath(meta.sessionId), "utf8");
        return;
      } catch {
        // 文件不存在 → 落首行。
      }
      await appendLines(meta.sessionId, [meta]);
    },
    async appendMeta(meta: HarnessSessionMeta): Promise<void> {
      await appendLines(meta.sessionId, [meta]);
    },
    async append(sessionId: string, deltas: readonly ConversationDelta[]): Promise<void> {
      // 空数组也不放过非法 sessionId（防路径穿越的校验在一切 IO 之前）。
      validateSessionId(sessionId);
      if (deltas.length === 0) return;
      await appendLines(
        sessionId,
        deltas.map((delta) => ({ type: "delta" as const, delta })),
      );
    },
    readMeta: readMetaInternal,
    async replay(
      sessionId,
      projection,
    ): Promise<{
      meta: HarnessSessionMeta | undefined;
      replayedDeltas: number;
      mtimeMs: number | undefined;
    }> {
      validateSessionId(sessionId);
      const { lines, mtimeMs } = await parseLines(sessionId);
      let meta: StoredMetaLine | undefined;
      let replayedDeltas = 0;
      for (const line of lines) {
        if (isStoredMeta(line)) {
          meta = line;
          continue;
        }
        projection.importDeltas([line.delta]);
        replayedDeltas += 1;
      }
      return { meta, replayedDeltas, mtimeMs };
    },
    async list(): Promise<Array<HarnessSessionMeta>> {
      let entries: Array<string>;
      try {
        entries = await readdir(dir);
      } catch (error) {
        // 目录不存在 = 还没有任何会话，是正常的空结果；其它 IO 错误（权限、磁盘）
        // 必须上抛：静默当成空会让冷会话不被识别为 harness，对账时被误标 CLI 孤儿。
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      const metas: Array<HarnessSessionMeta> = [];
      for (const entry of entries) {
        if (!entry.endsWith(".jsonl")) continue;
        // 逐个容错（审查修复 M2）：一个非法文件名（白名单外）或损坏文件只跳过自身
        // 并记日志，绝不让整个目录的会话失联（此前一个杂散 .jsonl 会整体抛错，
        // 池级归属索引预热失败 → 全部冷会话不被识别）。目录级错误仍在上面上抛。
        // 闭包实现：list 不依赖 this（对象字面量被解构/展开后 this 会断）。
        try {
          const meta = await readMetaInternal(entry.slice(0, -".jsonl".length));
          if (meta !== undefined) metas.push(meta);
        } catch (error) {
          log(
            `list: skipping unlistable session file ${JSON.stringify(entry)}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      return metas.sort((a, b) => b.createdAt - a.createdAt);
    },
    async delete(sessionId: string): Promise<void> {
      // 进写链删除：与在途 append 串行，杜绝「删除后又被旧写入重建」。
      await enqueue(sessionId, async () => {
        await rm(filePath(sessionId), { force: true });
      });
    },
    async statBytes(sessionId): Promise<number | undefined> {
      try {
        return (await stat(filePath(sessionId))).size;
      } catch {
        return undefined;
      }
    },
  };
}
