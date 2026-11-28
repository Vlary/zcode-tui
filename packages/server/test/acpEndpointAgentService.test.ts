// fork：createServerAcpEndpoint 的 agentService 装配——两个 agent service 方法存在时
// 桥 deps 注入 prepareAppServer / resolveProviderRuntimeHeaders，缺省不注入；并锁定
// serverAcp 侧四种结果的映射形状。不 spawn 真实进程：createAcpBridgeAgent 被 mock，
// SDK AcpServer 只在 prepareWebSocketUpgrade 时同步调用 createAgent。
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const { createAcpBridgeAgentMock } = vi.hoisted(() => ({
  createAcpBridgeAgentMock: vi.fn(),
}));

// serverAcp 经包入口 import @zcode/adapters/acp（dist 产物路径），mock 同一说明符。
vi.mock("@zcode/adapters/acp", () => ({
  createAcpBridgeAgent: createAcpBridgeAgentMock,
}));

// SDK AcpServer 在 prepareWebSocketUpgrade 时同步 createAgent() 并立即
// agent.connect(stream)（ConnectionState 构造内），serverAcp 包装会读
// connection.closed，mock 返回永不 settle 的 closed 即可。
createAcpBridgeAgentMock.mockImplementation(() => ({
  app: {},
  connect: () => ({ closed: new Promise(() => {}) }),
  dispose: () => {},
}));

import { createServerAcpEndpoint } from "../src/acp/serverAcp.js";

interface BridgeDepsRecord {
  spawnAppServer: (cwd: string) => Promise<{
    command: string;
    args: readonly string[];
    env?: Record<string, string | undefined>;
  }>;
  agentVersion: string;
  log: (message: string) => void;
  prepareAppServer?: (appServer: {
    request(method: string, params: unknown): Promise<unknown>;
  }) => Promise<void>;
  resolveProviderRuntimeHeaders?: (params: unknown) => Promise<unknown>;
}

function fakeAgentService() {
  return {
    syncAccountProviderConfigToExternalClient: vi.fn(async () => {}),
    resolveProviderRuntimeHeadersForExternalClient: vi.fn(async () => ({
      kind: "applied",
      requestAuth: { apiKey: "material-key" },
    })),
    // spawn env 占位值（测试自设字面量）：断言它经 AcpSpawnSpec.env 交付且不进日志。
    resolveAgentSpawnEnvForExternalClient: vi.fn(async (context: { workspacePath?: string }) => {
      return { PLACEHOLDER_SPAWN_ENV: "spawn-env-placeholder", resolvedCwd: context.workspacePath };
    }),
  };
}

/** 最小 WebSocketLike：onWebSocket 只要求 on/off；本测试不收发帧。 */
function fakeSocket() {
  return {
    readyState: 1,
    send: () => {},
    close: () => {},
    on: () => () => {},
    off: () => {},
  };
}

function buildEndpoint(agentService: ReturnType<typeof fakeAgentService> | undefined) {
  return createServerAcpEndpoint({
    // ZCODE_CLI_BUNDLE 指向测试内路径：bundle 探测必须命中 env 分支才能走到 env 解析。
    env: { ZCODE_SERVER_ACP: "1", ZCODE_CLI_BUNDLE: "/tmp/acp-endpoint-test-bundle.cjs" },
    agentVersion: "test",
    log: () => {},
    ...(agentService ? { agentService } : {}),
  });
}

const createdEndpoints: Array<ReturnType<typeof createServerAcpEndpoint>> = [];
function trackedEndpoint(agentService: ReturnType<typeof fakeAgentService> | undefined) {
  const endpoint = buildEndpoint(agentService);
  createdEndpoints.push(endpoint);
  return endpoint;
}

afterEach(() => {
  createAcpBridgeAgentMock.mockClear();
});
afterAll(async () => {
  for (const endpoint of createdEndpoints.splice(0)) {
    await endpoint.close();
  }
});

describe("createServerAcpEndpoint agentService wiring", () => {
  it("注入 agentService 时桥 deps 带 prepareAppServer / resolveProviderRuntimeHeaders", () => {
    const endpoint = trackedEndpoint(fakeAgentService());
    endpoint.handleWebSocket(fakeSocket());
    expect(createAcpBridgeAgentMock).toHaveBeenCalledTimes(1);
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    expect(typeof deps.prepareAppServer).toBe("function");
    expect(typeof deps.resolveProviderRuntimeHeaders).toBe("function");
  });

  it("未注入 agentService 时桥 deps 不带这两个回调（stdio 语义）", () => {
    const endpoint = trackedEndpoint(undefined);
    endpoint.handleWebSocket(fakeSocket());
    expect(createAcpBridgeAgentMock).toHaveBeenCalledTimes(1);
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    expect(deps.prepareAppServer).toBeUndefined();
    expect(deps.resolveProviderRuntimeHeaders).toBeUndefined();
  });

  it("只注入其中一个方法时两个回调都不注入（成对注入门槛）", () => {
    const agentService = fakeAgentService();
    // 只保留 sync，去掉 resolve：两个回调必须一起缺席（退回 stdio 行为）。
    const syncOnly = {
      syncAccountProviderConfigToExternalClient:
        agentService.syncAccountProviderConfigToExternalClient,
    } as unknown as Parameters<typeof createServerAcpEndpoint>[0]["agentService"];
    const endpoint = trackedEndpoint(syncOnly);
    endpoint.handleWebSocket(fakeSocket());
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    expect(deps.prepareAppServer).toBeUndefined();
    expect(deps.resolveProviderRuntimeHeaders).toBeUndefined();
  });

  it("prepareAppServer 以 app-server client 为 clientKey 调 agent service（reason/refreshRegistry 固定）", async () => {
    const agentService = fakeAgentService();
    const endpoint = trackedEndpoint(agentService);
    endpoint.handleWebSocket(fakeSocket());
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    const appServer = { request: async () => ({}) };
    await deps.prepareAppServer!(appServer);
    expect(agentService.syncAccountProviderConfigToExternalClient).toHaveBeenCalledWith(
      expect.objectContaining({
        clientKey: appServer,
        reason: "acp_session_prepare",
        refreshRegistry: true,
      }),
    );
    // request 通道直连 appServer.request。
    const call = agentService.syncAccountProviderConfigToExternalClient.mock.calls[0]![0] as {
      request: (method: string, params: unknown) => Promise<unknown>;
    };
    await expect(call.request("provider/x", {})).resolves.toEqual({});
  });

  it("resolveProviderRuntimeHeaders 映射：applied/rejected/invalidParams/configNetworkError/networkError", async () => {
    const endpoints: Array<ReturnType<typeof createServerAcpEndpoint>> = [];
    try {
      // 桥调用通道时传入的是 app-server 反向请求的原始 params（本体），形状照
      // zcodeProviderRuntimeHeadersRequestParamsSchema 构造——与 adapters 的
      // acp-bridge-host.test.ts「通道收到 fixture 按 schema 构造的完整 params」同一锚定。
      // 这里必须用同一形状调用：两侧各自按自己的假设传参时，单测全绿而真实对接失败
      // （现网实测：service 收到 undefined → "expected object, received undefined"）。
      const rawRuntimeHeadersParams = {
        requestId: "rh-1",
        sessionId: "sess_contract",
        turnId: "t1",
        workspace: { workspacePath: "/tmp/fake", workspaceKey: "fake" },
        modelSelection: { providerId: "prov", modelId: "m1" },
        providerId: "prov",
        accountAccess: {
          type: "zhipu-account",
          accountType: "zai",
          mode: "start-plan",
          entitled: true,
        },
        reason: "model-request",
      };
      for (const [outcome, expected] of [
        [
          { kind: "applied", requestAuth: { apiKey: "material-key" } },
          { ok: true, result: { headersApplied: true, requestAuth: { apiKey: "material-key" } } },
        ],
        [
          { kind: "rejected", errorMessage: "no material" },
          { ok: false, result: { headersApplied: false, errorMessage: "no material" } },
        ],
        [
          { kind: "invalidParams", message: "bad params" },
          { ok: false, error: { code: -32602, message: "bad params" } },
        ],
        [
          { kind: "configNetworkError", message: "Request verification configuration read failed" },
          {
            ok: false,
            error: { code: -32032, message: "Request verification configuration read failed" },
          },
        ],
        [
          { kind: "networkError", message: "project_token_network_error" },
          { ok: false, error: { code: -32033, message: "project_token_network_error" } },
        ],
      ] as const) {
        const agentService = fakeAgentService();
        agentService.resolveProviderRuntimeHeadersForExternalClient.mockResolvedValue(outcome);
        const endpoint = trackedEndpoint(agentService);
        endpoints.push(endpoint);
        endpoint.handleWebSocket(fakeSocket());
        const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
        await expect(deps.resolveProviderRuntimeHeaders!(rawRuntimeHeadersParams)).resolves.toEqual(
          expected,
        );
        // 形状契约：service 方法恒收到 `{ request: <原始 params 本体> }`。
        expect(agentService.resolveProviderRuntimeHeadersForExternalClient).toHaveBeenCalledWith({
          request: rawRuntimeHeadersParams,
        });
      }
    } finally {
      // 每个端点都必须 close：端点持有桥实例表，泄漏会让 afterAll 断言失真。
      for (const endpoint of endpoints.splice(0)) {
        await endpoint.close();
      }
    }
  });
});

describe("createServerAcpEndpoint spawnAppServer env 装配", () => {
  afterEach(() => {
    createAcpBridgeAgentMock.mockClear();
  });

  it("注入 agentService：spawnAppServer 返回 Promise 且结果带 env，context 只带 workspacePath", async () => {
    const logs: string[] = [];
    const endpoint = createServerAcpEndpoint({
      // ZCODE_CLI_BUNDLE 指向测试内路径：bundle 探测必须命中 env 分支才能走到 env 解析。
      env: { ZCODE_SERVER_ACP: "1", ZCODE_CLI_BUNDLE: "/tmp/acp-endpoint-test-bundle.cjs" },
      agentVersion: "test",
      log: (message) => logs.push(message),
      agentService: fakeAgentService(),
    });
    createdEndpoints.push(endpoint);
    endpoint.handleWebSocket(fakeSocket());
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    const spec = await deps.spawnAppServer("/tmp/ws");
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toEqual([expect.any(String), "app-server"]);
    // env 是宿主组装的完整 childEnv：sanitize(process.env) 基底 + ZCODE_RUNTIME_ENV
    // + resolveSpawnEnv 结果覆盖；用 toMatchObject 锁定占位键与注入键。
    expect(spec.env).toMatchObject({
      PLACEHOLDER_SPAWN_ENV: "spawn-env-placeholder",
      resolvedCwd: "/tmp/ws",
      ZCODE_RUNTIME_ENV: expect.any(String),
    });
    // 占位 env 值不得出现在任何日志里。
    for (const line of logs) {
      expect(line).not.toContain("spawn-env-placeholder");
    }
  });

  it("spawnAppServer 以 { workspacePath: cwd } 调 resolveAgentSpawnEnvForExternalClient", async () => {
    const agentService = fakeAgentService();
    const endpoint = createServerAcpEndpoint({
      // ZCODE_CLI_BUNDLE 指向测试内路径：bundle 探测必须命中 env 分支才能走到 env 解析。
      env: { ZCODE_SERVER_ACP: "1", ZCODE_CLI_BUNDLE: "/tmp/acp-endpoint-test-bundle.cjs" },
      agentVersion: "test",
      log: () => {},
      agentService,
    });
    createdEndpoints.push(endpoint);
    endpoint.handleWebSocket(fakeSocket());
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    await deps.spawnAppServer("/tmp/another-ws");
    expect(agentService.resolveAgentSpawnEnvForExternalClient).toHaveBeenCalledWith({
      workspacePath: "/tmp/another-ws",
    });
  });

  it("未注入 agentService：spawnAppServer 结果不带 env（stdio 同语义）", async () => {
    const endpoint = createServerAcpEndpoint({
      // ZCODE_CLI_BUNDLE 指向测试内路径：bundle 探测必须命中 env 分支才能走到 env 解析。
      env: { ZCODE_SERVER_ACP: "1", ZCODE_CLI_BUNDLE: "/tmp/acp-endpoint-test-bundle.cjs" },
      agentVersion: "test",
      log: () => {},
    });
    createdEndpoints.push(endpoint);
    endpoint.handleWebSocket(fakeSocket());
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    const spec = await deps.spawnAppServer("/tmp/ws");
    expect(spec.env).toBeUndefined();
    expect(spec.args).toEqual([expect.any(String), "app-server"]);
  });

  it("env 解析抛错：spawnAppServer reject、日志只记 error.message（不含 env 值）", async () => {
    const logs: string[] = [];
    const agentService = fakeAgentService();
    agentService.resolveAgentSpawnEnvForExternalClient.mockRejectedValue(
      new Error("provider registry unavailable"),
    );
    const endpoint = createServerAcpEndpoint({
      // ZCODE_CLI_BUNDLE 指向测试内路径：bundle 探测必须命中 env 分支才能走到 env 解析。
      env: { ZCODE_SERVER_ACP: "1", ZCODE_CLI_BUNDLE: "/tmp/acp-endpoint-test-bundle.cjs" },
      agentVersion: "test",
      log: (message) => logs.push(message),
      agentService,
    });
    createdEndpoints.push(endpoint);
    endpoint.handleWebSocket(fakeSocket());
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    await expect(deps.spawnAppServer("/tmp/ws")).rejects.toThrow(/resolve agent spawn env failed/);
    expect(logs.some((line) => line.includes("provider registry unavailable"))).toBe(true);
  });

  it("agentService 在而 env 方法缺失：spawnAppServer reject（不静默退回无 env）", async () => {
    const agentService = fakeAgentService();
    const withoutEnvResolver = {
      syncAccountProviderConfigToExternalClient:
        agentService.syncAccountProviderConfigToExternalClient,
      resolveProviderRuntimeHeadersForExternalClient:
        agentService.resolveProviderRuntimeHeadersForExternalClient,
    } as unknown as Parameters<typeof createServerAcpEndpoint>[0]["agentService"];
    const endpoint = createServerAcpEndpoint({
      // ZCODE_CLI_BUNDLE 指向测试内路径：bundle 探测必须命中 env 分支才能走到 env 解析。
      env: { ZCODE_SERVER_ACP: "1", ZCODE_CLI_BUNDLE: "/tmp/acp-endpoint-test-bundle.cjs" },
      agentVersion: "test",
      log: () => {},
      agentService: withoutEnvResolver,
    });
    createdEndpoints.push(endpoint);
    endpoint.handleWebSocket(fakeSocket());
    const deps = createAcpBridgeAgentMock.mock.calls.at(-1)![0] as BridgeDepsRecord;
    await expect(deps.spawnAppServer("/tmp/ws")).rejects.toThrow(
      /resolveAgentSpawnEnvForExternalClient is unavailable/,
    );
  });
});
