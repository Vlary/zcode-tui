import { afterEach, describe, expect, it, vi } from "vitest";
import { connectBridge, type Harness } from "./helpers/acp-bridge-harness.js";

// fork：spawnAppServer 支持异步返回 + 可选 spawn env（Web server 宿主把 host 的
// resolveSpawnEnv 结果经 AcpSpawnSpec.env 交给桥）。本文件锁定四件事：
// 1) env 传了 → 子进程真的读到注入的占位值（夹具 --probe-env 经 echo 通道回传，
//    只回传测试自设的占位值，不 dump 真实 env）；
// 2) 同步返回、不带 env → 与旧行为一致（stdio 宿主形态）；
// 3) 并发两次 session/new 只 spawn 一次（启动中的 Promise 去重）；
// 4) spawnAppServer reject → session/new 以错误结束、不挂起，下一次能重试。
vi.setConfig({ testTimeout: 15_000, retry: 2 });

/** spawn env 注入观察口用的占位变量名与值（测试自设，非真实环境变量）。 */
const PROBE_ENV_NAME = "ACP_FIXTURE_PROBE_ENV";
const PROBE_ENV_PLACEHOLDER = "acp-spawn-env-placeholder";

/** 轮询取 echo 通道最新一条 { tag: "requests", ... } 回传。 */
async function waitForEcho(
  harness: Harness,
): Promise<{ requests?: Array<Record<string, unknown>>; probeEnv?: { name: string; value?: string } }> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const echoes = harness.updates
      .filter(
        (update) =>
          (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
      )
      .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "");
    const lastEcho = echoes
      .map((text) => {
        try {
          return JSON.parse(text) as {
            tag?: string;
            requests?: Array<Record<string, unknown>>;
            probeEnv?: { name: string; value?: string };
          };
        } catch {
          return undefined;
        }
      })
      .filter((parsed) => parsed?.tag === "requests")
      .at(-1);
    if (lastEcho) return lastEcho;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("fixture request echo not received");
}

describe("acp bridge spawn env (fake app-server)", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("spawnAppServer 返回 env：子进程读到注入的占位值", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      echo: true,
      spawnEnv: { [PROBE_ENV_NAME]: PROBE_ENV_PLACEHOLDER },
      probeEnvName: PROBE_ENV_NAME,
    });
    await harness.sessionIdPromise;
    const echo = await waitForEcho(harness);
    expect(echo.probeEnv).toEqual({ name: PROBE_ENV_NAME, value: PROBE_ENV_PLACEHOLDER });
  });

  it("同步返回、不带 env：行为与旧行为一致（不回传任何 env、会话正常建立）", async () => {
    // 未注入 spawnEnv：spawnAppServer 保持同步返回、spawn spec 无 env 字段，
    // 子进程继承宿主 env（stdio 宿主现状）；夹具也不带 --probe-env。
    harness = connectBridge({ scenario: "text", clientCapabilities: {} });
    expect(typeof (await harness.sessionIdPromise)).toBe("string");
    expect(harness.spawnCalls.count).toBe(1);
    // echo 未开启，无从回传 env；断言 chunk 流干净（与 acp-bridge-host 的基线用例同形）。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      harness.updates.filter(
        (update) =>
          (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
      ),
    ).toHaveLength(0);
  });

  it("并发两次 session/new 只 spawn 一次（启动中的 Promise 去重）", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      // 延迟 spawn 让两个并发请求必然落在同一个启动窗口里；无去重的实现会 spawn 两次。
      spawnDelayMs: 120,
    });
    const [first, second] = await Promise.all([
      harness.request("session/new", { cwd: process.cwd(), mcpServers: [] }),
      harness.request("session/new", { cwd: process.cwd(), mcpServers: [] }),
    ]) as Array<{ sessionId?: string }>;
    expect(typeof first.sessionId).toBe("string");
    expect(typeof second.sessionId).toBe("string");
    expect(harness.spawnCalls.count).toBe(1);
  });

  it("spawnAppServer reject：session/new 以错误结束、不挂起，下一次重试成功", async () => {
    let fail = true;
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      spawnError: () => (fail ? new Error("spawn env resolution exploded") : undefined),
    });
    // 第一次会话请求用 harness 内置的 session/new（initialize 后自动发出、仅此一次），
    // 避免手动再发一份并发请求在失败窗口之后独立 spawn、干扰 spawn 计数断言。
    await expect(
      Promise.race([
        harness.newSessionPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("session/new hung beyond 3s")), 3_000),
        ),
      ]),
    ).rejects.toThrow(/spawn app-server failed/);
    expect(harness.spawnCalls.count).toBe(1);
    // 撤除失败后下一次 session/new 重新 spawn 并成功（失败不残留坏状态）。
    fail = false;
    const second = (await harness.request("session/new", {
      cwd: process.cwd(),
      mcpServers: [],
    })) as { sessionId?: string };
    expect(typeof second.sessionId).toBe("string");
    expect(harness.spawnCalls.count).toBe(2);
  });
});
