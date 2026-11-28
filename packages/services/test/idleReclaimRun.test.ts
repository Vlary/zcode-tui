// 空闲 agent runtime 回收的编排单测（runIdleReclaim）。
// 修复回归：release probe 曾以业务请求语义发出，CLI 回包触发 onPendingRequestsDrained
// 把静默期刷新到 now，复查必然 recent-activity，回收不可达。这里用 mock 依赖锁定编排
// 竞态（快照比较 / 同步复查 / dispose 前零 await），并用真实 ZCodeProtocolClient + 假
// transport 验证 observation 请求结算后不触发 drain、业务请求会触发。
import { describe, expect, it, vi } from "vitest";
import {
  runIdleReclaim,
  requestIdleReclaimProbe,
  type ZCodeAgentIdleReclaimDeps,
  type ZCodeSessionReleaseUnderDirectoryResult,
} from "../src/zcode-agent/zcodeAgentService.js";
import { ZCodeProtocolClient } from "../src/zcode-agent/zcodeProtocolClient.js";
import { zcodeProtocolMethods, type ZCodeProtocolMessage } from "@zcode/shared";
import type { Event, IDisposable } from "@zcode/rpc";

function createIdleDeps() {
  const client = { marker: "zcode-protocol-client" } as unknown as ZCodeProtocolClient;
  const deps: ZCodeAgentIdleReclaimDeps = {
    runtimeKey: "k:42",
    getClient: vi.fn(() => client),
    readBlocker: vi.fn(() => null),
    getLastOperationAt: vi.fn(() => 1_000),
    probe: vi.fn(async () => ({ released: ["s1"], busy: [] })),
    dispose: vi.fn(async () => undefined),
  };
  return { client, deps };
}

describe("runIdleReclaim", () => {
  it("probe 成功不忙、时间戳不变、两次 readBlocker 均放行 → dispose 并返回 reclaimed", async () => {
    const { deps } = createIdleDeps();
    const result = await runIdleReclaim(deps);
    expect(result).toEqual({ outcome: "reclaimed", runtimeKey: "k:42", releasedSessions: 1 });
    expect(deps.getClient).toHaveBeenCalledTimes(1);
    expect(deps.readBlocker).toHaveBeenCalledTimes(2);
    expect(deps.getLastOperationAt).toHaveBeenCalledTimes(2);
    expect(deps.probe).toHaveBeenCalledTimes(1);
    expect(deps.dispose).toHaveBeenCalledTimes(1);
  });

  it("probe 期间 lastOperationAt 被刷新（drain 回调竞态）→ busy/recent-activity，不 dispose", async () => {
    const { deps } = createIdleDeps();
    // 复现本次 bug 的时序：probe 前后各取一次，第二次读到 drain 回调写入的 now。
    const values = [1_000, Date.now()];
    deps.getLastOperationAt = vi.fn(() => values.shift() ?? Date.now());
    const result = await runIdleReclaim(deps);
    expect(result).toEqual({ outcome: "busy", runtimeKey: "k:42", reason: "recent-activity" });
    expect(deps.probe).toHaveBeenCalledTimes(1);
    expect(deps.dispose).not.toHaveBeenCalled();
  });

  it("首次 readBlocker 命中 → 不发 probe、不 dispose", async () => {
    const { deps } = createIdleDeps();
    deps.readBlocker = vi.fn(() => "in-flight-request");
    const result = await runIdleReclaim(deps);
    expect(result).toEqual({ outcome: "busy", runtimeKey: "k:42", reason: "in-flight-request" });
    expect(deps.probe).not.toHaveBeenCalled();
    expect(deps.getLastOperationAt).not.toHaveBeenCalled();
    expect(deps.dispose).not.toHaveBeenCalled();
  });

  it("probe 返回 busy 非空 → busy/cli-busy，不 dispose", async () => {
    const { deps } = createIdleDeps();
    deps.probe = vi.fn(async () => ({ released: [], busy: ["s1"] }));
    const result = await runIdleReclaim(deps);
    expect(result).toEqual({ outcome: "busy", runtimeKey: "k:42", reason: "cli-busy" });
    expect(deps.dispose).not.toHaveBeenCalled();
  });

  it("probe 抛错 → busy/probe-failed，不 dispose", async () => {
    const { deps } = createIdleDeps();
    deps.probe = vi.fn(async () => {
      throw new Error("timeout");
    });
    const result = await runIdleReclaim(deps);
    expect(result).toEqual({ outcome: "busy", runtimeKey: "k:42", reason: "probe-failed" });
    expect(deps.dispose).not.toHaveBeenCalled();
  });

  it("复查（第二次 readBlocker）命中 → 以该原因 busy，不 dispose", async () => {
    const { deps } = createIdleDeps();
    let readBlockerCalls = 0;
    deps.readBlocker = vi.fn(() => {
      readBlockerCalls += 1;
      return readBlockerCalls === 2 ? "subscriber" : null;
    });
    const result = await runIdleReclaim(deps);
    expect(result).toEqual({ outcome: "busy", runtimeKey: "k:42", reason: "subscriber" });
    expect(deps.probe).toHaveBeenCalledTimes(1);
    expect(deps.dispose).not.toHaveBeenCalled();
  });

  it("getClient 返回 undefined → unavailable，不触碰其它依赖", async () => {
    const { deps } = createIdleDeps();
    deps.getClient = vi.fn(() => undefined);
    const result = await runIdleReclaim(deps);
    expect(result).toEqual({ outcome: "unavailable", runtimeKey: "k:42" });
    expect(deps.readBlocker).not.toHaveBeenCalled();
    expect(deps.probe).not.toHaveBeenCalled();
    expect(deps.dispose).not.toHaveBeenCalled();
  });

  it("并发语义：probe 的 promise 结算之前 dispose 不被调用", async () => {
    const { deps } = createIdleDeps();
    let releaseProbe: (() => void) | undefined;
    deps.probe = vi.fn(
      () =>
        new Promise<ZCodeSessionReleaseUnderDirectoryResult>((resolve) => {
          releaseProbe = () => resolve({ released: ["s1"], busy: [] });
        }),
    );
    const pending = runIdleReclaim(deps);
    expect(deps.probe).toHaveBeenCalledTimes(1);
    expect(deps.dispose).not.toHaveBeenCalled();
    releaseProbe?.();
    const result = await pending;
    expect(result).toEqual({ outcome: "reclaimed", runtimeKey: "k:42", releasedSessions: 1 });
    expect(deps.dispose).toHaveBeenCalledTimes(1);
  });
});

// ZCodeProtocolClient 的 pending 登记语义：观测请求不参与业务空闲续期（drain 只在
// 业务请求归零时触发）。这正是 probe 必须带 lifecycle: "observation" 的协议层原因。
function createFakeTransport() {
  const messageListeners: Array<(message: ZCodeProtocolMessage) => void> = [];
  const closeListeners: Array<(event: unknown) => void> = [];
  const sent: ZCodeProtocolMessage[] = [];
  const noopDisposable: IDisposable = { dispose: () => undefined };
  return {
    kind: "memory" as const,
    onMessage: ((listener) => {
      messageListeners.push(listener);
      return noopDisposable;
    }) as Event<ZCodeProtocolMessage>,
    onClose: ((listener) => {
      closeListeners.push(listener);
      return noopDisposable;
    }) as Event<unknown>,
    send: async (message: ZCodeProtocolMessage) => {
      sent.push(message);
    },
    dispose: () => undefined,
    deliver(message: ZCodeProtocolMessage) {
      for (const listener of messageListeners) listener(message);
    },
    sent,
  };
}

describe("ZCodeProtocolClient observation lifecycle", () => {
  it("观测请求（lifecycle: observation）结算后不触发 onPendingRequestsDrained", async () => {
    const transport = createFakeTransport();
    const client = new ZCodeProtocolClient(transport);
    let drained = 0;
    client.onPendingRequestsDrained(() => {
      drained += 1;
    });
    const promise = client.request(
      zcodeProtocolMethods.sessionReleaseUnderDirectory,
      { directory: "/" },
      undefined,
      { lifecycle: "observation" },
    );
    await vi.waitFor(() => expect(transport.sent.length).toBe(1));
    // in-flight 时观测请求不计入业务计数。
    expect(client.pendingOperationRequestCount).toBe(0);
    const id = (transport.sent[0] as { id: number }).id;
    transport.deliver({ id, result: {} });
    await promise;
    expect(drained).toBe(0);
    client.dispose();
  });

  it("业务请求（默认 lifecycle）结算后触发 onPendingRequestsDrained", async () => {
    const transport = createFakeTransport();
    const client = new ZCodeProtocolClient(transport);
    let drained = 0;
    client.onPendingRequestsDrained(() => {
      drained += 1;
    });
    const promise = client.request(zcodeProtocolMethods.sessionReleaseUnderDirectory, {
      directory: "/",
    });
    await vi.waitFor(() => expect(transport.sent.length).toBe(1));
    expect(client.pendingOperationRequestCount).toBe(1);
    const id = (transport.sent[0] as { id: number }).id;
    transport.deliver({ id, result: {} });
    await promise;
    expect(drained).toBe(1);
    client.dispose();
  });
});

// tryReclaim 里那行真实的 probe 请求（requestIdleReclaimProbe）：锁定方法名、参数与
// 观测语义。request 的 options 不透传给 transport，无法直接断言 lifecycle 字段，这里靠
// 「in-flight 不计业务数 + 结算不触发 drain」间接锁定——漏掉 lifecycle: "observation"
// 时 pendingOperationRequestCount 与 drained 都会变成 1，用例即失败。
describe("requestIdleReclaimProbe", () => {
  it('真实客户端发出 session/releaseUnderDirectory { directory: "/" }，结算不触发 drain', async () => {
    const transport = createFakeTransport();
    const client = new ZCodeProtocolClient(transport);
    let drained = 0;
    client.onPendingRequestsDrained(() => {
      drained += 1;
    });
    const promise = requestIdleReclaimProbe(client);
    await vi.waitFor(() => expect(transport.sent.length).toBe(1));
    const sent = transport.sent[0] as { id: number; method: string; params: unknown };
    expect(sent.method).toBe(zcodeProtocolMethods.sessionReleaseUnderDirectory);
    expect(sent.method).toBe("session/releaseUnderDirectory");
    expect(sent.params).toEqual({ directory: "/" });
    // in-flight 时观测请求不计入业务计数。
    expect(client.pendingOperationRequestCount).toBe(0);
    transport.deliver({ id: sent.id, result: { released: [], busy: [] } });
    const result = await promise;
    // 真实 schema（zcodeSessionReleaseUnderDirectoryResult）经 requestIdleReclaimProbe 解析。
    expect(result).toEqual({ released: [], busy: [] });
    expect(client.pendingOperationRequestCount).toBe(0);
    expect(drained).toBe(0);
    client.dispose();
  });
});
