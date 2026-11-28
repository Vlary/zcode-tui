// fork：IZCodeAgentService host-only 方法的 RPC 封堵回归（R2）。
// syncAccountProviderConfigToExternalClient / resolveProviderRuntimeHeadersForExternalClient
// 返回含明文凭据的材料、resolveAgentSpawnEnvForExternalClient 返回含 CUA broker
// socket/authority 与 telemetry 标识的 spawn env——都只允许 Host 进程内调用（ACP 桥
// 装配 / Host 合成鉴权 / spawn 专用）；http.ts 的 scopeAgentServiceForRpc 把它们包成
// 「调用即 reject」的拒绝桩，其余属性透传。本测试锁定：封堵生效、普通方法与属性
// 读取不受影响、Object.keys / in / typeof 行为与原对象一致，且 ProxyChannel.fromService
// 的 call 路径同样被拦。
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProxyChannel } from "@zcode/rpc";

// http.ts 传递 import @zcode/services（paths.ts 缓存 env），必须先设置数据目录。
const guardDataBaseDir = await mkdtemp(join(tmpdir(), "zcode-server-host-only-data-"));
process.env.ZCODE_DATA_BASE_DIR = guardDataBaseDir;

const { HOST_ONLY_AGENT_SERVICE_METHODS, scopeAgentServiceForRpc } = await import("../src/http.js");

/** 模拟 agent service 连接作用域：host-only 方法 + 普通方法 + 数据属性。 */
function fakeAgentService() {
  return {
    syncAccountProviderConfigToExternalClient: async () => {
      throw new Error("must not be reachable");
    },
    resolveProviderRuntimeHeadersForExternalClient: async () => {
      throw new Error("must not be reachable");
    },
    resolveAgentSpawnEnvForExternalClient: async () => {
      throw new Error("must not be reachable");
    },
    getTaskTokenUsage: async () => ({ totalTokens: 7 }),
    workspace: { workspacePath: "/tmp/x" },
  };
}

describe("scopeAgentServiceForRpc（IZCodeAgentService host-only 方法封堵）", () => {
  it("HOST_ONLY_AGENT_SERVICE_METHODS 恰含五个 host-only 方法名", () => {
    expect([...HOST_ONLY_AGENT_SERVICE_METHODS].sort()).toEqual([
      "detachHarness",
      "dispose",
      "resolveAgentSpawnEnvForExternalClient",
      "resolveProviderRuntimeHeadersForExternalClient",
      "syncAccountProviderConfigToExternalClient",
    ]);
  });

  it("host-only 方法调用即 reject（message 带 host-only 说明）", async () => {
    const scoped = scopeAgentServiceForRpc(fakeAgentService());
    for (const method of HOST_ONLY_AGENT_SERVICE_METHODS) {
      await expect(
        (scoped as unknown as Record<string, () => Promise<unknown>>)[method](),
      ).rejects.toThrow(`${method} is host-only and not available over RPC`);
    }
  });

  it("普通方法与属性读取不受影响（this 语义保持）", async () => {
    const scoped = scopeAgentServiceForRpc(fakeAgentService());
    await expect(scoped.getTaskTokenUsage()).resolves.toEqual({ totalTokens: 7 });
    expect(scoped.workspace).toEqual({ workspacePath: "/tmp/x" });
  });

  it("Object.keys / in / typeof 行为与原对象一致", () => {
    const raw = fakeAgentService();
    const scoped = scopeAgentServiceForRpc(raw);
    expect(Object.keys(scoped)).toEqual(Object.keys(raw));
    for (const key of Object.keys(raw)) {
      expect(key in scoped).toBe(true);
      expect(typeof scoped[key as keyof typeof scoped]).toBe(typeof raw[key as keyof typeof raw]);
    }
    // 封堵只换实现不换类型：host-only 方法名在键面上仍存在（typeof 仍是 function）。
    for (const method of HOST_ONLY_AGENT_SERVICE_METHODS) {
      expect(typeof (scoped as Record<string, unknown>)[method]).toBe("function");
    }
  });

  it("经 ProxyChannel.fromService 的 call 路径同样被拦（RPC 真实消费形状）", async () => {
    const raw = fakeAgentService();
    const scoped = scopeAgentServiceForRpc(raw);
    const channel = ProxyChannel.fromService(scoped);
    for (const method of HOST_ONLY_AGENT_SERVICE_METHODS) {
      await expect(channel.call({}, method, [])).rejects.toThrow(
        `${method} is host-only and not available over RPC`,
      );
    }
    // 普通方法在 channel.call 上正常执行（fromService 的 call 按 handler[command]
    // 下标取方法，ProofChannel 读取路径透传不受封堵影响）。
    await expect(channel.call({}, "getTaskTokenUsage", [])).resolves.toEqual({ totalTokens: 7 });
    // fromService 的 for-in 事件枚举不受 Proxy 影响（两个 host-only 方法不是 on*
    // 事件名，事件缓存路径不会误吞它们）；未知方法仍是同步 throw（原生语义不变）。
    expect(() => channel.call({}, "unknownMethod", [])).toThrow("Method not found");
  });
});
