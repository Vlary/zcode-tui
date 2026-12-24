import { afterEach, describe, expect, it, vi } from "vitest";
import { answerFromChunks, connectBridge, type Harness } from "./helpers/acp-bridge-harness.js";

// Web server 宿主对接集成测试（fake app-server）：prepareAppServer 的探针顺序与
// 容错、interaction/requestProviderRuntimeHeaders 的代答通道（applied/rejected/
// networkError/invalidParams/未注入 -32601/通道 reject -32000）与 requestId 去重。
// fixture 的 runtime-headers 场景按 zcodeProviderRuntimeHeadersRequestParamsSchema
// 构造 params 并在 1s 后重发（bootstrap server.ts 1188-1226），应答经 answers
// 通道以 text_delta 带回。
vi.setConfig({ testTimeout: 15_000, retry: 2 });

/** 通道等待毫秒：覆盖 fixture 1s 重发窗口，验证 requestId 去重。 */
const CHANNEL_DELAY_COVERING_REANNOUNCE_MS = 1_600;

/** fixture answers 通道的回传形状：result 本体或 { error }（fake-app-server.mjs 约定）。 */
interface RelayAnswer {
  headersApplied?: boolean;
  requestAuth?: unknown;
  errorMessage?: string;
  error?: { code: number; message?: string };
}

/** 从 chunk 流提取 runtime headers 反向请求的应答（排除 { tag: "requests" } echo）。 */
function relayAnswer(harness: Harness): RelayAnswer {
  const chunks = harness.updates
    .filter(
      (update) =>
        (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
    )
    .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "");
  const candidates: RelayAnswer[] = [];
  for (const text of chunks) {
    let parsed: RelayAnswer | undefined;
    try {
      parsed = JSON.parse(text) as RelayAnswer;
    } catch {
      continue;
    }
    // 应答形状甄别：headersApplied 本体（applied/rejected）或结构化 error（-32033 等）。
    if (
      parsed &&
      !("tag" in parsed) &&
      (typeof parsed.headersApplied === "boolean" || parsed.error?.code !== undefined)
    ) {
      candidates.push(parsed);
    }
  }
  if (candidates.length === 0) {
    throw new Error("no relay answer received via text_delta");
  }
  return candidates[candidates.length - 1]!;
}

describe("acp bridge host integration (fake app-server)", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("prepareAppServer: 探针先于 session/create，且 create 在探针应答之后才放行", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      echo: true,
      prepareAppServer: (appServer) => appServer.request("host/probe", { from: "host" }),
    });
    await harness.sessionIdPromise;
    // 等 fixture 的 echo（session/subscribe 时把累计请求带回）。
    for (let attempt = 0; attempt < 100; attempt++) {
      const chunks = harness.updates
        .filter(
          (update) =>
            (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
        )
        .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "");
      const echo = chunks
        .map((text) => {
          try {
            return JSON.parse(text) as {
              tag?: string;
              requests?: Array<{ method: string; probeAnswered?: number }>;
            };
          } catch {
            return undefined;
          }
        })
        .find((parsed) => parsed?.tag === "requests" && Array.isArray(parsed.requests));
      if (echo) {
        const methods = echo.requests!.map((record) => record.method);
        const probeIndex = methods.indexOf("host/probe");
        const create = echo.requests!.find((record) => record.method === "session/create")!;
        const createIndex = methods.indexOf("session/create");
        expect(probeIndex).toBeGreaterThanOrEqual(0);
        expect(createIndex).toBeGreaterThan(probeIndex);
        // 探针延迟 200ms 应答（fixture）：create 到达时 probeAnswered 必须已置位，
        // 锁定「桥 await prepareAppServer 完成后才发 session/create」。
        expect(create.probeAnswered).toBe(1);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("fixture request echo not received");
  });

  it("prepareAppServer 抛错只记日志：session/new 仍成功", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      prepareAppServer: async () => {
        throw new Error("prepare exploded");
      },
    });
    const sessionId = await harness.sessionIdPromise;
    expect(typeof sessionId).toBe("string");
  });

  it("未注入 prepareAppServer：行为与现状一致（无探针、new 成功）", async () => {
    harness = connectBridge({ scenario: "text", clientCapabilities: {} });
    const sessionId = await harness.sessionIdPromise;
    expect(typeof sessionId).toBe("string");
    // 无 prepare 回调即无探针：updates 里不可能出现 host/probe 的应答痕迹，
    // 用短轮询确认会话已经建立后断言整个流上没有 agent_message_chunk
    // （fixture 对未知方法才回 -32601；该断言区分「无探针」与「意外发了探针/chunk」）。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      harness.updates.filter(
        (update) =>
          (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
      ),
    ).toHaveLength(0);
  });

  it("prepare 期间 app-server 退出：session/new 在 3 秒内报错而不是永久挂起", async () => {
    // fixture exit-during-prepare 在启动后约 80ms 退出（code 7）；prepare 耗时
    // 200ms——旧实现在 prepare 完成后把 session/create 写入已销毁的 stdin
    // （静默丢弃、pending 永不结算）会一直挂到测试超时；修复后立即 reject。
    harness = connectBridge({
      scenario: "exit-during-prepare",
      clientCapabilities: {},
      prepareAppServer: () => new Promise((resolve) => setTimeout(resolve, 200)),
    });
    await expect(
      Promise.race([
        harness.newSessionPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("session/new hung beyond 3s")), 3_000),
        ),
      ]),
    ).rejects.toThrow(/app-server exited/);
  });

  it("app-server 退出后同一连接 session/new 重新 spawn 并成功（无残留坏状态）", async () => {
    // exit-mid-turn 在 session/send 后退出：先建立会话、触发退出，再验证
    // 同一连接上的第二次 session/new 走全新 spawn 且成功。
    harness = connectBridge({ scenario: "exit-mid-turn", clientCapabilities: {} });
    const firstSessionId = await harness.sessionIdPromise;
    await expect(harness.prompt(firstSessionId, "hi")).rejects.toThrow(/app-server exited/);
    const second = (await harness.request("session/new", {
      cwd: process.cwd(),
      mcpServers: [],
    })) as { sessionId?: string };
    expect(typeof second.sessionId).toBe("string");
  });

  it("S2 每次会话请求前都跑 prepare：同一连接 new 两次探针两次，均早于各自 create", async () => {
    let prepareCalls = 0;
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      echo: true,
      prepareAppServer: (appServer) => {
        prepareCalls += 1;
        // host/probe 应答后 fixture 的 probeAnsweredCount 才 +1：prepare 内发探针，
        // create 记录的 probeAnswered 值即可证明「prepare 完成早于该 create 放行」。
        return appServer.request("host/probe", { call: prepareCalls });
      },
    });
    const firstSessionId = await harness.sessionIdPromise;
    const second = (await harness.request("session/new", {
      cwd: process.cwd(),
      mcpServers: [],
    })) as { sessionId?: string };
    expect(typeof firstSessionId).toBe("string");
    expect(typeof second.sessionId).toBe("string");
    // 同一连接两次 new：prepare 每次会话请求前都被调用（启动时不再单独同步）。
    expect(prepareCalls).toBe(2);
    // echo 通道带回的请求记录里两次 create 的探针计数分别为 1 和 2，
    // 证明每次 create 都在当次 prepare 完成之后才发出。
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
            return JSON.parse(text) as { tag?: string; requests?: Array<Record<string, unknown>> };
          } catch {
            return undefined;
          }
        })
        .filter((parsed) => parsed?.tag === "requests")
        .at(-1);
      const creates = (lastEcho?.requests ?? []).filter(
        (record) => record.method === "session/create",
      );
      if (creates.length === 2) {
        expect(creates.map((record) => record.probeAnswered)).toEqual([1, 2]);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("fixture request echo not received");
  });

  it("runtime headers applied: app-server 收到 {headersApplied:true,requestAuth}，重发窗口内通道只调一次", async () => {
    let relayCalls = 0;
    let relayParams: unknown;
    harness = connectBridge({
      scenario: "runtime-headers",
      clientCapabilities: {},
      resolveProviderRuntimeHeaders: (params) => {
        relayCalls += 1;
        relayParams ??= params;
        return new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                ok: true,
                result: { headersApplied: true, requestAuth: { apiKey: "material" } },
              }),
            CHANNEL_DELAY_COVERING_REANNOUNCE_MS,
          ),
        );
      },
    });
    const sessionId = await harness.sessionIdPromise;
    const prompt = await harness.prompt(sessionId, "hi");
    expect(prompt).toEqual({ stopReason: "end_turn" });
    // 通道收到 fixture 按 schema 构造的完整 params（原样透传，桥不改写）。
    expect(relayParams).toMatchObject({
      requestId: "rh-1",
      sessionId,
      providerId: "prov",
      reason: "model-request",
    });
    // fixture 在 1s 重发 rh-2（同 requestId 新协议 id）：通道恰被调用一次。
    expect(relayCalls).toBe(1);
    expect(relayAnswer(harness)).toEqual({
      headersApplied: true,
      requestAuth: { apiKey: "material" },
    });
  });

  it("runtime headers rejected: app-server 收到 {headersApplied:false,errorMessage}", async () => {
    harness = connectBridge({
      scenario: "runtime-headers",
      clientCapabilities: {},
      resolveProviderRuntimeHeaders: async () => ({
        ok: false,
        result: { headersApplied: false, errorMessage: "no material" },
      }),
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "hi");
    expect(relayAnswer(harness)).toEqual({
      headersApplied: false,
      errorMessage: "no material",
    });
  });

  it("runtime headers networkError: app-server 收到结构化错误码 -32033", async () => {
    harness = connectBridge({
      scenario: "runtime-headers",
      clientCapabilities: {},
      resolveProviderRuntimeHeaders: async () => ({
        ok: false,
        error: { code: -32033, message: "project_token_network_error" },
      }),
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "hi");
    expect(relayAnswer(harness)).toEqual({
      error: { code: -32033, message: "project_token_network_error" },
    });
  });

  it("runtime headers invalidParams: app-server 收到 -32602", async () => {
    harness = connectBridge({
      scenario: "runtime-headers",
      clientCapabilities: {},
      resolveProviderRuntimeHeaders: async () => ({
        ok: false,
        error: { code: -32602, message: "Invalid provider runtime headers request params" },
      }),
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "hi");
    expect(relayAnswer(harness).error?.code).toBe(-32602);
  });

  it("runtime headers 未注入通道: 维持 stdio 现状 -32601", async () => {
    harness = connectBridge({ scenario: "runtime-headers", clientCapabilities: {} });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "hi");
    const answer = relayAnswer(harness);
    expect(answer.error?.code).toBe(-32601);
    expect(answer.error?.message).toContain("not handled");
  });

  it("runtime headers 通道 reject: 回 -32000 且 message 固定", async () => {
    harness = connectBridge({
      scenario: "runtime-headers",
      clientCapabilities: {},
      resolveProviderRuntimeHeaders: async () => {
        throw new Error("resolver backend down");
      },
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "hi");
    const answer = relayAnswer(harness);
    expect(answer.error?.code).toBe(-32000);
    expect(answer.error?.message).toBe("provider runtime headers relay failed");
  });

  it("runtime headers applied 应答与 permission 链路互不影响（answerFromChunks 回归）", async () => {
    // 回归保护：relayAnswer 的形状甄别不得误吞 permission 场景的决策回传。
    harness = connectBridge({
      scenario: "permission",
      clientCapabilities: { elicitation: { form: {} } },
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "run ls");
    expect(answerFromChunks(harness)).toEqual({ decision: "allow" });
    expect(() => relayAnswer(harness)).toThrow("no relay answer");
  });

  it("prepareAppServer 的 client 对象与桥的连接一一对应（探针与 create 同连接）", async () => {
    const seenServers: Array<{ request(method: string, params: unknown): Promise<unknown> }> = [];
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: {},
      prepareAppServer: (appServer) => {
        seenServers.push(appServer);
        return Promise.resolve();
      },
    });
    await harness.sessionIdPromise;
    // 单连接单 spawn：prepare 只被同一 app-server client 调用一次。
    expect(seenServers).toHaveLength(1);
    expect(typeof seenServers[0]!.request).toBe("function");
  });
});
