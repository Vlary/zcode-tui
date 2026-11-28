import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildServerRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
} from "@zcode/shared";

/**
 * Web 直连独立 Server 的本地宿主语义回归（prepareSession draft 拒绝 bug）：
 *
 * Bug：createServerHostServices 把 projectStorageHostId 装配为 server 身份（非 "local"），
 * prepareSession 的 remoteOwner 守卫与 assertRemoteTaskDirectories 只看 ownerHostId，
 * 不带 projectId 的草稿路径（Web UI 新建任务发送）被 100% 拒绝
 * project.remote-project-required；同一请求在 route() 却按本地放行，语义割裂。
 *
 * 修复：装配注入 projectOwnerScope={standaloneServer:true}（该装配的直连客户端就是
 * 持库宿主本体），route/prepareSession/远端断言共用 isLocalHostRequest 判定；
 * prepareSession/resolveSessionDirectories 出口附带与树上任务投影同构的
 * workspaceIdentity，UI 新建 tab 与会话点击的 identity 匹配得以成立。
 * 上游「控制端连被控 Host」语义（stdio Host owner 恒 local；无 scope 的
 * owner!=local 服务）必须保持拒绝。
 *
 * 注意：触发 @zcode/services（paths.ts 缓存 env）的 import 必须在
 * ZCODE_DATA_BASE_DIR 设置之后（动态 import 保证顺序，同 webRemoteControlNavigation.e2e）。
 */
const dataBaseDir = await mkdtemp(join(tmpdir(), "zcode-standalone-prepare-"));
process.env.ZCODE_DATA_BASE_DIR = dataBaseDir;

const SERVER_ID = "standalone-prepare-server";
const OWNER_HOST_ID = remoteHostIdFromWorkspaceIdentity(
  buildServerRemoteWorkspaceIdentity({ serverId: SERVER_ID, workspacePath: "/" }),
)!;

const { isLocalHostRequest, assertRemoteTaskDirectories } =
  await import("@zcode/services/project-storage");
const {
  buildStandaloneWorkspaceTargetNormalizer,
  createServerHostServices,
  disposeServiceResourcesAndWait,
} = await import("@zcode/services/node");
const servicesModule = await import("@zcode/services");
const IProjectService = servicesModule.IProjectService;
type ServiceCollection = servicesModule.ServiceCollection;

let services: ServiceCollection | undefined;

beforeAll(async () => {
  // v4.0.0 起 createServerHostServices 需要托管凭据密钥（无头环境没有 Secret Service）；
  // 按上游测试惯例（credential-security.test.ts）在隔离配置目录预置 credential-secret
  // （32–4096 字节、0600），createServerCredentialCipher 会按约定位置自动发现它。
  await mkdir(join(dataBaseDir, ".zcode", "v2"), { recursive: true });
  await writeFile(join(dataBaseDir, ".zcode", "v2", "credential-secret"), "x".repeat(40), {
    mode: 0o600,
  });
  // 真实 standalone 装配（含 projectOwnerScope 与 workspaceIdentity 注入）。
  services = (
    await createServerHostServices({
      sourceServerId: SERVER_ID,
      zcodeBuiltinProviderConfigFilePath: join(dataBaseDir, "builtin-providers.json"),
    })
  ).services;
});

afterAll(async () => {
  if (services) await disposeServiceResourcesAndWait(services);
});

describe("isLocalHostRequest（route/prepareSession/远端断言共用判定）", () => {
  it("hostId 缺省或 local 在任何装配下都是本地语义", () => {
    expect(isLocalHostRequest(OWNER_HOST_ID, undefined)).toBe(true);
    expect(isLocalHostRequest(OWNER_HOST_ID, "local")).toBe(true);
    expect(isLocalHostRequest(undefined, undefined)).toBe(true);
  });

  it("hostId 等于 owner 但无 standalone 背书时不放行（不能被请求 hostId 绕过）", () => {
    expect(isLocalHostRequest(OWNER_HOST_ID, OWNER_HOST_ID)).toBe(false);
    expect(isLocalHostRequest(OWNER_HOST_ID, OWNER_HOST_ID, {})).toBe(false);
  });

  it("standalone server 装配下 hostId 等于 owner 视为本地；其余 hostId 仍为远程", () => {
    const scope = { standaloneServer: true };
    expect(isLocalHostRequest(OWNER_HOST_ID, OWNER_HOST_ID, scope)).toBe(true);
    expect(isLocalHostRequest(OWNER_HOST_ID, "remote:host:other", scope)).toBe(false);
    expect(isLocalHostRequest(undefined, "remote:host:other")).toBe(false);
  });
});

describe("assertRemoteTaskDirectories（ownerScope 放行与上游语义保留）", () => {
  it("owner 为 local 或 standalone 装配时不拒绝无项目任务", () => {
    expect(() => assertRemoteTaskDirectories("local", null, "/tmp/w")).not.toThrow();
    expect(() =>
      assertRemoteTaskDirectories(OWNER_HOST_ID, null, "/tmp/w", [], {
        standaloneServer: true,
      }),
    ).not.toThrow();
  });

  it("owner 非 local 且无 standalone 背书时保持 remote-project-required", () => {
    expect(() => assertRemoteTaskDirectories(OWNER_HOST_ID, null, "/tmp/w")).toThrowError(
      "project.remote-project-required",
    );
  });
});

describe("standalone server prepareSession（Web 直连新建任务链路）", () => {
  it("不带 projectId 的草稿请求放行，并返回与树上投影同构的 workspaceIdentity", async () => {
    const projectService = services!.get(IProjectService)!;
    const directories = await projectService.prepareSession();
    expect(directories.projectId).toBeNull();
    expect(directories.workspacePath).toBeTruthy();
    // identity 与 readTasks backfill（buildRemoteHostWorkspaceIdentity(hostId, path)）同构，
    // UI 侧新建 tab 与树上任务点击的 identity 匹配才成立。
    expect(directories.workspaceIdentity).toBe(
      buildServerRemoteWorkspaceIdentity({
        serverId: SERVER_ID,
        workspacePath: directories.workspacePath,
      }),
    );
  });

  it("显式 local hostId 的草稿请求同样放行（Web UI 本机设备形态）", async () => {
    const projectService = services!.get(IProjectService)!;
    const directories = await projectService.prepareSession({ hostId: "local" });
    expect(directories.workspacePath).toBeTruthy();
  });
});

describe("buildStandaloneWorkspaceTargetNormalizer（agent service/processManager 归一钩子）", () => {
  const normalize = buildStandaloneWorkspaceTargetNormalizer(SERVER_ID);
  const identity = (path: string) =>
    buildServerRemoteWorkspaceIdentity({ serverId: SERVER_ID, workspacePath: path });
  const legacyIdentity = (id: string, path: string) =>
    buildServerRemoteWorkspaceIdentity({ serverId: id, workspacePath: path });

  it("无 identity 的路径形态派生当前 server identity（path key 不再拉起第二个 runtime）", () => {
    expect(normalize({ workspacePath: "/workspace" })).toEqual({
      workspacePath: "/workspace",
      workspaceIdentity: identity("/workspace"),
    });
  });

  it("已是当前 serverId 的 identity 原样保留（回归：曾在此丢 identity 剥成 path key）", () => {
    expect(
      normalize({ workspacePath: "/workspace", workspaceIdentity: identity("/workspace") }),
    ).toEqual({
      workspacePath: "/workspace",
      workspaceIdentity: identity("/workspace"),
    });
  });

  it("旧 serverId 且 identity 内嵌路径与请求路径一致时改写为当前 serverId", () => {
    expect(
      normalize({
        workspacePath: "/workspace",
        workspaceIdentity: legacyIdentity("old-server", "/workspace"),
      }),
    ).toEqual({ workspacePath: "/workspace", workspaceIdentity: identity("/workspace") });
  });

  it("ssh 等其他 remote 形态与路径不自洽的请求原样透传（保持上游隔离不变式）", () => {
    const ssh = "remote:ssh:host:22:user:/workspace";
    expect(normalize({ workspacePath: "/workspace", workspaceIdentity: ssh })).toEqual({
      workspacePath: "/workspace",
      workspaceIdentity: ssh,
    });
    expect(
      normalize({
        workspacePath: "/data/home",
        workspaceIdentity: legacyIdentity("old-server", "/workspace"),
      }),
    ).toEqual({
      workspacePath: "/data/home",
      workspaceIdentity: legacyIdentity("old-server", "/workspace"),
    });
  });
});
