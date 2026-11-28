import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  buildServerRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
  ZCODE_APP_VERSION_ENV,
  ZCODE_VERSION,
} from "@zcode/shared";

/**
 * serverId 稳定性守卫回归（2026-11-23 workspace 归属修复·防再发）：
 * workspace identity 内嵌 serverId，hostname 兜底在容器重建后漂移会让全部历史
 * 任务 not owned。守卫三条：①hostname 兜底+已有任务库拒绝；②数据卷固化 server-id
 * 与当前解析不一致拒绝；③库内 remote:server:<旧id> 残留告警（返回 null 不阻断）。
 */

// http.ts 传递 import @zcode/services（paths.ts 缓存 env），必须先设置数据目录。
const guardDataBaseDir = await mkdtemp(join(tmpdir(), "zcode-server-id-guard-data-"));
process.env.ZCODE_DATA_BASE_DIR = guardDataBaseDir;

const { assertStableHttpServerIdentity, ensureStandaloneAgentAppVersion } =
  await import("../src/http.js");

const configs: string[] = [];
async function newConfigDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-server-id-guard-"));
  configs.push(dir);
  return dir;
}

afterAll(() => {
  // 临时目录由 OS 清理策略回收；这里只断开 sqlite 句柄（db 在用例内 close）。
});

describe("assertStableHttpServerIdentity", () => {
  it("全新数据目录：首次启动固化 serverId 并放行", async () => {
    const configDir = await newConfigDir();
    const rejection = await assertStableHttpServerIdentity({
      serverId: "fixed-server",
      source: "env",
      getAppConfigDir: () => configDir,
    });
    expect(rejection).toBeNull();
    const { readFileSync, existsSync } = await import("node:fs");
    expect(existsSync(join(configDir, "server-id"))).toBe(true);
    expect(readFileSync(join(configDir, "server-id"), "utf8").trim()).toBe("fixed-server");
  });

  it("hostname 兜底 + 已有任务库：拒绝启动并提示 ZCODE_SERVER_ID", async () => {
    const configDir = await newConfigDir();
    // 预置任务库文件（守卫只检查存在性，不读表）。
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(configDir, "v2"), { recursive: true });
    writeFileSync(join(configDir, "v2", "tasks-index.sqlite"), "");
    const rejection = await assertStableHttpServerIdentity({
      serverId: "container-hostname-a",
      source: "hostname",
      getAppConfigDir: () => configDir,
    });
    expect(rejection).toMatch(/ZCODE_SERVER_ID/);
    expect(rejection).toMatch(/hostname/);
  });

  it("hostname 兜底但全新数据目录：允许首次启动（固化后下次漂移会被拒）", async () => {
    const configDir = await newConfigDir();
    const rejection = await assertStableHttpServerIdentity({
      serverId: "container-hostname-b",
      source: "hostname",
      getAppConfigDir: () => configDir,
    });
    expect(rejection).toBeNull();
    const second = await assertStableHttpServerIdentity({
      serverId: "container-hostname-rebuilt",
      source: "hostname",
      getAppConfigDir: () => configDir,
    });
    expect(second).toMatch(/serverId 漂移/);
    expect(second).toMatch(/container-hostname-b/);
  });

  it("数据卷已固化 serverId：env 改成不同值时拒绝", async () => {
    const configDir = await newConfigDir();
    await assertStableHttpServerIdentity({
      serverId: "first-id",
      source: "env",
      getAppConfigDir: () => configDir,
    });
    const rejection = await assertStableHttpServerIdentity({
      serverId: "second-id",
      source: "env",
      getAppConfigDir: () => configDir,
    });
    expect(rejection).toMatch(/first-id/);
    expect(rejection).toMatch(/second-id/);
  });

  it("任务库存在旧 serverId 身份：放行（返回 null），由调用方读 console.warn 提示迁移", async () => {
    const configDir = await newConfigDir();
    await assertStableHttpServerIdentity({
      serverId: "current-id",
      source: "env",
      getAppConfigDir: () => configDir,
    });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(configDir, "v2"), { recursive: true });
    const db = new DatabaseSync(join(configDir, "v2", "tasks-index.sqlite"));
    const staleOwner = remoteHostIdFromWorkspaceIdentity(
      buildServerRemoteWorkspaceIdentity({ serverId: "stale-id", workspacePath: "/" }),
    )!;
    db.exec(`CREATE TABLE hosts (host_id TEXT PRIMARY KEY);
      CREATE TABLE projects (id TEXT PRIMARY KEY, host_id TEXT);
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY, host_id TEXT, workspace_key TEXT);
      CREATE TABLE task_group_admissions (task_id TEXT PRIMARY KEY, workspace_key TEXT);
      INSERT INTO hosts VALUES ('local'), ('${staleOwner}');
      INSERT INTO tasks VALUES ('t1', '${staleOwner}', '${buildServerRemoteWorkspaceIdentity({
        serverId: "stale-id",
        workspacePath: "/workspace",
      })}');
      INSERT INTO tasks VALUES ('t2', 'remote:server:current-id', '${buildServerRemoteWorkspaceIdentity(
        { serverId: "current-id", workspacePath: "/workspace" },
      )}');`);
    db.close();
    const rejection = await assertStableHttpServerIdentity({
      serverId: "current-id",
      source: "env",
      getAppConfigDir: () => configDir,
    });
    expect(rejection).toBeNull();
  });
});

/**
 * ensureStandaloneAgentAppVersion 回归（2026-11-28 Start Plan 空回复修复）：
 * standalone server 入口不经上游 zcode-server-cli core.ts，必须自己写入
 * ZCODE_APP_VERSION，否则 Agent 请求头自报 CLI 包版本，按客户端版本拦截的网关
 * 会让 Start Plan 返回 200 空内容。上游语义是无条件写入编译期版本，用自定义 env
 * 对象验证，不依赖 process.env 真实状态。
 */
describe("ensureStandaloneAgentAppVersion", () => {
  it("未设置 ZCODE_APP_VERSION 时写入编译期版本", () => {
    const env: NodeJS.ProcessEnv = {};
    ensureStandaloneAgentAppVersion(env);
    expect(env[ZCODE_APP_VERSION_ENV]).toBe(ZCODE_VERSION);
  });

  it("已有旧值时也被无条件改写为编译期版本", () => {
    const env: NodeJS.ProcessEnv = { [ZCODE_APP_VERSION_ENV]: "0.18.0" };
    ensureStandaloneAgentAppVersion(env);
    expect(env[ZCODE_APP_VERSION_ENV]).toBe(ZCODE_VERSION);
  });
});
