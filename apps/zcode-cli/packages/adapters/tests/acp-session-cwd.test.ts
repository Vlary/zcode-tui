import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateSessionCwd } from "../src/acp/session-config.js";

// validateSessionCwd 的纯函数单测（F7 / R2）：session/new 传 requireExisting=true
// （非空、绝对、已存在的目录）；load/resume/list/fork 传 false（只校验非空 + 绝对，
// 不查存在性——客户端本地路径与已删项目的旧线程都要能走）。
// 校验是**异步**的（stat 不能阻塞常驻 WS 宿主的事件循环）。
//
// N2：stat 本身还要有上限——失联的硬挂载（NFS/SMB）上它会挂到分钟级。用
// hangStat 把 stat 换成永不返回的 promise，验证 5s 后按 timeout 口径返回。
const { hangStat } = vi.hoisted(() => ({ hangStat: { value: false } }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) => {
      if (hangStat.value) return new Promise<never>(() => {});
      return actual.stat(...args);
    },
  };
});

const tempDirs: string[] = [];
const restoredModes: Array<{ path: string; mode: number }> = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zcode-acp-cwd-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  hangStat.value = false;
  while (restoredModes.length > 0) {
    const entry = restoredModes.pop()!;
    try {
      chmodSync(entry.path, entry.mode);
    } catch {
      // 目录可能已删除（清理顺序无关紧要）。
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("validateSessionCwd（requireExisting）", () => {
  it("缺省（undefined / null）：放行且不带 cwd（调用方回落 process.cwd()）", async () => {
    expect(await validateSessionCwd(undefined, { requireExisting: true })).toEqual({ ok: true });
    expect(await validateSessionCwd(null, { requireExisting: true })).toEqual({ ok: true });
  });

  it("已存在的绝对目录：放行并原样返回", async () => {
    const dir = tempDir();
    expect(await validateSessionCwd(dir, { requireExisting: true })).toEqual({
      ok: true,
      cwd: dir,
    });
    expect(await validateSessionCwd(dir, { requireExisting: false })).toEqual({
      ok: true,
      cwd: dir,
    });
  });

  it("空串与相对路径：必须是绝对路径（-32602 口径）", async () => {
    for (const raw of ["", "relative/path", "./here", "../up"]) {
      for (const requireExisting of [true, false]) {
        const result = await validateSessionCwd(raw, { requireExisting });
        expect(result.ok).toBe(false);
        if (result.ok) continue;
        expect(result.message).toContain("zcode acp: cwd must be an absolute path");
        expect(result.message).toContain(raw);
      }
    }
  });

  it("非字符串：按「必须是绝对路径」拒绝（不静默当缺省）", async () => {
    for (const raw of [42, {}, [], true]) {
      const result = await validateSessionCwd(raw, { requireExisting: true });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.message).toContain("zcode acp: cwd must be an absolute path");
    }
  });

  it("requireExisting=false（load/resume/list/fork）：不存在的绝对路径仍放行", async () => {
    const missing = "/nonexistent-dir-for-test/zcode";
    expect(await validateSessionCwd(missing, { requireExisting: false })).toEqual({
      ok: true,
      cwd: missing,
    });
  });

  it("requireExisting=true：不存在 → ENOENT 口径的「必须是已存在的目录」", async () => {
    const missing = "/nonexistent-dir-for-test/zcode";
    expect(await validateSessionCwd(missing, { requireExisting: true })).toEqual({
      ok: false,
      message: `zcode acp: cwd must be an existing directory: ${missing}`,
    });
  });

  it("requireExisting=true：路径存在但不是目录 → 单独的「不是文件」文案", async () => {
    const dir = tempDir();
    const file = join(dir, "file.txt");
    writeFileSync(file, "x");
    expect(await validateSessionCwd(file, { requireExisting: true })).toEqual({
      ok: false,
      message: `zcode acp: cwd must be a directory, not a file: ${file}`,
    });
    // 中间路径是文件（ENOTDIR）同样归 ENOENT 口径。
    expect(await validateSessionCwd(join(file, "sub"), { requireExisting: true })).toEqual({
      ok: false,
      message: `zcode acp: cwd must be an existing directory: ${join(file, "sub")}`,
    });
  });

  // root 对 chmod 0o000 的父目录也能 stat 子目录（CAP_DAC_OVERRIDE），拿不到
  // EACCES：以 root 运行时跳过（容器的 runc 里可能仍是 uid 0）。
  it.skipIf(process.getuid?.() === 0)(
    "requireExisting=true：EACCES → 「cannot access」并带错误码",
    async () => {
      // vitest 在容器内以非 root（uid 1000）运行：对父目录 chmod 000 后 stat 子目录
      // 必然 EACCES。父目录权限在 afterEach 里恢复（rmSync 需要它）。
      const parent = join(tempDir(), "locked");
      mkdirSync(parent);
      const child = join(parent, "child");
      mkdirSync(child);
      restoredModes.push({ path: parent, mode: 0o755 });
      chmodSync(parent, 0o000);
      const result = await validateSessionCwd(child, { requireExisting: true });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain("zcode acp: cannot access the working directory");
      expect(result.message).toContain(child);
      expect(result.message).toContain("EACCES");
    },
  );

  it("stat 永不返回：5s 后按 timeout 口径返回（不无限挂起会话请求）", async () => {
    // N2：失联的硬挂载上 stat 可能挂到分钟级。这里让 stat 永不 resolve，验证
    // STAT_DIRECTORY_TIMEOUT_MS（5s）后返回「cannot access ... (timeout)」，迟到
    // 的 stat 结果丢弃（用例结束时 hangStat 复位，挂起的 promise 无人等待）。
    hangStat.value = true;
    const started = Date.now();
    const result = await validateSessionCwd("/mnt/unreachable-network-share", {
      requireExisting: true,
    });
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe(
      "zcode acp: cannot access the working directory /mnt/unreachable-network-share (timeout)",
    );
    // 5s 上限：既不能立即返回（说明没等 stat），也不能超过上限太多。
    expect(elapsed).toBeGreaterThanOrEqual(4_900);
    expect(elapsed).toBeLessThan(8_000);
  }, 15_000);
});
