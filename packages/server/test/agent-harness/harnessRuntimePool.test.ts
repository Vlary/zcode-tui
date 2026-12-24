// harnessRuntimePool 单测：同一工作区幂等实例、两工作区两实例两子进程、冷会话
// 归属索引（ownerFor/forSession）、closeAll 无残留进程（pgrep 唯一标记计数）。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandAck, CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import {
  createHarnessRuntimePool,
  type HarnessRuntimePool,
} from "../../src/agent-harness/harnessRuntimePool.js";
import type { HarnessRuntimeResolver } from "../../src/agent-harness/harnessRoutingFacade.js";

vi.setConfig({ testTimeout: 60_000 });
const execFileAsync = promisify(execFile);

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

let storeDir: string | undefined;
let markCounter = 0;
const openPools: HarnessRuntimePool[] = [];
let mark: string | undefined;

beforeEach(async () => {
  storeDir = await mkdtemp(path.join(tmpdir(), "harness-pool-test-"));
  markCounter += 1;
  // 唯一标记进子进程 argv：pgrep -f 按它精确计数，不受并行测试/其它文件的同名
  // echo-agent 进程干扰。
  mark = `mark${markCounter}${Math.random().toString(36).slice(2, 8)}`;
  // spawn 的 cwd 必须真实存在（defaultCwd 传给子进程）。
  await mkdir(path.join(storeDir, "ws-a"), { recursive: true });
  await mkdir(path.join(storeDir, "ws-b"), { recursive: true });
});

afterEach(async () => {
  for (const pool of openPools.splice(0)) await pool.closeAll();
  await rm(storeDir!, { recursive: true, force: true });
  storeDir = undefined;
  mark = undefined;
});

/** pgrep -f 唯一标记的 echo-agent 进程数（exit code 1 = 无匹配 = 0）。 */
async function echoProcessCount(poolMark: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("pgrep", ["-f", `echo-agent\\.mjs --mark=${poolMark}`]);
    return stdout.split("\n").filter((line) => line.trim() !== "").length;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return 0;
    throw error;
  }
}

function createPool(resolveIds: readonly string[]): HarnessRuntimePool {
  const pool = createHarnessRuntimePool({
    resolveHarness: (id) =>
      id !== undefined && resolveIds.includes(id)
        ? {
            id,
            name: id,
            command: process.execPath,
            args: [echoAgentPath, `--mark=${mark}`],
          }
        : undefined,
    storeDir: storeDir!,
    log: () => {},
  });
  openPools.push(pool);
  return pool;
}

let commandCounter = 0;
function envelopeOf(args: {
  type: CommandEnvelope["type"];
  payload: unknown;
  sessionId?: string | null;
}): CommandEnvelope {
  commandCounter += 1;
  return {
    commandId: `cmd_${commandCounter}`,
    clientId: "pool_test",
    sessionId: args.sessionId ?? null,
    type: args.type,
    payload: args.payload,
    issuedAt: Date.now(),
  };
}

async function createHarnessSession(
  pool: HarnessRuntimePool,
  workspace: { workspacePath: string },
): Promise<string> {
  const ack: CommandAck = await pool.forWorkspace(workspace).handleCommand(
    envelopeOf({
      type: "createSession",
      payload: { workspaceId: "ws_pool", config: { harness: { id: "echo" } } },
    }),
  );
  expect(ack.status).toBe("accepted");
  return (ack.result as { sessionId: string }).sessionId;
}

describe("harnessRuntimePool", () => {
  it("同一工作区两次 forWorkspace 返回同一实例；不同工作区各自实例", () => {
    const pool = createPool(["echo"]);
    // M3：forWorkspace 建实例前校验 workspacePath，用真实存在的目录。
    const workspaceA = {
      workspacePath: path.join(storeDir!, "ws-a"),
      workspaceIdentity: "ident-a",
    };
    const first = pool.forWorkspace(workspaceA);
    // 同 path（identity 相同或不同）→ 同一实例：identity 无法从持久化 meta.cwd
    // 恢复（见池文件头注释），实例按 workspacePath 归一缓存。
    expect(pool.forWorkspace({ ...workspaceA })).toBe(first);
    expect(
      pool.forWorkspace({
        workspacePath: path.join(storeDir!, "ws-a"),
        workspaceIdentity: "ident-b",
      }),
    ).toBe(first);
    // 不同 path → 不同实例（懒创建，尚无子进程）。
    const second = pool.forWorkspace({ workspacePath: path.join(storeDir!, "ws-b") });
    expect(second).not.toBe(first);
    expect(pool.activeWorkspaceCount()).toBe(2);
  });

  it("forWorkspace 校验 workspacePath（M3）：相对路径与不存在的目录不建实例并抛明确错误", async () => {
    const pool = createPool(["echo"]);
    const { writeFile } = await import("node:fs/promises");
    // 相对路径：harness 子进程会以它为 cwd spawn——等于在不可信目录下解析命令。
    expect(() => pool.forWorkspace({ workspacePath: "relative/ws" })).toThrow(
      /must be an absolute path/u,
    );
    // 目录不存在：spawn 必败，提前拒绝。
    expect(() => pool.forWorkspace({ workspacePath: path.join(storeDir!, "missing-ws") })).toThrow(
      /does not exist/u,
    );
    // 文件（非目录）同样拒绝。
    const filePath = path.join(storeDir!, "plain-file.txt");
    await writeFile(filePath, "x", "utf8");
    expect(() => pool.forWorkspace({ workspacePath: filePath })).toThrow(/is not a directory/u);
    // 校验失败不建实例。
    expect(pool.activeWorkspaceCount()).toBe(0);
  });

  it("实例上限（S1b）：超过 maxInstances 再新建工作区抛明确错误", async () => {
    const { mkdir } = await import("node:fs/promises");
    const pool = createHarnessRuntimePool({
      resolveHarness: () => undefined,
      storeDir: storeDir!,
      maxInstances: 2,
      log: () => {},
    });
    openPools.push(pool);
    const wsC = path.join(storeDir!, "ws-c");
    await mkdir(wsC, { recursive: true }); // 先过 M3 的目录校验，只触发上限错误。
    pool.forWorkspace({ workspacePath: path.join(storeDir!, "ws-a") });
    pool.forWorkspace({ workspacePath: path.join(storeDir!, "ws-b") });
    expect(() => pool.forWorkspace({ workspacePath: wsC })).toThrow(
      /instance limit reached \(2\)/u,
    );
    expect(pool.activeWorkspaceCount()).toBe(2);
  });

  it("空实例回收（S1a）：createSession 失败后 releaseIfEmpty 回收；有会话的实例保留", async () => {
    const pool = createPool(["echo"]);
    const workspace = { workspacePath: path.join(storeDir!, "ws-a") };
    const runtime = pool.forWorkspace(workspace);
    // createSession 失败（未知 harness id → harnessNotFound failed ACK，实例无会话）。
    const ack = await runtime.handleCommand(
      envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws_pool", config: { harness: { id: "missing" } } },
      }),
    );
    expect(ack.status).toBe("failed");
    expect(pool.activeWorkspaceCount()).toBe(1);
    // 该实例没有任何会话 → 回收（closeAll + 移出缓存）。
    await expect(pool.releaseIfEmpty(workspace.workspacePath)).resolves.toBe(true);
    expect(pool.activeWorkspaceCount()).toBe(0);
    // 再次 forWorkspace 是全新实例。
    expect(pool.forWorkspace(workspace)).not.toBe(runtime);
    // 有会话的实例不回收：建一个真实会话后再 releaseIfEmpty → false、实例保留。
    const sessionId = await createHarnessSession(pool, workspace);
    await expect(pool.releaseIfEmpty(workspace.workspacePath)).resolves.toBe(false);
    expect(pool.activeWorkspaceCount()).toBe(1);
    expect(pool.forWorkspace(workspace).isHarnessSession(sessionId)).toBe(true);
    // 未创建过的工作区：releaseIfEmpty 幂等返回 false。
    await expect(pool.releaseIfEmpty(path.join(storeDir!, "ws-b"))).resolves.toBe(false);
  });

  it("两个工作区两个实例、两个子进程；closeAll 后无残留进程", async () => {
    const pool = createPool(["echo"]);
    const workspaceA = { workspacePath: path.join(storeDir!, "ws-a") };
    const workspaceB = { workspacePath: path.join(storeDir!, "ws-b") };
    const sessionA = await createHarnessSession(pool, workspaceA);
    const sessionB = await createHarnessSession(pool, workspaceB);
    expect(pool.forWorkspace(workspaceA)).not.toBe(pool.forWorkspace(workspaceB));
    expect(pool.activeWorkspaceCount()).toBe(2);
    // 各实例自己的会话表：A/B 的会话互相不可见。
    expect(pool.forWorkspace(workspaceA).isHarnessSession(sessionA)).toBe(true);
    expect(pool.forWorkspace(workspaceA).isHarnessSession(sessionB)).toBe(false);
    // 两个实例各自的 harness 子进程（连接按实例单例）。
    await vi.waitFor(async () => expect(await echoProcessCount(mark!)).toBe(2));
    await pool.closeAll();
    await vi.waitFor(async () => expect(await echoProcessCount(mark!)).toBe(0));
  });

  it("复审 N1：内部监听入口不计入 activeSubscriptions；路由层订阅计入、摘除与删除会话后归零", async () => {
    const pool = createPool(["echo"]);
    const workspace = { workspacePath: path.join(storeDir!, "ws-a") };
    const sessionId = await createHarnessSession(pool, workspace);
    const instance = pool.workspaceInstances()[0]!.runtime;
    // 创建会话后无任何路由层订阅：计数为 0（此前任务索引同步器经 subscribe 挂上
    // 常驻 listener 会把这个数字顶成 1，空闲回收永不生效）。
    expect(instance.activity().activeSubscriptions).toBe(0);
    // 内部 listener（任务索引同步器的挂载方式）：触发语义不变，但不推进计数。
    const internal = (): void => {};
    instance.subscribeInternal(sessionId, internal);
    expect(instance.activity().activeSubscriptions).toBe(0);
    // 路由层下行订阅：计入；摘除后归零。
    const routed = (): void => {};
    instance.subscribe(sessionId, routed);
    expect(instance.activity().activeSubscriptions).toBe(1);
    instance.unsubscribe(sessionId, routed);
    expect(instance.activity().activeSubscriptions).toBe(0);
    // 内部 listener 的摘除（任务索引同步器删除会话时的路径）。
    instance.unsubscribeInternal(sessionId, internal);
    // 删除会话后实例变空 → releaseIfEmpty 可回收（空实例不再无限滞留）。
    await instance.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
    await expect(pool.releaseIfEmpty(workspace.workspacePath)).resolves.toBe(true);
    expect(pool.activeWorkspaceCount()).toBe(0);
  });

  it("冷会话归属：新池 warmup 后 forSession 解析到原工作区实例并可 loadPersisted", async () => {
    const firstPool = createPool(["echo"]);
    const workspaceA = { workspacePath: path.join(storeDir!, "ws-a"), workspaceIdentity: "id-a" };
    const sessionId = await createHarnessSession(firstPool, workspaceA);
    await firstPool.closeAll();

    const secondPool = createPool(["echo"]);
    expect(secondPool.isHarnessSession(sessionId)).toBe(false);
    await secondPool.warmup();
    // 归属索引：冷会话解析到同一工作区键的实例（懒创建）。
    const resolved = secondPool.forSession(sessionId);
    expect(resolved).toBeDefined();
    expect(resolved).toBe(secondPool.forWorkspace(workspaceA));
    expect(secondPool.isHarnessSession(sessionId)).toBe(true);
    // loadPersisted 冷恢复读回快照（H1 收尾后的合法快照）。
    const snapshot = await resolved!.loadPersisted(sessionId);
    expect(snapshot?.sessionId).toBe(sessionId);
    // 已删除的会话不留在索引里（onSessionDeleted 同步维护）。
    await resolved!.handleCommand(envelopeOf({ type: "deleteSession", payload: {}, sessionId }));
    expect(secondPool.isHarnessSession(sessionId)).toBe(false);
    expect(secondPool.listSessionIds()).not.toContain(sessionId);
  });

  it("结构化满足 HarnessRuntimeResolver（facade 可直接注入池）", async () => {
    const pool = createPool(["echo"]);
    const resolver: HarnessRuntimeResolver = pool;
    const realDir = path.join(storeDir!, "ws-a");
    expect(resolver.forWorkspace({ workspacePath: realDir })).toBe(
      pool.forWorkspace({ workspacePath: realDir }),
    );
    expect(resolver.isHarnessSession("sess_nope")).toBe(false);
    expect(resolver.queryAck(null, "cmd_missing")).toBeUndefined();
    await expect(resolver.warmup()).resolves.toBeUndefined();
    expect(resolver.hasWarmupSettled()).toBe(true);
    expect(resolver.forSession("sess_nope")).toBeUndefined();
    // S1：releaseIfEmpty 也在解析器结构里（facade 的 createSession 失败路径调用）。
    await expect(resolver.releaseIfEmpty!(path.join(storeDir!, "ws-b"))).resolves.toBe(false);
  });
});
