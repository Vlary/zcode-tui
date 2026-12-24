// fork：IZCodeAgentService 两个外部对接方法（ACP 桥用）的行为锁定。
// syncAccountProviderConfigToExternalClient：同步顺序、revision 一致性校验、
// refreshRegistry 开关、同 key 并发串行化、source 缺席直接返回、回执格式校验。
// resolveProviderRuntimeHeadersForExternalClient：invalidParams / rejected（无
// access / 无 auth service → Provider request auth is unavailable，与 host 同文案；
// resolver 无材料 → no material）/ applied（材料透传）/ networkError（换证传输故障
// 码）。configNetworkError 分支依赖 requiresRequestVerification（当前恒 false，
// shared verification-policy.ts），真实流程走不到，由 serverAcp 的映射表测试覆盖。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ProviderConfigMap,
  type AccountProviderConfigSnapshot,
  type ProviderSource,
} from "@zcode/provider";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { setDataBaseDir } from "../src/paths.js";
import type {
  AccountRequestAuthInput,
  AccountRequestAuthMaterial,
  IAccountRequestAuthService,
} from "../src/model-provider/accountRequestAuthService.js";

let dataDir: string;
beforeAll(() => {
  // AutomationRepo 等按 dataBaseDir 落盘；隔离到临时目录，测试后清理。
  dataDir = mkdtempSync(join(tmpdir(), "zcode-agent-external-client-"));
  setDataBaseDir(dataDir);
});
afterAll(() => {
  setDataBaseDir(null);
  rmSync(dataDir, { recursive: true, force: true });
});

function makeSnapshot(revision: string): AccountProviderConfigSnapshot {
  return {
    revision,
    basedOnZCodeBuiltinRevision: "builtin-1",
    providers: new ProviderConfigMap(),
  };
}

function makeSource(
  snapshot: AccountProviderConfigSnapshot,
  onRead?: () => void,
): ProviderSource<AccountProviderConfigSnapshot> {
  return {
    read: async () => {
      onRead?.();
      return snapshot;
    },
    onDidChange: () => () => {},
  };
}

function makeAuthService(
  resolveCurrent: (
    input: AccountRequestAuthInput,
  ) => Promise<AccountRequestAuthMaterial> = async () => ({
    apiKey: "material-key",
  }),
): IAccountRequestAuthService {
  return {
    resolveAccessCurrent: async () => null,
    resolveCurrent,
    assertCurrent: async () => {},
  };
}

interface RecordedCall {
  method: string;
  params: unknown;
}

function makeRequestChannel(options?: { delayMs?: number; updateAccountConfigResult?: unknown }) {
  const calls: RecordedCall[] = [];
  const request = async (method: string, params: unknown): Promise<unknown> => {
    if (options?.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    calls.push({ method, params });
    if (method === "provider/updateAccountConfig") {
      if (options?.updateAccountConfigResult !== undefined) {
        return options.updateAccountConfigResult;
      }
      return {
        receivedRevision: (params as { revision: string }).revision,
        providerCount: 0,
        status: "received",
      };
    }
    if (method === "provider/refreshRegistry") {
      return { refreshed: true };
    }
    throw new Error(`unexpected method: ${method}`);
  };
  return { calls, request };
}

function makeService(deps: {
  source?: ProviderSource<AccountProviderConfigSnapshot>;
  auth?: IAccountRequestAuthService;
}) {
  return createZCodeAgentService({
    ...(deps.source ? { accountProviderConfigSource: deps.source } : {}),
    // AccountRequestAuthOptions 判别联合要求成对注入。
    ...(deps.auth
      ? { accountRequestAuthService: deps.auth, readRequestVerificationConfig: async () => null }
      : {}),
  });
}

// interaction/requestProviderRuntimeHeaders 的 params（照
// zcodeProviderRuntimeHeadersRequestParamsSchema 的 strict 形状）。
function runtimeHeadersParams(overrides?: Record<string, unknown>): Record<string, unknown> {
  const base: Record<string, unknown> = {
    requestId: "rh-1",
    sessionId: "sess-1",
    turnId: "t1",
    workspace: { workspacePath: "/tmp/x", workspaceKey: "x" },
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
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }
  return base;
}

describe("syncAccountProviderConfigToExternalClient", () => {
  let service: ReturnType<typeof makeService> | undefined;
  afterEach(async () => {
    await service?.disposeAllAndWait();
    service = undefined;
  });

  it("同步顺序：updateAccountConfig → refreshRegistry，payload 按快照构造", async () => {
    service = makeService({ source: makeSource(makeSnapshot("rev-1")), auth: makeAuthService() });
    const { calls, request } = makeRequestChannel();
    await service.syncAccountProviderConfigToExternalClient!({
      clientKey: {},
      request,
      reason: "acp_session_prepare",
      refreshRegistry: true,
    });
    expect(calls.map((call) => call.method)).toEqual([
      "provider/updateAccountConfig",
      "provider/refreshRegistry",
    ]);
    expect(calls[0]!.params).toMatchObject({
      revision: "rev-1",
      basedOnZCodeBuiltinRevision: "builtin-1",
    });
    expect(calls[1]!.params).toEqual({ reason: "acp_session_prepare" });
  });

  it("revision 不一致抛错（receivedRevision 校验）", async () => {
    service = makeService({ source: makeSource(makeSnapshot("rev-1")), auth: makeAuthService() });
    const { request } = makeRequestChannel({
      updateAccountConfigResult: {
        receivedRevision: "mismatched",
        providerCount: 0,
        status: "received",
      },
    });
    await expect(
      service.syncAccountProviderConfigToExternalClient!({
        clientKey: {},
        request,
        reason: "acp_session_prepare",
      }),
    ).rejects.toThrow("Account Config 接收回执版本与交付版本不一致");
  });

  it("回执格式不合法抛错（外部通道的 safeParse）", async () => {
    service = makeService({ source: makeSource(makeSnapshot("rev-1")), auth: makeAuthService() });
    const { request } = makeRequestChannel({ updateAccountConfigResult: { garbage: true } });
    await expect(
      service.syncAccountProviderConfigToExternalClient!({
        clientKey: {},
        request,
        reason: "acp_session_prepare",
      }),
    ).rejects.toThrow("Account Config 接收回执格式不合法");
  });

  it("refreshRegistry 缺省不发第二个请求", async () => {
    service = makeService({ source: makeSource(makeSnapshot("rev-1")), auth: makeAuthService() });
    const { calls, request } = makeRequestChannel();
    await service.syncAccountProviderConfigToExternalClient!({
      clientKey: {},
      request,
      reason: "acp_session_prepare",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("provider/updateAccountConfig");
  });

  it("同一 clientKey 并发调用串行化：revision 已记账，updateAccountConfig 只发一次", async () => {
    service = makeService({ source: makeSource(makeSnapshot("rev-1")), auth: makeAuthService() });
    const { calls, request } = makeRequestChannel({ delayMs: 40 });
    const clientKey = {};
    await Promise.all([
      service.syncAccountProviderConfigToExternalClient!({
        clientKey,
        request,
        reason: "first",
        refreshRegistry: true,
      }),
      service.syncAccountProviderConfigToExternalClient!({
        clientKey,
        request,
        reason: "second",
        refreshRegistry: true,
      }),
    ]);
    // 若无串行化，第二次调用会在首次交付完成前并发读取同一 revision 并重复交付。
    expect(calls.filter((call) => call.method === "provider/updateAccountConfig")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "provider/refreshRegistry")).toHaveLength(2);
  });

  it("accountProviderConfigSource 缺席直接返回（不抛错、不发请求）", async () => {
    service = makeService({});
    const { calls, request } = makeRequestChannel();
    await service.syncAccountProviderConfigToExternalClient!({
      clientKey: {},
      request,
      reason: "acp_session_prepare",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("resolveProviderRuntimeHeadersForExternalClient", () => {
  let service: ReturnType<typeof makeService> | undefined;
  afterEach(async () => {
    await service?.disposeAllAndWait();
    service = undefined;
  });

  it("applied：accountAccess + auth service 返回材料，input 字段透传", async () => {
    const seenInputs: AccountRequestAuthInput[] = [];
    service = makeService({
      source: makeSource(makeSnapshot("rev-1")),
      auth: makeAuthService(async (input) => {
        seenInputs.push(input);
        return { apiKey: "material-key", accountScope: "a".repeat(64) };
      }),
    });
    const outcome = await service.resolveProviderRuntimeHeadersForExternalClient!({
      request: runtimeHeadersParams(),
    });
    expect(outcome).toEqual({
      kind: "applied",
      requestAuth: { apiKey: "material-key", accountScope: "a".repeat(64) },
    });
    expect(seenInputs).toHaveLength(1);
    expect(seenInputs[0]).toMatchObject({
      providerId: "prov",
      modelId: "m1",
      reason: "model-request",
    });
  });

  it("rejected：accountAccess 缺失按 Provider request auth is unavailable 拒绝（与 host 同文案）", async () => {
    service = makeService({
      source: makeSource(makeSnapshot("rev-1")),
      auth: makeAuthService(),
    });
    const outcome = await service.resolveProviderRuntimeHeadersForExternalClient!({
      request: runtimeHeadersParams({ accountAccess: undefined }),
    });
    expect(outcome).toEqual({
      kind: "rejected",
      errorMessage: "Provider request auth is unavailable",
    });
  });

  it("rejected：auth service 未注入按 Provider request auth is unavailable 拒绝（与 host 同文案）", async () => {
    service = makeService({ source: makeSource(makeSnapshot("rev-1")) });
    const outcome = await service.resolveProviderRuntimeHeadersForExternalClient!({
      request: runtimeHeadersParams(),
    });
    expect(outcome).toEqual({
      kind: "rejected",
      errorMessage: "Provider request auth is unavailable",
    });
  });

  it("invalidParams：params 不满足 schema（缺 requestId）", async () => {
    service = makeService({
      source: makeSource(makeSnapshot("rev-1")),
      auth: makeAuthService(),
    });
    const outcome = await service.resolveProviderRuntimeHeadersForExternalClient!({
      request: runtimeHeadersParams({ requestId: undefined }),
    });
    expect(outcome.kind).toBe("invalidParams");
    expect((outcome as { message: string }).message).toContain("Invalid provider runtime headers");
  });

  it("networkError：auth 解析抛换证传输故障码（并入 network_error 预算）", async () => {
    service = makeService({
      source: makeSource(makeSnapshot("rev-1")),
      auth: makeAuthService(async () => {
        throw new Error("project_token_network_error");
      }),
    });
    const outcome = await service.resolveProviderRuntimeHeadersForExternalClient!({
      request: runtimeHeadersParams(),
    });
    expect(outcome).toEqual({ kind: "networkError", message: "project_token_network_error" });
  });

  it("rejected：auth 解析抛普通错误（非传输故障码）按未应用返回", async () => {
    service = makeService({
      source: makeSource(makeSnapshot("rev-1")),
      auth: makeAuthService(async () => {
        throw new Error("credential revoked");
      }),
    });
    const outcome = await service.resolveProviderRuntimeHeadersForExternalClient!({
      request: runtimeHeadersParams(),
    });
    expect(outcome).toEqual({ kind: "rejected", errorMessage: "credential revoked" });
  });
});

describe("resolveAgentSpawnEnvForExternalClient", () => {
  let service: ReturnType<typeof makeService> | undefined;
  afterEach(async () => {
    await service?.disposeAllAndWait();
    service = undefined;
  });

  it("透传：resolveSpawnEnv 收到补齐后的 context，返回值原样返回（含 undefined 键）", async () => {
    const seenContexts: Array<{
      workspacePath: string;
      workspaceIdentity?: string;
      workspaceKey: string;
    }> = [];
    // 占位 env（值是测试自设的字面量；DROP_ME 用 undefined 表达「从继承基底删除」，
    // 与 node.ts resolveSpawnEnv 的预装工具标记同语义）。
    const placeholderEnv: Record<string, string | undefined> = {
      PLACEHOLDER_SPAWN_ENV: "placeholder-value",
      PLACEHOLDER_DROPPED_ENV: undefined,
    };
    service = createZCodeAgentService({
      resolveSpawnEnv: async (context) => {
        seenContexts.push(context);
        return placeholderEnv;
      },
    });
    const env = await service.resolveAgentSpawnEnvForExternalClient!({
      workspacePath: "/tmp/ws",
      workspaceIdentity: "identity-1",
    });
    // context 缺省的 workspaceKey 由实现补齐为空串（node.ts 的 resolveSpawnEnv 实现
    // 只消费 workspacePath；workspaceKey 是进程管理器侧的必填字段）。
    expect(seenContexts).toEqual([
      { workspacePath: "/tmp/ws", workspaceIdentity: "identity-1", workspaceKey: "" },
    ]);
    expect(env).toBe(placeholderEnv);
  });

  it("同步 resolveSpawnEnv 的返回值同样透传", async () => {
    service = createZCodeAgentService({
      resolveSpawnEnv: () => ({ PLACEHOLDER_SYNC_ENV: "sync-value" }),
    });
    await expect(
      service.resolveAgentSpawnEnvForExternalClient!({ workspacePath: "/tmp/ws" }),
    ).resolves.toEqual({ PLACEHOLDER_SYNC_ENV: "sync-value" });
  });

  it("resolveSpawnEnv 未注入返回 {}", async () => {
    service = makeService({});
    await expect(
      service.resolveAgentSpawnEnvForExternalClient!({ workspacePath: "/tmp/ws" }),
    ).resolves.toEqual({});
  });

  it("resolveSpawnEnv 抛错原样上抛（调用方让 session/new 明确失败）", async () => {
    service = createZCodeAgentService({
      resolveSpawnEnv: async () => {
        throw new Error("spawn env resolver exploded");
      },
    });
    await expect(
      service.resolveAgentSpawnEnvForExternalClient!({ workspacePath: "/tmp/ws" }),
    ).rejects.toThrow("spawn env resolver exploded");
  });
});
