import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyProtocolProviderRuntimeHeadersPort,
  applyProtocolProviderRegistry,
  resolveProtocolProviderRegistryOptions,
} from "../src/zcode-protocol-entrypoint.js";
import type { RunZCodeProtocolAgentOptions } from "../src/app/types.js";

const entrypointMocks = vi.hoisted(() => ({
  failFast: true,
  runtimeOverrides: undefined as
    | {
        readonly providerRuntimeHeadersPort?: {
          shouldRefreshBeforeModelRequest(): boolean;
          refreshBeforeModelRequest(): Promise<{ readonly headersApplied: boolean }>;
        };
      }
    | undefined,
  capturedCreateZCodeApp: undefined as
    | ((appOptions?: Record<string, unknown>) => unknown)
    | undefined,
  createAppCalls: [] as Array<Record<string, unknown>>,
  startCalls: [] as Array<{
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly options: unknown;
  }>,
}));

// 入口在 bootstrap 里直接拉起真实 Registry（读 ~/.zcode 与系统凭据库），单测默认互换为
// 「记录第二个参数并立即失败」的桩；接线用例通过 failFast=false 切到最小 runtime 桩。
vi.mock("../src/app/process-provider-registry-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/app/process-provider-registry-runtime.js")>()),
  async startProcessProviderRegistryRuntime(
    env: Readonly<Record<string, string | undefined>>,
    options: unknown,
  ) {
    entrypointMocks.startCalls.push({ env, options });
    if (entrypointMocks.failFast) {
      throw new Error("standalone transport fixture stops before Registry startup");
    }
    const port = entrypointMocks.runtimeOverrides?.providerRuntimeHeadersPort;
    return {
      snapshot: {
        sourceRevisions: { account: "acc-test", config: "cfg-test" },
        registry: { providers: [] },
      },
      runtime: {
        registryService: {
          refresh: async () => undefined,
        },
      },
      configuredDefaultModelSelection: undefined,
      syncAccountProviderConfig: async () => false,
      dispose: () => {},
      ...(port ? { providerRuntimeHeadersPort: port } : {}),
    };
  },
}));

vi.mock("../src/app/create-app.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/app/create-app.js")>()),
  createZCodeApp(appOptions: Record<string, unknown>) {
    entrypointMocks.createAppCalls.push(appOptions);
    return {};
  },
}));

vi.mock("../src/zcode-protocol/server.js", () => ({
  ZCodeProtocolAgentServer: class StubZCodeProtocolAgentServer {
    readonly officialMcpAuthRequestContext = undefined;
    readonly browserControlPort = {};
    constructor(options: { createZCodeApp: (appOptions?: Record<string, unknown>) => unknown }) {
      entrypointMocks.capturedCreateZCodeApp = options.createZCodeApp;
    }
    requestMcpElicitation = async () => ({ action: "decline" as const });
    handleMcpNotification = () => {};
    clearPostResponseMessages = () => {};
    handleMessage = async () => undefined;
    disconnectClient = () => {};
    takePostResponseBatch = () => null;
    setNotificationSink = () => {};
    rebalanceResidentSessions = () => {};
    pruneSessionEventStores = () => {};
    pruneDetachedChildPublishers = () => {};
    collectMemoryDiagnostics = () => ({});
    shutdown = async () => {};
    disposeProjections = () => {};
  },
}));

import { runZCodeProtocolAgent } from "../src/zcode-protocol-entrypoint.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  entrypointMocks.failFast = true;
  entrypointMocks.runtimeOverrides = undefined;
  entrypointMocks.capturedCreateZCodeApp = undefined;
  entrypointMocks.createAppCalls.length = 0;
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("protocol provider registry standalone opt-in", () => {
  it("默认关闭：入口不向 Registry 传 standalone", async () => {
    expect(resolveProtocolProviderRegistryOptions({})).toEqual({});
    expect(resolveProtocolProviderRegistryOptions({ standalone: false })).toEqual({});
  });

  it("开启时透传 standalone 与刷新观察回调", async () => {
    const reporter = {
      onAccountInitializationError: () => {},
      onBuiltinRefreshError: () => {},
      onBuiltinRefreshResult: () => {},
    };
    expect(resolveProtocolProviderRegistryOptions({ standalone: true }, reporter)).toEqual({
      standalone: reporter,
    });
    // 未提供观察回调时仍开启 standalone，只是没有留痕。
    expect(resolveProtocolProviderRegistryOptions({ standalone: true })).toEqual({
      standalone: {},
    });
  });

  it("runZCodeProtocolAgent 把 standalone 传到 Registry；缺省传空选项", async () => {
    // 每次调用只取「本次调用期间」的记录：入口在走到 Registry 之前还有存储/插件准备，
    // 全局数组会在多次调用间累积，不能靠清空来分隔（清空会抹掉前面调用的记录）。
    const enabled = await runProtocolAgent({ standalone: true });
    const disabled = await runProtocolAgent({ standalone: false });
    const absent = await runProtocolAgent({});

    expect([enabled, disabled, absent].map((calls) => calls.length)).toEqual([1, 1, 1]);
    expect([enabled, disabled, absent].map((calls) => calls.map(({ options }) => options))).toEqual(
      [
        [
          expect.objectContaining({
            standalone: expect.objectContaining({
              onAccountInitializationError: expect.any(Function),
              onBuiltinRefreshError: expect.any(Function),
              onBuiltinRefreshResult: expect.any(Function),
            }),
          }),
        ],
        [{}],
        [{}],
      ],
    );
  });

  it("runtime headers 端口只在提供实例时出现在 app 选项里", () => {
    expect(applyProtocolProviderRuntimeHeadersPort({}, undefined)).toEqual({});
    expect(Object.keys(applyProtocolProviderRuntimeHeadersPort({}, undefined))).not.toContain(
      "providerRuntimeHeadersPort",
    );

    const port = {
      shouldRefreshBeforeModelRequest: () => true,
      refreshBeforeModelRequest: async () => ({ headersApplied: true as const }),
    };
    expect(applyProtocolProviderRuntimeHeadersPort({}, port)).toEqual({
      providerRuntimeHeadersPort: port,
    });

    const hostPort = {
      shouldRefreshBeforeModelRequest: () => false,
      refreshBeforeModelRequest: async () => ({ headersApplied: false as const }),
    };
    expect(
      applyProtocolProviderRuntimeHeadersPort({ providerRuntimeHeadersPort: hostPort }, undefined),
    ).toEqual({
      providerRuntimeHeadersPort: hostPort,
    });
    expect(
      applyProtocolProviderRuntimeHeadersPort({ providerRuntimeHeadersPort: hostPort }, port),
    ).toEqual({
      providerRuntimeHeadersPort: port,
    });
  });

  it("standalone 与 Registry 装配不互相覆盖", () => {
    const registry = {} as NonNullable<Parameters<typeof applyProtocolProviderRegistry>[1]>;
    const port = {
      shouldRefreshBeforeModelRequest: () => true,
      refreshBeforeModelRequest: async () => ({ headersApplied: true as const }),
    };
    const options = applyProtocolProviderRegistry(
      applyProtocolProviderRuntimeHeadersPort({}, port),
      registry,
    );
    expect(options).toMatchObject({ providerRegistry: registry, providerRuntimeHeadersPort: port });

    // 非 standalone（没有端口）时 app 选项里不能出现这个键，避免看起来已接管凭据。
    const withoutPort = applyProtocolProviderRegistry(
      applyProtocolProviderRuntimeHeadersPort({}, undefined),
      registry,
    );
    expect("providerRuntimeHeadersPort" in withoutPort).toBe(false);
  });

  it("runZCodeProtocolAgent 把 standalone 端口接入 createZCodeApp 回调，非 standalone 时保留宿主端口", async () => {
    const registryPort = {
      shouldRefreshBeforeModelRequest: () => true,
      refreshBeforeModelRequest: async () => ({ headersApplied: true as const }),
    };
    const hostPort = {
      shouldRefreshBeforeModelRequest: () => false,
      refreshBeforeModelRequest: async () => ({ headersApplied: false as const }),
    };

    const standaloneCreateApp = await runProtocolAgentForAppFactory(
      { standalone: true },
      { providerRuntimeHeadersPort: registryPort },
    );
    standaloneCreateApp({});
    standaloneCreateApp({ providerRuntimeHeadersPort: hostPort });
    expect(entrypointMocks.createAppCalls).toHaveLength(2);
    expect(entrypointMocks.createAppCalls[0]?.providerRuntimeHeadersPort).toBe(registryPort);
    expect(entrypointMocks.createAppCalls[1]?.providerRuntimeHeadersPort).toBe(registryPort);

    entrypointMocks.createAppCalls.length = 0;

    const nonStandaloneCreateApp = await runProtocolAgentForAppFactory({}, {});
    nonStandaloneCreateApp({});
    nonStandaloneCreateApp({ providerRuntimeHeadersPort: hostPort });
    expect(entrypointMocks.createAppCalls).toHaveLength(2);
    expect("providerRuntimeHeadersPort" in entrypointMocks.createAppCalls[0]!).toBe(false);
    expect(entrypointMocks.createAppCalls[1]?.providerRuntimeHeadersPort).toBe(hostPort);
  });
});

/** 跑完整入口到 server 构造并按 EOF 退出，返回 server 收到的 createZCodeApp 回调。 */
async function runProtocolAgentForAppFactory(
  standalone: RunZCodeProtocolAgentOptions,
  runtimeOverrides: NonNullable<typeof entrypointMocks.runtimeOverrides>,
): Promise<(appOptions?: Record<string, unknown>) => unknown> {
  const root = await mkdtemp(join(tmpdir(), "zcode-standalone-wiring-"));
  temporaryDirectories.push(root);
  entrypointMocks.failFast = false;
  entrypointMocks.runtimeOverrides = runtimeOverrides;
  entrypointMocks.capturedCreateZCodeApp = undefined;
  const input = new PassThrough();
  input.end();
  await runZCodeProtocolAgent({
    ...standalone,
    env: {
      ZCODE_LOG_DIR: join(root, "log"),
      ZCODE_SESSION_DB_PATH: join(root, "session.sqlite"),
      ZCODE_STORAGE_DIR: root,
    },
    input,
    output: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  });
  if (!entrypointMocks.capturedCreateZCodeApp) {
    throw new Error("Expected ZCodeProtocolAgentServer to receive createZCodeApp");
  }
  return entrypointMocks.capturedCreateZCodeApp;
}

/** 跑一次入口，返回**本次调用期间**桩记录到的 (env, options) 列表。 */
async function runProtocolAgent(
  standalone: RunZCodeProtocolAgentOptions,
): Promise<typeof entrypointMocks.startCalls> {
  const root = await mkdtemp(join(tmpdir(), "zcode-standalone-entry-"));
  temporaryDirectories.push(root);
  const mark = entrypointMocks.startCalls.length;
  const input = new PassThrough();
  input.end();
  // Registry 桩立即失败，入口把错误抛回；这里只关心它收到的第二个参数。
  await runZCodeProtocolAgent({
    ...standalone,
    env: {
      ZCODE_LOG_DIR: join(root, "log"),
      ZCODE_SESSION_DB_PATH: join(root, "session.sqlite"),
      ZCODE_STORAGE_DIR: root,
    },
    input,
    output: new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  }).catch(() => undefined);
  // 临时目录留给 afterEach 统一清理：断言期间路径仍需可读。
  return entrypointMocks.startCalls.slice(mark);
}
