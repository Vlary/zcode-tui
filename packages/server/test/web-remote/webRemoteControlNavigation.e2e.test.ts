import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildServerRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
} from "@zcode/shared";
import {
  connectTerminal,
  startFakeRelay,
  waitFor,
  type FakeRelay,
  type TerminalRelayHandle,
} from "./helpers/fake-relay-fixture.js";

/**
 * 手机项目/任务导航 e2e（评审要求：经 startWebRemoteControlDeviceRelay + 真实
 * ServiceCollection，projectStorageHostId=remote:server:*）：
 * fake-relay-v2 + createServerHostServices + 真 SQLite（隔离 ZCODE_DATA_BASE_DIR），
 * 输入手机真实 payload——taskHostId/project.hostId 用 remote:server:<id> 形态，
 * workspaceKey 覆盖 remote identity 与路径两种，断言 bridge-ready/bridge-error 契约。
 * 注意：任何触发 @zcode/services（paths.ts 缓存 env）的 import 都必须在
 * ZCODE_DATA_BASE_DIR 设置之后（下面用动态 import 保证顺序）。
 */

const JWT = "nav-e2e-jwt";
const USER_ID = "nav-e2e-user";
const SERVER_ID = "nav-e2e-server";

const dataBaseDir = await mkdtemp(join(tmpdir(), "zcode-nav-e2e-data-"));
process.env.ZCODE_DATA_BASE_DIR = dataBaseDir;

const { IProjectService } = await import("@zcode/services");
const { createServerHostServices, disposeServiceResourcesAndWait } =
  await import("@zcode/services/node");
const { startWebRemoteControlDeviceRelay } = await import("../../src/web-remote/index.js");

const HOST_ID = remoteHostIdFromWorkspaceIdentity(
  buildServerRemoteWorkspaceIdentity({ serverId: SERVER_ID, workspacePath: "/" }),
)!;

interface NavE2EContext {
  relay: FakeRelay;
  terminal: TerminalRelayHandle;
  projectRoot: string;
  taskRootPath: string;
  taskIdentity: string;
  serverWorkspace: string;
  projectId: string;
  relayHandle: Awaited<ReturnType<typeof startWebRemoteControlDeviceRelay>>;
  disposeServices: () => Promise<void>;
}

let context: NavE2EContext | undefined;

function isBridgeReady(
  payload: unknown,
  requestId: string,
): payload is {
  zcode_type: "workspace-bridge-ready";
  bridge: {
    kind: string;
    bridgeSessionId: string;
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    initialTaskId?: string;
  };
} {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { zcode_type?: string }).zcode_type === "workspace-bridge-ready" &&
    (payload as { requestId?: string }).requestId === requestId
  );
}

function isBridgeError(
  payload: unknown,
  requestId: string,
): payload is {
  zcode_type: "workspace-bridge-error";
  reason: string;
  error: string;
} {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { zcode_type?: string }).zcode_type === "workspace-bridge-error" &&
    (payload as { requestId?: string }).requestId === requestId
  );
}

let bridgeCounter = 0;

interface BootstrapIdentityResponse {
  result: {
    workspaces: Array<{
      workspacePath: string;
      workspaceIdentity?: string;
      kind: string;
    }>;
  };
}

/**
 * 远控页整页重载修复（2026-11-23）的 bridge 身份契约：server 上带身份的导航目标一律回
 * 上游 remote 分支（手机端只在 kind:"remote" 时把 identity 交给 Root 并注册 remote
 * session），remoteSessionId 按 workspaceKey 稳定派生。
 */
function expectRemoteBridge(
  bridge: {
    kind: string;
    workspaceKey: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
  },
  workspaceIdentity: string,
): void {
  expect(bridge.kind).toBe("remote");
  expect(bridge.workspaceIdentity).toBe(workspaceIdentity);
  expect(bridge.workspaceKey).toBe(workspaceIdentity);
  expect(bridge.remoteSessionId).toBe(`web-remote:${workspaceIdentity}`);
}

async function openBridge(payload: Record<string, unknown>): Promise<{
  bridge: {
    kind: string;
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    initialTaskId?: string;
  };
}> {
  const ctx = context!;
  bridgeCounter += 1;
  const requestId = `nav-open-${bridgeCounter}`;
  ctx.terminal.sendPayload({
    zcode_type: "workspace-bridge-open",
    terminalClientSessionId: "terminal-client-session-nav",
    requestId,
    bridgeSessionId: `bridge-session-${bridgeCounter}`,
    bridgeGeneration: bridgeCounter,
    recoveryId: `recovery-${bridgeCounter}`,
    ...payload,
  });
  const response = await ctx.terminal.waitForPayload(
    (value) => isBridgeReady(value, requestId) || isBridgeError(value, requestId),
    15_000,
    `bridge response ${requestId}`,
  );
  if (isBridgeError(response, requestId)) {
    throw Object.assign(new Error(response.error), {
      reason: response.reason,
      bridgeError: response.error,
    });
  }
  return response;
}

beforeAll(async () => {
  const relay = await startFakeRelay({ users: { [JWT]: USER_ID } });
  const configDir = await mkdtemp(join(tmpdir(), "zcode-nav-e2e-config-"));
  const projectRoot = await mkdtemp(join(tmpdir(), "zcode-nav-e2e-project-"));
  const taskRootPath = await mkdtemp(join(tmpdir(), "zcode-nav-e2e-task-"));
  const serverWorkspace = await mkdtemp(join(tmpdir(), "zcode-nav-e2e-ws-"));

  // v4.0.0 起 createServerHostServices 需要托管凭据密钥（无头环境没有 Secret Service）；
  // 按上游测试惯例（credential-security.test.ts）在隔离配置目录预置 credential-secret
  // （32–4096 字节、0600），createServerCredentialCipher 会按约定位置自动发现它。
  await mkdir(join(dataBaseDir, ".zcode", "v2"), { recursive: true });
  await writeFile(join(dataBaseDir, ".zcode", "v2", "credential-secret"), "x".repeat(40), {
    mode: 0o600,
  });

  const { services } = await createServerHostServices({
    sourceServerId: SERVER_ID,
    zcodeBuiltinProviderConfigFilePath: join(process.cwd(), "config/provider/zcode-builtin.json"),
  });
  const projectService = services.get(IProjectService);
  const project = await projectService.saveProject({
    name: "nav-e2e-project",
    roots: [projectRoot],
    primaryRoot: projectRoot,
  });

  // 造一条与生产摄入链同形的任务行：workspace_key=路径（meta.workspaceIdentity 为空的
  // 摄入形态）、host_id 由 owner 盖章为 remote:server:<id>；readTasks 投影会用
  // backfillRemoteHostIdentity 补出 remote identity —— 手机任务列表看到的键形态。
  const tasksDb = new DatabaseSync(join(dataBaseDir, ".zcode/v2/tasks-index.sqlite"));
  const now = Date.now();
  tasksDb
    .prepare(
      `INSERT INTO tasks (
        workspace_key, workspace_path, workspace_identity, task_id, title, provider, mode,
        created_at, updated_at, last_unread_at, pinned, archived, deleted, title_overridden,
        meta_json, searchable_text, host_id, root_path, cli_created_at, cli_updated_at
      ) VALUES (?, ?, NULL, ?, ?, 'glm', 'default', ?, ?, 0, 0, 0, 0, 0, '{}', '', ?, ?, ?, ?)`,
    )
    .run(
      taskRootPath,
      taskRootPath,
      "nav-e2e-task-1",
      "Nav E2E Task",
      now,
      now,
      HOST_ID,
      taskRootPath,
      now,
      now,
    );
  tasksDb.close();

  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const relayHandle = await startWebRemoteControlDeviceRelay({
    services,
    env: {
      ...process.env,
      ZCODE_BASE_URL: new URL(relay.httpUrl).origin,
      ZCODE_SERVER_WORKSPACE: serverWorkspace,
    },
    configDir,
    getLogin: async () => ({ userId: USER_ID, jwt: JWT }),
    logger,
    // 2026-11-23 workspace 归属修复：导航 identity 的 serverId 必须与
    // createServerHostServices 的 sourceServerId 同源，避免出现两套 identity。
    serverId: SERVER_ID,
  });

  const deviceAuthInit = await waitFor(
    () =>
      relay.messages.find(
        (record) =>
          record.role === "device" &&
          typeof record.message === "object" &&
          (record.message as { type?: string }).type === "auth_init",
      ),
    15_000,
    "device auth_init",
  );
  const deviceSid = (deviceAuthInit.message as { device_sid: string }).device_sid;
  const terminal = await connectTerminal({ relay, jwt: JWT, deviceSid });
  terminal.sendPayload({
    zcode_type: "bootstrap-request",
    terminalClientSessionId: "terminal-client-session-nav",
    requestId: "nav-bootstrap-1",
  });
  await terminal.waitForPayload(
    (payload) =>
      typeof payload === "object" &&
      payload !== null &&
      (payload as { zcode_type?: string }).zcode_type === "bootstrap-response",
    10_000,
    "bootstrap-response",
  );

  context = {
    relay,
    terminal,
    projectRoot,
    taskRootPath,
    taskIdentity: buildServerRemoteWorkspaceIdentity({
      serverId: SERVER_ID,
      workspacePath: taskRootPath,
    }),
    serverWorkspace,
    projectId: project.id,
    relayHandle,
    disposeServices: async () => {
      await disposeServiceResourcesAndWait(services);
    },
  };
}, 120_000);

afterAll(async () => {
  if (!context) return;
  await context.terminal.close();
  await context.relayHandle.stop("navigation e2e teardown");
  await context.disposeServices();
  await context.relay.close();
  context = undefined;
});

describe("web remote control navigation over real ServiceCollection", () => {
  it("opens a project by projectId with remote:server hostId", async () => {
    const response = await openBridge({
      workspaceKey: "project-navigation",
      project: { projectId: context!.projectId, hostId: HOST_ID },
    });
    expect(response.bridge.workspacePath).toBe(context!.projectRoot);
    // 2026-11-23 workspace 归属修复：project 导航也必须回 server identity（与树上
    // 投影同构），不再回落路径键——否则手机端以 path key 建会话被 CLI 判 not owned。
    const projectIdentity = buildServerRemoteWorkspaceIdentity({
      serverId: SERVER_ID,
      workspacePath: context!.projectRoot,
    });
    expectRemoteBridge(response.bridge, projectIdentity);
  }, 30_000);

  it("opens a task by taskId + taskHostId with remote identity workspaceKey", async () => {
    const response = await openBridge({
      workspaceKey: context!.taskIdentity,
      taskId: "nav-e2e-task-1",
      taskHostId: HOST_ID,
    });
    expect(response.bridge.workspacePath).toBe(context!.taskRootPath);
    expectRemoteBridge(response.bridge, context!.taskIdentity);
    expect(response.bridge.initialTaskId).toBe("nav-e2e-task-1");
  }, 30_000);

  it("opens the same task via recovery-form keys (path workspaceKey + taskHostId local)", async () => {
    // 恢复链路形态（webRemoteControlBridgeRecovery.ts:49-58）：路径形态键 + taskHostId
    // 归一为 "local"；键匹配必须同时接受树上投影的两种形态。bridge 的 workspaceKey
    // 回树上投影键（identity 优先），与手机任务列表键同构。
    const response = await openBridge({
      workspaceKey: context!.taskRootPath,
      taskId: "nav-e2e-task-1",
      taskHostId: "local",
    });
    expect(response.bridge.workspacePath).toBe(context!.taskRootPath);
    expectRemoteBridge(response.bridge, context!.taskIdentity);
    expect(response.bridge.initialTaskId).toBe("nav-e2e-task-1");
  }, 30_000);

  it("resolves fileTreeTaskId without selecting the task", async () => {
    const response = await openBridge({
      workspaceKey: context!.taskIdentity,
      fileTreeTaskId: "nav-e2e-task-1",
      taskHostId: HOST_ID,
    });
    expect(response.bridge.workspacePath).toBe(context!.taskRootPath);
    expectRemoteBridge(response.bridge, context!.taskIdentity);
    expect(response.bridge.initialTaskId).toBeUndefined();
  }, 30_000);

  it("normalizes a bare workspaceKey that hits a local project primary root", async () => {
    // project-file-navigation.ts:22-34 的项目目录切换：不带 intent 字段，键为 rootPath。
    const response = await openBridge({ workspaceKey: context!.projectRoot });
    expect(response.bridge.workspacePath).toBe(context!.projectRoot);
    // 裸 workspaceKey 导航同样回 server identity（归属修复）。
    expectRemoteBridge(
      response.bridge,
      buildServerRemoteWorkspaceIdentity({
        serverId: SERVER_ID,
        workspacePath: context!.projectRoot,
      }),
    );
  }, 30_000);

  it("normalizes an unclassified mobile draft onto the server workspace", async () => {
    // 手机全局新建任务（web main.tsx:1686-1703）：projectId:null + draftId + hostId local。
    const response = await openBridge({
      workspaceKey: "project-navigation",
      project: { projectId: null, hostId: "local", draftId: randomUUID(), reuseDraft: false },
    });
    expect(response.bridge.workspacePath).toBe(context!.serverWorkspace);
    // draft 兜底目录也必须派生 server identity（归属修复：新建会话不再落 path key）。
    expectRemoteBridge(
      response.bridge,
      buildServerRemoteWorkspaceIdentity({
        serverId: SERVER_ID,
        workspacePath: context!.serverWorkspace,
      }),
    );
  }, 30_000);

  it("opens the same workspaceKey twice in a row with a stable remote session id", async () => {
    // 远控页整页重载修复：第一次是任务导航（带 taskId + taskHostId），第二次是纯键 open
    // （手机首页/项目目录切换，不带 taskHostId，只由 currentBridge 补入项命中）。两次都必须
    // 成功，workspaceKey 恒等于任务投影键（手机端 Root tab 键 = 任务列表键 → 不再
    // cross-workspace 重建），remoteSessionId 按 workspaceKey 稳定派生（换代不换 id）。
    const first = await openBridge({
      workspaceKey: context!.taskIdentity,
      taskId: "nav-e2e-task-1",
      taskHostId: HOST_ID,
    });
    expectRemoteBridge(first.bridge, context!.taskIdentity);
    expect(first.bridge.initialTaskId).toBe("nav-e2e-task-1");

    const second = await openBridge({ workspaceKey: context!.taskIdentity });
    expectRemoteBridge(second.bridge, context!.taskIdentity);
    expect(second.bridge.workspacePath).toBe(context!.taskRootPath);
    expect(second.bridge.initialTaskId).toBeUndefined();
  }, 30_000);

  it("bootstraps the server workspace with an identity on the task projection host", async () => {
    // 远控页整页重载修复：bootstrap 首开（/remote/v4，open 不带 taskHostId）从 server 工作区
    // 列表建 Root tab，列表项必须带与任务投影同 host 的 identity，否则首开 Root tab 的键是
    // 路径，同一项目内第一次点任务就被判 cross-workspace。
    context!.terminal.sendPayload({
      zcode_type: "bootstrap-request",
      terminalClientSessionId: "terminal-client-session-nav",
      requestId: "nav-bootstrap-identity",
    });
    const bootstrap = await context!.terminal.waitForPayload(
      (payload: unknown): payload is BootstrapIdentityResponse =>
        typeof payload === "object" &&
        payload !== null &&
        (payload as { zcode_type?: string }).zcode_type === "bootstrap-response" &&
        (payload as { requestId?: string }).requestId === "nav-bootstrap-identity",
      10_000,
      "bootstrap-response(nav-bootstrap-identity)",
    );
    const serverWorkspace = bootstrap.result.workspaces[0];
    if (!serverWorkspace) throw new Error("bootstrap 未返回 server 工作区");
    expect(serverWorkspace.workspacePath).toBe(context!.serverWorkspace);
    // 列表项 kind 维持 local（手机端对 remote 列表项要求 remoteSessionId），身份进 identity。
    expect(serverWorkspace.kind).toBe("local");
    const serverWorkspaceIdentity = buildServerRemoteWorkspaceIdentity({
      serverId: SERVER_ID,
      workspacePath: context!.serverWorkspace,
    });
    expect(serverWorkspace.workspaceIdentity).toBe(serverWorkspaceIdentity);
    expect(remoteHostIdFromWorkspaceIdentity(serverWorkspaceIdentity)).toBe(
      remoteHostIdFromWorkspaceIdentity(context!.taskIdentity),
    );
    // 首开 open 的键即该 identity，建出的 bridge 同样是 remote 分支。
    const opened = await openBridge({ workspaceKey: serverWorkspaceIdentity });
    expectRemoteBridge(opened.bridge, serverWorkspaceIdentity);
    expect(opened.bridge.workspacePath).toBe(context!.serverWorkspace);
  }, 30_000);

  it("includes the current bridge target in workspace list candidates for recovery", async () => {
    // 先把 bridge 开到项目目录，再查 workspace 列表：currentBridge target 必须补入
    // 候选（仿桌面 desktop:981-1001），否则恢复链路回退 server 工作区静默丢现场。
    await openBridge({
      workspaceKey: "project-navigation",
      project: { projectId: context!.projectId, hostId: HOST_ID },
    });
    context!.terminal.sendPayload({
      zcode_type: "workspace-list-request",
      requestId: "nav-workspace-list-1",
    });
    const list = (await context!.terminal.waitForPayload(
      (payload) =>
        typeof payload === "object" &&
        payload !== null &&
        (payload as { zcode_type?: string }).zcode_type === "workspace-list-response" &&
        (payload as { requestId?: string }).requestId === "nav-workspace-list-1",
      10_000,
      "workspace-list-response",
    )) as { result: { workspaces: Array<{ workspacePath: string; label: string }> } };
    const paths = list.result.workspaces.map((workspace) => workspace.workspacePath);
    expect(paths).toContain(context!.serverWorkspace);
    expect(paths).toContain(context!.projectRoot);
  }, 30_000);

  it("surfaces fixed navigation error codes for task-not-found and host-offline", async () => {
    const notFound = await openBridge({
      workspaceKey: context!.taskIdentity,
      taskId: "no-such-task",
      taskHostId: HOST_ID,
    }).catch((error: { bridgeError?: string }) => error);
    expect(notFound.bridgeError).toBe("project.task-not-found");

    const hostOffline = await openBridge({
      workspaceKey: "remote:ssh:elsewhere:22:user:/tmp",
      taskId: "nav-e2e-task-1",
      taskHostId: "remote:ssh:elsewhere:22:user",
    }).catch((error: { bridgeError?: string }) => error);
    expect(hostOffline.bridgeError).toBe("project.host-offline");
  }, 30_000);

  // 注：project+taskId 组合请求无法经真实 payload 通道构造——shared 的
  // workspace-bridge-open schema（validation.ts:388-392）已在传输层拒绝该组合，
  // manager 侧的组合校验仅作纵深防御，e2e 不覆盖（无手机可达路径）。
});
