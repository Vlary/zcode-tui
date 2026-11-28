import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZCodeAppServerClient } from "../src/acp/app-server-client.js";
import {
  ALL_SCENARIOS_CAPABILITIES,
  connectBridge,
  type Harness,
} from "./helpers/acp-bridge-harness.js";

// 子进程与 stdout 回调的健壮性（F1 / F6 / F8）：spawn 窗口内 dispose 不泄漏子进程、
// 畸形事件不打崩宿主、进程退出的检测与回收（error/close 单次上报、ENOENT 自愈、
// SIGKILL 升级）。观察夹具用 --pid-file 写 pid（见 fake-app-server.mjs 头部）。
vi.setConfig({ testTimeout: 25_000, retry: 2 });

// F1 第二形态：spawn 很快、cwd 探测（node:fs/promises 的 stat）很慢。用 statDelay
// 给 stat 包一层延迟（保留原实现），让 dispose 落在 stat 的 await 期间——旧实现的
// disposed 复核在 stat 之前，复核完之后才构造子进程，泄漏。
//
// 延迟从第 statDelay.fromCall 次调用起生效：session/new 的路径是
// 「validateSessionCwd 的 stat（第 1 次）→ spawn → startAppServerClient 的 cwd 探测
// stat（第 2 次）」，把延迟限定在第 2 次才能精确落在 spawn 的探测窗口内（只延迟第
// 1 次的话 dispose 会先于 spawn 的 await，命中的是另一条已修复的路径）。
const { statDelay } = vi.hoisted(() => ({
  statDelay: { ms: 0, fromCall: 1, calls: 0 },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      statDelay.calls += 1;
      if (statDelay.ms > 0 && statDelay.calls >= statDelay.fromCall) {
        await new Promise((resolve) => setTimeout(resolve, statDelay.ms));
      }
      return actual.stat(...args);
    },
  };
});

/** 每个用例一个临时目录（pid 文件落点），用例结束删除。 */
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zcode-acp-proc-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** 轮询直到条件成立（默认 3s）。 */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("acp bridge: spawn 窗口内 dispose 不泄漏子进程（F1）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("spawn 延迟期间 dispose：不构造子进程、在途 session/new 以 disposed 错误结束", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "app-server.pid");
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      // 让 spawnAppServer 变成 600ms 的异步等待（WS 宿主解析 env 的形态）。
      spawnDelayMs: 600,
      extraArgs: ["--pid-file", pidFile],
    });
    const newSession = harness.newSessionPromise.catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 150));
    // 等待期间客户端断开：dispose 此刻扑空（ctx.server 尚未赋值）。
    harness.bridge.dispose();
    const result = await newSession;
    expect((result as { code?: number }).code).toBe(-32603);
    expect((result as { message?: string }).message).toContain(
      "bridge disposed while starting app-server",
    );
    // 等过 spawn 延迟：子进程从未启动 → pid 文件从未被写入。
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(existsSync(pidFile)).toBe(false);
    // spawnAppServer 确实被调用过一次（证明是「启动窗口内」而非未触发 spawn）。
    expect(harness.spawnCalls.count).toBe(1);
  });

  it("spawn 快、cwd 探测（stat）慢：stat 等待期间 dispose 也不泄漏子进程", async () => {
    // F1 的第二形态：disposed 复核若停在 stat 之前（旧实现），复核通过后 stat
    // 才返回 → 子进程照常构造、无人回收。修复把复核移到最后一个 await 之后。
    // session/new 的第 2 次 stat 是 spawn 的 cwd 探测（第 1 次是 cwd 校验）。
    const dir = tempDir();
    const pidFile = join(dir, "app-server.pid");
    statDelay.ms = 400;
    statDelay.fromCall = 2;
    statDelay.calls = 0;
    try {
      harness = connectBridge({
        scenario: "text",
        clientCapabilities: {},
        extraArgs: ["--pid-file", pidFile],
      });
      const newSession = harness.newSessionPromise.catch((error: unknown) => error);
      // 等过 cwd 校验（第 1 次 stat）与 spawn，落在**探测**的 400ms 等待窗口内。
      await new Promise((resolve) => setTimeout(resolve, 200));
      harness.bridge.dispose();
      const result = await newSession;
      expect((result as { code?: number }).code).toBe(-32603);
      expect((result as { message?: string }).message).toContain(
        "bridge disposed while starting app-server",
      );
      // 过了探测延迟 + 子进程启动窗口：pid 文件必须不存在（从未构造）；若被构造，
      // 等待其进程消失（构造后再复核那一层兜底）。
      await new Promise((resolve) => setTimeout(resolve, 1200));
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        let gone = false;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              gone = true;
              break;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(gone).toBe(true);
      }
    } finally {
      statDelay.ms = 0;
    }
  });
});

describe("acp bridge: 畸形事件不打崩宿主（F6）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("session/event 的 params 为 null / {}：回调总闸吞掉并记日志，回合照常结算", async () => {
    const logs: string[] = [];
    harness = connectBridge({
      scenario: "malformed-event",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      onLog: (message) => logs.push(message),
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.prompt(sessionId, "go");
    expect(result).toEqual({ stopReason: "end_turn" });
    // 正常回合的正文照样送达（畸形事件既没打崩进程也没毒化后续事件）。
    const texts = harness.updates
      .filter(
        (update) =>
          (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
      )
      .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "");
    // 回合在 50ms 后发出（让 R4c 的错误应答先落盘）：正文是畸形请求应答的 JSON。
    expect(texts.some((text) => text.includes(`"tag":"malformed-reply"`))).toBe(true);
    // 日志只由**第二层**（反向请求回调）产生：interaction/requestPermission 的
    // params 为 null 会在处理器内部抛 TypeError，由 consume 的总闸吞掉并报告。
    // 通知侧的两条由 forwardNotification 的对象守卫在入口拦下，不经过总闸。
    expect(
      logs.some((message) =>
        message.includes("app-server request callback failed (interaction/requestPermission)"),
      ),
    ).toBe(true);
  });

  it("畸形反向请求：app-server 收到 -32603 错误响应（不只是吞掉），回合照常（R4c）", async () => {
    harness = connectBridge({
      scenario: "malformed-event",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    expect(await harness.prompt(sessionId, "go")).toEqual({ stopReason: "end_turn" });
    // 夹具把桥的应答记进 answers 并经 text_delta 回传：R4c 之前这里没有条目——
    // 只吞不答会让 app-server 按 1s 起的间隔持续重发同一业务请求。
    const replyText = harness.updates
      .filter(
        (update) =>
          (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
      )
      .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "")
      .find((text) => text.includes(`"tag":"malformed-reply"`));
    expect(replyText).toBeDefined();
    const reply = JSON.parse(replyText!) as {
      reply?: { error?: { code?: number; message?: string } };
    };
    expect(reply.reply?.error?.code).toBe(-32603);
    expect(reply.reply?.error?.message).toContain("request handler failed");
  });
});

describe("acp bridge: 子进程退出检测（F8a 观察）", () => {
  it("error 事件当刻即上报 onExit（不等 close），且整体恰好一次", async () => {
    const events: string[] = [];
    let onExitCount = 0;
    const client = new ZCodeAppServerClient(
      process.execPath,
      ["-e", ""],
      "/nonexistent-dir-for-test/zcode",
      {
        onNotification: () => {},
        onServerRequest: () => {},
        onExit: () => {
          onExitCount += 1;
          events.push(`onexit:${onExitCount}`);
        },
      },
    );
    // 内部监听器先于本监听器注册：修复后 error 触发时 onExit 已经上报过（F8a 的
    // 「error 也触发 onExit」）；修复前 error 只 failAll，onExit 仍为 0。
    let onExitCountAtError = -1;
    client.process.on("error", (error: NodeJS.ErrnoException) => {
      onExitCountAtError = onExitCount;
      events.push(`error:${error.code ?? "?"}`);
    });
    await waitFor(() => onExitCount > 0);
    // 留一段时间让可能的后续 close 落地再断言。
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(onExitCountAtError).toBe(1);
    expect(events.filter((entry) => entry.startsWith("onexit:"))).toHaveLength(1);
    // 同一的「error 与 close 都会触发」形态说明单次守卫是必需的：两个事件都在时
    // 仍只上报一次。
    expect(events.some((entry) => entry.startsWith("error:"))).toBe(true);
  });

  it("正常退出的子进程：onExit 也恰好一次（只有 close 的形态）", async () => {
    let onExitCount = 0;
    const client = new ZCodeAppServerClient(process.execPath, ["-e", ""], process.cwd(), {
      onNotification: () => {},
      onServerRequest: () => {},
      onExit: () => {
        onExitCount += 1;
      },
    });
    await waitFor(() => onExitCount > 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(onExitCount).toBe(1);
  });
});

describe("acp bridge: cwd 输入校验（F7）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("session/new 空串 / 相对路径 / 不存在的目录：-32602 且未触发 spawn", async () => {
    harness = connectBridge({ scenario: "text", clientCapabilities: {} });
    await harness.sessionIdPromise;
    const before = harness.spawnCalls.count;
    const cases: Array<[unknown, RegExp]> = [
      ["", /cwd must be an absolute path/],
      ["relative/path", /cwd must be an absolute path/],
      ["/nonexistent-dir-for-test/zcode", /cwd must be an existing directory/],
    ];
    for (const [cwd, expected] of cases) {
      const error = await harness
        .request("session/new", { cwd, mcpServers: [] })
        .catch((caught: unknown) => caught);
      expect((error as { code?: number }).code).toBe(-32602);
      expect((error as { message?: string }).message).toMatch(expected);
    }
    // 校验发生在 spawn 之前：三次非法请求都没有触发新的 spawn。
    expect(harness.spawnCalls.count).toBe(before);
  });

  it("load / resume / list / fork 带不存在的绝对 cwd 仍放行（R2：存在性只对 new）", async () => {
    harness = connectBridge({
      scenario: "session-mgmt",
      clientCapabilities: {},
    });
    const sessionId = await harness.sessionIdPromise;
    const missing = "/nonexistent-dir-for-test/zcode-client-workspace";
    // WS 宿主下 Zed 打开旧线程发的是客户端本地路径、或「查看已删项目的旧线程」：
    // 存在性校验会把这两种正常用法都拒掉，因此 load/resume/list/fork 只校验
    // 「非空 + 绝对路径」。
    const loaded = (await harness.request("session/load", {
      sessionId: "sess_loaded_missing_cwd",
      cwd: missing,
      mcpServers: [],
    })) as { modes?: { currentModeId?: string } };
    expect(loaded.modes?.currentModeId).toBe("build");
    const listed = (await harness.request("session/list", { cwd: missing })) as {
      sessions?: unknown[];
    };
    expect(Array.isArray(listed.sessions)).toBe(true);
    const forked = (await harness.request("session/fork", {
      sessionId,
      cwd: process.cwd(),
    })) as { sessionId?: string };
    expect(typeof forked.sessionId).toBe("string");
  });

  it("session/new 的 cwd 是文件（而非目录）→ 区分出的「不是文件」文案", async () => {
    harness = connectBridge({ scenario: "text", clientCapabilities: {} });
    await harness.sessionIdPromise;
    const before = harness.spawnCalls.count;
    const file = join(tempDir(), "not-a-dir.txt");
    writeFileSync(file, "x");
    const error = await harness
      .request("session/new", { cwd: file, mcpServers: [] })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain(
      `zcode acp: cwd must be a directory, not a file: ${file}`,
    );
    expect(harness.spawnCalls.count).toBe(before);
  });
});

describe("acp bridge: 退出的检测与回收（F8c/d）", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("spawn ENOENT 后同一连接重新 spawn 并成功（死对象被摘掉）", async () => {
    let broken = true;
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      // 第一次返回一个不存在的可执行文件（触发 spawn ENOENT），之后返回正常夹具。
      spawnOverride: () =>
        broken ? { command: "/nonexistent-binary-for-test/zcode", args: [] } : undefined,
    });
    const first = await harness.newSessionPromise.catch((error: unknown) => error);
    expect((first as { code?: number }).code).toBe(-32603);
    broken = false;
    // 死对象已被摘掉：第二次 session/new 重新 spawn 并成功。
    const second = (await harness.request("session/new", {
      cwd: process.cwd(),
      mcpServers: [],
    })) as { sessionId?: string };
    expect(typeof second.sessionId).toBe("string");
    expect(harness.spawnCalls.count).toBe(2);
  });

  it("dispose 对忽略 SIGTERM 的子进程在 7s 内升级为 SIGKILL", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "stubborn.pid");
    harness = connectBridge({
      scenario: "ignore-sigterm",
      clientCapabilities: {},
      extraArgs: ["--pid-file", pidFile],
    });
    await harness.sessionIdPromise;
    await waitFor(() => existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    harness.bridge.dispose();
    // 5s 升级 + 余量：SIGKILL 之后 process.kill(pid, 0) 抛 ESRCH。
    const deadline = Date.now() + 7_000;
    let gone = false;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          gone = true;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(gone).toBe(true);
  });
});
