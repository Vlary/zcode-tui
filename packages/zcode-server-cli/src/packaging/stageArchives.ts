import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, cp, mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { create as createTar } from "tar";
import type { ServerTarget } from "../runtime/manifest.js";
import { resolveHostTarCommand } from "./tarCommand.js";

const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP_VERSION_NEEDED = 20;
const ZIP_VERSION_MADE_BY_UNIX = (3 << 8) | 30;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_MAX_UINT16 = 0xffff;
const ZIP_MAX_UINT32 = 0xffffffff;

interface ZipEntry {
  entryName: string;
  directory: boolean;
  mode: number;
  mtime: Date;
  sourcePath: string;
}

interface ZipEntryRecord {
  centralHeader: Buffer;
  compressed: Buffer;
  localHeader: Buffer;
}

export async function runPackagingCommand(
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<void> {
  if (command === "tar") {
    const [flag, file, ...paths] = args;
    if (flag !== "-czf" || !file || paths.length === 0) {
      throw new Error("POSIX packaging requires tar -czf <archive> <paths...>");
    }
    // Windows chmod 无法保留 POSIX 执行位；必须在归档中按发行布局写权限，
    // 否则 SSH 上传成功后仍在执行 bootstrap 时以 126 失败。portable 同时排除宿主 xattr。
    await createTar(
      {
        cwd,
        file,
        gzip: true,
        portable: true,
        onWriteEntry(entry) {
          const path = entry.path
            .replaceAll("\\", "/")
            .replace(/^(?:\.\/|zcode-server-[^/]+\/)/u, "");
          const executable =
            path === "bin/zcode" ||
            path === "runtime/node" ||
            /^runtime\/tools\/(?:bfs\/bfs|ripgrep\/rg|ugrep\/ugrep)$/u.test(path) ||
            /^runtime\/node_modules\/node-pty\/prebuilds\/[^/]+\/spawn-helper$/u.test(path);
          if (executable && entry.type === "File" && entry.stat) entry.stat.mode = 0o755;
        },
      },
      paths,
    );
    return;
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    // Bug 原因：Windows runner 的 PATH 可能优先命中 Git Bash GNU tar，且系统没有
    // Info-ZIP；Windows zip 继续使用 System32 bsdtar。
    const useWindowsTarForZip = command === "zip" && process.platform === "win32";
    const resolvedCommand = useWindowsTarForZip ? resolveHostTarCommand() : command;
    const commandArgs = useWindowsTarForZip ? ["-acf", ...args.slice(1)] : [...args];
    const child = spawn(resolvedCommand, commandArgs, {
      cwd,
      stdio: ["ignore", "inherit", "inherit"],
    });
    let settled = false;
    const settle = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (error === undefined) resolvePromise();
      else rejectPromise(error);
    };
    child.once("error", (error) => {
      // 修复原因：容器/精简打包机可能没有安装 Info-ZIP，不能因此让 Windows 目标发布失败；
      // 回退到内置 zip 写入器，保持归档条目、权限与压缩语义。
      if (
        command === "zip" &&
        !useWindowsTarForZip &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        createZipArchive(args, cwd).then(
          () => settle(),
          (fallbackError: unknown) => settle(fallbackError),
        );
        return;
      }
      settle(error);
    });
    child.once("exit", (code) => {
      if (code === 0) settle();
      else
        settle(
          new Error(
            `${resolvedCommand} ${commandArgs.join(" ")} exited with code ${code ?? "null"}`,
          ),
        );
    });
  });
}

async function createZipArchive(args: readonly string[], cwd: string): Promise<void> {
  const flags = args.filter((arg) => /^-[A-Za-z]+$/u.test(arg));
  const positional = args.filter((arg) => !/^-[A-Za-z]+$/u.test(arg));
  const unsupportedFlag = flags
    .join("")
    .slice(1)
    .split("")
    .find((flag) => flag !== "q" && flag !== "r");
  if (unsupportedFlag) {
    throw new Error(`zip fallback does not support -${unsupportedFlag}`);
  }
  const [archivePathArg, ...inputPaths] = positional;
  if (!archivePathArg || inputPaths.length === 0) {
    throw new Error("zip fallback requires <archive> <paths...>");
  }
  const outputPath = resolve(cwd, archivePathArg);
  const entries = await collectZipEntries(cwd, inputPaths, outputPath);
  await writeZipArchive(outputPath, entries);
}

async function collectZipEntries(
  cwd: string,
  inputPaths: readonly string[],
  outputPath: string,
): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];
  const skipPath = resolve(outputPath);

  async function walk(sourcePath: string, entryName: string, isRoot: boolean): Promise<void> {
    if (resolve(sourcePath) === skipPath) return;
    const info = await stat(sourcePath);
    if (info.isDirectory()) {
      if (!isRoot && entryName) {
        entries.push({
          directory: true,
          entryName: `${entryName}/`,
          mode: info.mode,
          mtime: info.mtime,
          sourcePath,
        });
      }
      const children = (await readdir(sourcePath)).sort();
      for (const child of children) {
        await walk(join(sourcePath, child), entryName ? `${entryName}/${child}` : child, false);
      }
      return;
    }
    if (!info.isFile()) {
      throw new Error(`zip fallback does not support non-file entry: ${sourcePath}`);
    }
    entries.push({
      directory: false,
      entryName,
      mode: info.mode,
      mtime: info.mtime,
      sourcePath,
    });
  }

  for (const inputPath of inputPaths) {
    const sourcePath = resolve(cwd, inputPath);
    let entryName = relative(cwd, sourcePath).split(sep).join("/");
    if (entryName === ".") entryName = "";
    await walk(sourcePath, entryName, entryName === "");
  }
  return entries;
}

async function writeZipArchive(outputPath: string, entries: readonly ZipEntry[]): Promise<void> {
  if (entries.length > ZIP_MAX_UINT16) {
    throw new Error(`zip fallback does not support more than ${ZIP_MAX_UINT16} entries`);
  }
  await mkdir(dirname(outputPath), { recursive: true });
  const handle = await open(outputPath, "w");
  try {
    const centralRecords: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
      if (offset > ZIP_MAX_UINT32) {
        throw new Error("zip fallback archive exceeds 4 GiB without ZIP64");
      }
      const record = await buildZipEntryRecord(entry, offset);
      await writeAll(handle, record.localHeader);
      await writeAll(handle, record.compressed);
      offset += record.localHeader.length + record.compressed.length;
      centralRecords.push(record.centralHeader);
    }
    const centralDirectoryOffset = offset;
    for (const record of centralRecords) {
      await writeAll(handle, record);
      offset += record.length;
    }
    const centralDirectorySize = offset - centralDirectoryOffset;
    if (centralDirectoryOffset > ZIP_MAX_UINT32 || centralDirectorySize > ZIP_MAX_UINT32) {
      throw new Error("zip fallback archive exceeds 4 GiB without ZIP64");
    }
    await writeAll(
      handle,
      buildZipEndOfCentralDirectory(
        entries.length,
        centralDirectoryOffset,
        centralDirectorySize,
      ),
    );
  } finally {
    await handle.close();
  }
}

async function buildZipEntryRecord(entry: ZipEntry, localOffset: number): Promise<ZipEntryRecord> {
  const nameBuffer = Buffer.from(entry.entryName, "utf8");
  const flags = nameBuffer.length === entry.entryName.length ? 0 : ZIP_FLAG_UTF8;
  const raw = entry.directory ? Buffer.alloc(0) : await readFile(entry.sourcePath);
  const deflated = raw.length > 0 ? deflateRawSync(raw) : raw;
  const useDeflate = deflated.length < raw.length;
  const compressed = useDeflate ? deflated : raw;
  const method = useDeflate ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORE;
  const checksum = crc32(raw) >>> 0;
  if (raw.length > ZIP_MAX_UINT32 || compressed.length > ZIP_MAX_UINT32) {
    throw new Error(`zip fallback entry exceeds 4 GiB without ZIP64: ${entry.entryName}`);
  }
  const { dosDate, dosTime } = toDosDateTime(entry.mtime);

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIGNATURE, 0);
  localHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
  localHeader.writeUInt16LE(flags, 6);
  localHeader.writeUInt16LE(method, 8);
  localHeader.writeUInt16LE(dosTime, 10);
  localHeader.writeUInt16LE(dosDate, 12);
  localHeader.writeUInt32LE(checksum, 14);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(raw.length, 22);
  localHeader.writeUInt16LE(nameBuffer.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const externalAttributes =
    (((entry.mode & 0xffff) << 16) | (entry.directory ? 0x10 : 0)) >>> 0;
  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(ZIP_CENTRAL_DIRECTORY_SIGNATURE, 0);
  centralHeader.writeUInt16LE(ZIP_VERSION_MADE_BY_UNIX, 4);
  centralHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
  centralHeader.writeUInt16LE(flags, 8);
  centralHeader.writeUInt16LE(method, 10);
  centralHeader.writeUInt16LE(dosTime, 12);
  centralHeader.writeUInt16LE(dosDate, 14);
  centralHeader.writeUInt32LE(checksum, 16);
  centralHeader.writeUInt32LE(compressed.length, 20);
  centralHeader.writeUInt32LE(raw.length, 24);
  centralHeader.writeUInt16LE(nameBuffer.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(externalAttributes, 38);
  centralHeader.writeUInt32LE(localOffset, 42);

  return {
    centralHeader: Buffer.concat([centralHeader, nameBuffer]),
    compressed,
    localHeader: Buffer.concat([localHeader, nameBuffer]),
  };
}

function toDosDateTime(mtime: Date): { dosDate: number; dosTime: number } {
  const year = Math.min(Math.max(mtime.getFullYear(), 1980), 2107);
  const dosDate = ((year - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate();
  const dosTime =
    (mtime.getHours() << 11) | (mtime.getMinutes() << 5) | Math.floor(mtime.getSeconds() / 2);
  return { dosDate, dosTime };
}

function buildZipEndOfCentralDirectory(
  entryCount: number,
  centralDirectoryOffset: number,
  centralDirectorySize: number,
): Buffer {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralDirectorySize, 12);
  eocd.writeUInt32LE(centralDirectoryOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return eocd;
}

async function writeAll(handle: FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (bytesWritten === 0) {
      throw new Error("zip fallback write made no progress");
    }
    offset += bytesWritten;
  }
}

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relativePath = entry.name;
    const absolutePath = join(root, relativePath);
    if (entry.isDirectory()) {
      for (const nested of await listFiles(absolutePath)) files.push(join(relativePath, nested));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
  return files.sort();
}

export async function hashPaths(
  root: string,
  paths: readonly string[],
): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for (const relativePath of [...paths].sort()) {
    const absolutePath = join(root, relativePath);
    const pathStat = await stat(absolutePath);
    const files = pathStat.isDirectory()
      ? (await listFiles(absolutePath)).map((file) => join(relativePath, file))
      : [relativePath];
    for (const file of files.sort()) {
      const contents = await readFile(join(root, file));
      hash.update(`${file}\0`);
      hash.update(contents);
      sizeBytes += contents.byteLength;
    }
  }
  return { sha256: hash.digest("hex"), sizeBytes };
}

export async function createComponentArchive(
  releaseDir: string,
  outputDir: string,
  target: ServerTarget,
  id: string,
  paths: readonly string[],
): Promise<{ archivePath: string; sha256: string; sizeBytes: number }> {
  const info = await hashPaths(releaseDir, paths);
  const componentRoot = join(outputDir, ".components", `${id}-${info.sha256.slice(0, 12)}`);
  await rm(componentRoot, { force: true, recursive: true });
  await mkdir(componentRoot, { recursive: true });
  for (const relativePath of paths) {
    const source = join(releaseDir, relativePath);
    try {
      await access(source);
    } catch {
      continue;
    }
    const targetPath = join(componentRoot, relativePath);
    await mkdir(dirname(targetPath), { recursive: true });
    await cp(source, targetPath, { recursive: true, dereference: true });
  }
  const extension = target.startsWith("win32-") ? "zip" : "tar.gz";
  const archivePath = join(outputDir, "components", target, `${id}-${info.sha256}.${extension}`);
  await mkdir(dirname(archivePath), { recursive: true });
  await rm(archivePath, { force: true });
  if (extension === "zip") {
    await runPackagingCommand("zip", ["-qr", archivePath, "."], componentRoot);
  } else {
    await runPackagingCommand("tar", ["-czf", archivePath, "."], componentRoot);
  }
  await rm(componentRoot, { force: true, recursive: true });
  return { archivePath, ...info };
}
