// harness 任务索引同步器单测（阶段 2b-2）。
// 用真实 TaskIndexRepo（临时 sqlite）+ 可控快照的假 runtime + 记录广播的假函数，
// 锁定登记/持续同步/重命名保护/删除/批量删除/冷会话订阅/dispose 的行为契约；
// 纯 runtime 侧的冷会话删除修复用真实 runtime + 真实 store 证明（不拉子进程）。
import { mkdtemp, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandEnvelope, ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import type {
  HarnessSessionMeta,
  HarnessSessionStore,
} from "../../src/agent-harness/sessionStore.js";
import { createHarnessSessionStore } from "../../src/agent-harness/sessionStore.js";
import { createHarnessRuntime } from "../../src/agent-harness/harnessRuntime.js";
import type { HarnessRuntime } from "../../src/agent-harness/harnessRuntime.js";
import {
  createHarnessTaskIndexSync,
  type HarnessTaskIndexWorkspace,
} from "../../src/agent-harness/harnessTaskIndex.js";
import { harnessDisplayTitle } from "../../src/agent-harness/harnessTaskRow.js";

vi.setConfig({ testTimeout: 30_000 });

interface TaskIndexRepoLike {
  getTaskMeta(target: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<{
    taskId: string;
    title: string;
    status?: string;
    harness?: { id: string; name?: string };
    createdAt: number;
    updatedAt: number;
  } | null>;
  applyCliFacts(params: {
    meta: Record<string, unknown>;
    titleSource?: string;
    lastOutcome?: "completed" | "interrupted" | "error";
    deleted?: boolean;
  }): Promise<unknown>;
  applyCliDeletion(target: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }): Promise<void>;
  listDeletedTaskIds(params: { workspacePath: string }): Promise<string[]>;
  close(): void;
}

let dataDir: string;
let repo: TaskIndexRepoLike;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "zcode-harness-task-index-"));
  const { TaskIndexRepo } = await import("@zcode/services/node");
  repo = new TaskIndexRepo(undefined, undefined, path.join(dataDir, "tasks-index.db"));
});

afterEach(async () => {
  repo.close();
  // S5 的冷恢复收尾（endTurn 后落盘）是异步追加：rm 撞上在途写入会 ENOTEMPTY，
  // 等一拍重试一次。
  await rm(dataDir, { recursive: true, force: true }).catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await rm(dataDir, { recursive: true, force: true });
  });
});

// ── 测试夹具 ──

interface SnapshotSpec {
  title?: string;
  titleSource?: "default" | "generated" | "custom";
  phase?: ConversationSnapshot["control"]["phase"];
  seq?: number;
  harness?: { id: string; name?: string };
  lastError?: { source: string; code: string; message: string } | null;
}

function snapshotOf(spec: SnapshotSpec): ConversationSnapshot {
  return {
    sessionId: "sess_x",
    seq: spec.seq ?? 0,
    revision: 0,
    logEpoch: "epoch",
    meta: { title: spec.title ?? "", titleSource: spec.titleSource ?? "default" },
    control: {
      phase: spec.phase ?? "draft",
      lastError: spec.lastError ?? null,
    },
    config: { harness: spec.harness },
    rows: { window: [] },
    usage: { cumulative: {}, contextWindow: null },
    pendingInteractions: [],
  } as unknown as ConversationSnapshot;
}

interface FakeRuntimeSpec {
  sessionId: string;
  snapshot: ConversationSnapshot;
  meta?: HarnessSessionMeta;
  lastActivityAt?: number;
}

function createFakeRuntime(spec: FakeRuntimeSpec): HarnessRuntime & {
  listeners: Set<() => void>;
  setSnapshot(next: ConversationSnapshot): void;
} {
  const listeners = new Set<() => void>();
  let snapshot = spec.snapshot;
  const runtime = {
    listeners,
    setSnapshot(next: ConversationSnapshot): void {
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe: (_sessionId: string, listener: () => void) => listeners.add(listener),
    unsubscribe: (_sessionId: string, listener: () => void) => listeners.delete(listener),
    getSnapshot: () => snapshot,
    getSessionMeta: () => spec.meta,
    getLastActivityAt: () => spec.lastActivityAt,
    statSessionBytes: async () => 42,
    isHarnessSession: (sessionId: string) => sessionId === spec.sessionId,
  };
  return runtime as HarnessRuntime & typeof runtime;
}

function metaOf(sessionId: string, harnessId = "echo"): HarnessSessionMeta {
  return {
    type: "meta",
    sessionId,
    harnessId,
    harnessName: "Echo",
    cwd: "/tmp/ws",
    createdAt: 1_000,
    title: "",
    titleSource: "default",
  };
}

interface BroadcastRecord {
  taskId?: string;
  workspaceIdentity?: string;
  reason: string;
  title?: string;
  status?: string;
  unreadSignal?: string;
  metaHarness?: { id: string; name?: string };
}

function createHarness(deps: {
  workspace: HarnessTaskIndexWorkspace;
  runtimes: Map<string, ReturnType<typeof createFakeRuntime>>;
  /** 流式期间纯 seq 推进写行的最小间隔（毫秒）；缺省用生产值 2000。 */
  seqFlushIntervalMs?: number;
}) {
  const broadcasts: BroadcastRecord[] = [];
  const readyEvents: Array<{ sessionId: string; failed: boolean }> = [];
  /** 穿过同步器落到 inner（路由层）的 reconcile sessionIds（H2 拦截的观测面）。 */
  const reconcileCalls: string[][] = [];
  const commandAcks = new Map<string, unknown>();
  /** applyCliFacts 调用计数（「只在变化时写行」契约的直接观测面）。 */
  let writeCount = 0;
  let counter = 0;
  const countingRepo = new Proxy(repo, {
    get(target, property) {
      if (property === "applyCliFacts") {
        return async (...args: Parameters<TaskIndexRepoLike["applyCliFacts"]>) => {
          writeCount += 1;
          return (
            target.applyCliFacts as unknown as (
              ...a: Parameters<TaskIndexRepoLike["applyCliFacts"]>
            ) => Promise<unknown>
          )(...args);
        };
      }
      return Reflect.get(target, property, target);
    },
  });
  const service = createHarnessTaskIndexSync({
    ...(deps.seqFlushIntervalMs !== undefined
      ? { seqFlushIntervalMs: deps.seqFlushIntervalMs }
      : {}),
    pool: {
      forSession: (sessionId) => deps.runtimes.get(sessionId),
      isHarnessSession: (sessionId) =>
        typeof sessionId === "string" && deps.runtimes.has(sessionId),
    },
    inner: {
      sendConversationCommandV4: async (params: {
        envelope: { commandId: string; type: string; sessionId?: string | null };
      }) => {
        const fallbackAck = {
          commandId: params.envelope.commandId,
          status: "accepted",
          revisionAtDecision: 0,
        };
        return (
          (commandAcks.get(`${params.envelope.type}:${params.envelope.sessionId ?? ""}`) as
            | Record<string, unknown>
            | undefined) ?? fallbackAck
        );
      },
      subscribeConversationV4: async () => ({
        ack: { subscriptionId: "sub_1", mode: "snapshot", logEpoch: "epoch" },
      }),
      previewSessionDeletions: async (params: { items: Array<{ sessionId: string }> }) => ({
        results: params.items.map((item) => ({
          preview: {
            sessionId: item.sessionId,
            revision: "base:0",
            sessionIds: [item.sessionId],
            forks: [],
            retainedArtifacts: [],
            deletedFiles: 7,
            incomplete: false,
            completed: true,
          },
        })),
      }),
      executeSessionDeletion: async (params: { sessionId: string }) => ({
        sessionId: params.sessionId,
        status: "deleted",
        sessionIds: [params.sessionId],
        retainedArtifacts: 0,
      }),
      reconcileSessionsIndexV4: async (params: { sessionIds: string[] }) => {
        reconcileCalls.push(params.sessionIds);
        return { sessions: [] };
      },
    },
    taskIndexRepo: countingRepo as unknown as Parameters<
      typeof createHarnessTaskIndexSync
    >[0]["taskIndexRepo"],
    emitChanged: (target, meta, reason, options) => {
      broadcasts.push({
        taskId: target.taskId,
        workspaceIdentity: target.workspaceIdentity,
        reason,
        title: meta?.title,
        status: meta?.status,
        unreadSignal: options?.unreadSignal,
        metaHarness: meta?.harness,
      });
    },
    notifyReady: (target, outcome) => {
      readyEvents.push({ sessionId: target.sessionId, failed: outcome.failed });
    },
    log: () => {},
  });
  const envelopeOf = (type: string, extra: Record<string, unknown> = {}) => {
    counter += 1;
    return { commandId: `cmd_${counter}`, clientId: "test", type, ...extra };
  };
  return {
    service,
    broadcasts,
    readyEvents,
    reconcileCalls,
    commandAcks,
    envelopeOf,
    getWriteCount: () => writeCount,
  };
}

// ── 用例 ──

/** listener 的写链是异步排队的；让出几个 macrotask 等当前周转排空。 */
async function settle(turns = 6): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("harness 任务索引同步器", () => {
  it("createSession ACK 后写首行（meta 含 harness/workspaceIdentity）并广播 task_created（界面草稿首发不经过 adapter）", async () => {
    const sessionId = "sess_create_1";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ harness: { id: "echo", name: "Echo" } }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws", workspaceIdentity: "wi-1" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    harness.commandAcks.set("createSession:", {
      commandId: "cmd",
      status: "accepted",
      revisionAtDecision: 0,
      result: { type: "createSession", sessionId },
    });
    await harness.service.sendConversationCommandV4({
      workspacePath: "/tmp/ws",
      workspaceIdentity: "wi-1",
      envelope: harness.envelopeOf("createSession", {
        sessionId: null,
        payload: { config: { harness: { id: "echo" } } },
      }),
    } as never);
    const meta = await repo.getTaskMeta({
      workspacePath: "/tmp/ws",
      workspaceIdentity: "wi-1",
      taskId: sessionId,
    });
    expect(meta).not.toBeNull();
    expect(meta!.harness).toEqual({ id: "echo", name: "Echo" });
    expect(meta!.createdAt).toBe(1_000);
    expect(meta!.updatedAt).toBe(1_500);
    expect(meta!.status).toBeUndefined(); // draft 无结果状态
    // Web 界面草稿首发是直发 V4 createSession、不经过 task adapter：新任务进侧栏全靠
    // 这次广播。（经 adapter 的 createTask 路径会再多一次，UI 对重复的创建事件幂等。）
    expect(harness.broadcasts).toHaveLength(1);
    expect(harness.broadcasts[0]).toMatchObject({
      taskId: sessionId,
      reason: "task_created",
    });
  });

  it("复审 N1：登记走 subscribeInternal（内部监听入口）；删除时按保存的实例引用摘除", async () => {
    const sessionId = "sess_n1";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ harness: { id: "echo", name: "Echo" } }),
      meta: metaOf(sessionId),
    });
    const calls: string[] = [];
    const subscribe = runtime.subscribe.bind(runtime);
    const unsubscribe = runtime.unsubscribe.bind(runtime);
    // spy：记录同步器实际走的挂载/摘除入口（生产池包装实例提供内部入口；fake 也
    // 提供以验证入口选择）。
    const spied = Object.assign(runtime, {
      subscribe: (id: string, listener: () => void): void => {
        calls.push("subscribe");
        subscribe(id, listener);
      },
      subscribeInternal: (id: string, listener: () => void): void => {
        calls.push("subscribeInternal");
        subscribe(id, listener);
      },
      unsubscribeInternal: (id: string, listener: () => void): void => {
        calls.push("unsubscribeInternal");
        unsubscribe(id, listener);
      },
    }) as typeof runtime;
    const runtimes = new Map([[sessionId, spied as unknown as HarnessRuntime]]);
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes,
    });
    // 登记（createSession ACK 路径）：attachListener 必须走内部入口（不计入活动
    // 订阅），普通 subscribe 不被触达。
    harness.commandAcks.set("createSession:", {
      commandId: "cmd",
      status: "accepted",
      revisionAtDecision: 0,
      result: { type: "createSession", sessionId },
    });
    await harness.service.sendConversationCommandV4({
      workspacePath: "/tmp/ws",
      envelope: harness.envelopeOf("createSession", {
        sessionId: null,
        payload: { config: { harness: { id: "echo" } } },
      }),
    } as never);
    await settle();
    expect(calls).toContain("subscribeInternal");
    expect(calls).not.toContain("subscribe");
    // 删除路径：先把实例从池解析中移除（模拟「删除后 forSession 已解析不到」——
    // N1 根因之二：此前 detachListener 重新解析会静默漏摘），listener 仍必须被摘。
    runtimes.delete(sessionId);
    harness.commandAcks.set(`deleteSession:${sessionId}`, {
      commandId: "cmd",
      status: "accepted",
      revisionAtDecision: 0,
    });
    await harness.service.sendConversationCommandV4({
      workspacePath: "/tmp/ws",
      envelope: harness.envelopeOf("deleteSession", { sessionId, payload: {} }),
    } as never);
    await settle();
    expect(calls).toContain("unsubscribeInternal");
    // 行也随删除清理（removeRow 的 tombstone 语义在其它用例锁定，这里看删除完成）。
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId })).toBeNull();
  });

  it("标题变化只在变化时写一次：两次相同快照零写入；纯 seq 推进只写行不广播", async () => {
    const sessionId = "sess_title_1";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ title: "", phase: "running", seq: 1 }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    // 登记（订阅路径）。
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    const writesAfterRegister = harness.broadcasts.length;
    const writesBefore = harness.getWriteCount();
    // 两次相同快照：listener 触发不产生任何新写入（applyCliFacts 零调用）。
    runtime.setSnapshot(snapshotOf({ title: "", phase: "running", seq: 1 }));
    runtime.setSnapshot(snapshotOf({ title: "", phase: "running", seq: 1 }));
    await settle();
    expect(harness.broadcasts).toHaveLength(writesAfterRegister);
    expect(harness.getWriteCount()).toBe(writesBefore);
    // 标题变化：一次写行 + 一次 task_title_changed 广播。
    runtime.setSnapshot(snapshotOf({ title: "新标题", phase: "running", seq: 2 }));
    await settle();
    expect(harness.broadcasts).toHaveLength(writesAfterRegister + 1);
    expect(harness.getWriteCount()).toBe(writesBefore + 1);
    expect(harness.broadcasts.at(-1)).toMatchObject({
      reason: "task_title_changed",
      title: "新标题",
    });
    const meta = await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId });
    expect(meta!.title).toBe("新标题");
  });

  it("running → 终态：状态/lastOutcome 落行、notifyReady failed 取值正确、未读信号按相位裁决", async () => {
    const sessionId = "sess_term_1";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ phase: "draft", seq: 0 }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    // running：状态随事件 payload 携带（持久行 status 只表达终态，见 rowToMeta）。
    runtime.setSnapshot(snapshotOf({ phase: "running", seq: 1 }));
    await settle();
    expect(harness.broadcasts.at(-1)).toMatchObject({
      reason: "task_status_changed",
      status: "running",
    });
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId })).toMatchObject({
      updatedAt: 1_500,
    });
    // completedSuccess：completed + ready(failed:false) + 未读信号。
    runtime.setSnapshot(snapshotOf({ phase: "completedSuccess", seq: 2 }));
    await settle();
    expect(harness.broadcasts.at(-1)).toMatchObject({
      reason: "task_status_changed",
      status: "completed",
      unreadSignal: "background_terminal",
    });
    expect(harness.readyEvents).toEqual([{ sessionId, failed: false }]);
    const completedMeta = await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId });
    expect(completedMeta).toMatchObject({ status: "completed", updatedAt: 1_500 });
    // error：error + ready(failed:true) + 未读信号 + lastError 随行可读。
    // （真实 turn 序列 terminal 之间必经 running；ready 边界按「非终态 → 终态」触发。）
    runtime.setSnapshot(snapshotOf({ phase: "running", seq: 3 }));
    await settle();
    runtime.setSnapshot(
      snapshotOf({
        phase: "error",
        seq: 4,
        lastError: { source: "harness", code: "E1", message: "boom" },
      }),
    );
    await settle();
    expect(harness.broadcasts.at(-1)).toMatchObject({
      reason: "task_status_changed",
      status: "error",
      unreadSignal: "background_terminal",
    });
    expect(harness.readyEvents.at(-1)).toEqual({ sessionId, failed: true });
    // completedInterrupted：不制造未读信号（用户主动停止不打红点）。
    runtime.setSnapshot(snapshotOf({ phase: "running", seq: 5 }));
    await settle();
    runtime.setSnapshot(snapshotOf({ phase: "completedInterrupted", seq: 6 }));
    await settle();
    expect(harness.broadcasts.at(-1)).toMatchObject({
      reason: "task_status_changed",
      status: "completed",
    });
    expect(harness.broadcasts.at(-1)!.unreadSignal).toBeUndefined();
    expect(harness.readyEvents.at(-1)).toEqual({ sessionId, failed: false });
  });

  it("手动重命名后自动标题不覆盖（titleSource custom 的 repo 保护 + ACK 写行）", async () => {
    const sessionId = "sess_rename_1";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ title: "", phase: "completedSuccess", seq: 1 }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    // rename ACK：投影 meta 已是 custom 标题；命令路径 force 写行 + task_title_changed。
    runtime.setSnapshot(
      snapshotOf({ title: "手动名", titleSource: "custom", phase: "completedSuccess", seq: 2 }),
    );
    await harness.service.sendConversationCommandV4({
      workspacePath: "/tmp/ws",
      envelope: harness.envelopeOf("renameSession", {
        sessionId,
        payload: { title: "手动名" },
      }),
    } as never);
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId })).toMatchObject({
      title: "手动名",
    });
    // repo 的 SQL 保护直证：custom 之后 default/generated 来源的写行不覆盖标题。
    await repo.applyCliFacts({
      meta: {
        taskId: sessionId,
        traceId: "t",
        title: "自动名",
        workspacePath: "/tmp/ws",
        createdAt: 1_000,
        updatedAt: 2_000,
        mode: "default",
        provider: "glm",
      },
      titleSource: "generated",
    });
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId })).toMatchObject({
      title: "手动名",
    });
    // ACK 写行与 listener 路径经广播签名去重：rename 只产生一次 task_title_changed。
    const renameBroadcasts = harness.broadcasts.filter((b) => b.reason === "task_title_changed");
    expect(renameBroadcasts).toHaveLength(1);
    expect(renameBroadcasts[0]).toMatchObject({ title: "手动名" });
  });

  it("删除：applyCliDeletion + task_deleted + 取消登记（listener 不再写行）", async () => {
    const sessionId = "sess_del_1";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ phase: "completedSuccess", seq: 1 }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    await harness.service.sendConversationCommandV4({
      workspacePath: "/tmp/ws",
      envelope: harness.envelopeOf("deleteSession", { sessionId, payload: {} }),
    } as never);
    expect(harness.broadcasts.at(-1)).toMatchObject({ reason: "task_deleted", taskId: sessionId });
    // 行 tombstone：getTaskMeta 视已删为 null。
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId })).toBeNull();
    const deleted = await repo.listDeletedTaskIds({ workspacePath: "/tmp/ws" });
    expect(deleted).toContain(sessionId);
    // 取消登记：listener 再触发不产生新广播。
    const broadcastsBefore = harness.broadcasts.length;
    runtime.setSnapshot(snapshotOf({ phase: "completedSuccess", seq: 99 }));
    expect(harness.broadcasts).toHaveLength(broadcastsBefore);
  });

  it("批量删除混入 harness ID：非 harness 交 base、harness 部分自处理、结果按请求顺序", async () => {
    const harnessId = "sess_batch_h";
    const baseId = "sess_batch_b";
    const runtime = createFakeRuntime({
      sessionId: harnessId,
      snapshot: snapshotOf({ phase: "completedSuccess", seq: 1 }),
      meta: metaOf(harnessId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[harnessId, runtime]]),
    });
    // 预览：harness 项不进 base；结果顺序 = 请求顺序。
    const preview = await harness.service.previewSessionDeletions!({
      items: [
        { sessionId: baseId, workspace: "/tmp/ws" },
        { sessionId: harnessId, workspace: "/tmp/ws" },
      ],
    } as never);
    expect(preview.results).toHaveLength(2);
    expect(preview.results[0]).toMatchObject({ preview: { sessionId: baseId } });
    expect(preview.results[1]).toMatchObject({ preview: { sessionId: harnessId } });
    const harnessPreview = (preview.results[1] as { preview: { deletedFiles: number } }).preview;
    expect(harnessPreview.deletedFiles).toBe(42);
    // 执行：harness 项走命令删除链（行 tombstone），base 项透传。
    // workspace 形状 = v4SessionDeletionParamsSchema 的 directorySchema（对象）。
    const execute = await harness.service.executeSessionDeletion!({
      sessionId: harnessId,
      workspace: { workspacePath: "/tmp/ws" },
      revision: "harness:42",
      operationId: "op_1",
    } as never);
    expect(execute).toMatchObject({ sessionId: harnessId, status: "deleted" });
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: harnessId })).toBeNull();
    // 全非 harness：与 base 原行为一致（参数原样透传、结果原样返回）。
    const allBase = await harness.service.previewSessionDeletions!({
      items: [{ sessionId: baseId, workspace: "/tmp/ws" }],
    } as never);
    expect(allBase.results).toEqual([
      { preview: expect.objectContaining({ sessionId: baseId, deletedFiles: 7 }) },
    ]);
  });

  it("冷会话首次 subscribeConversationV4 触发登记与首行；行已存在时不重复广播", async () => {
    const sessionId = "sess_cold_1";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ title: "历史", harness: { id: "echo", name: "Echo" }, seq: 5 }),
      meta: metaOf(sessionId),
      lastActivityAt: 3_000,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    expect(harness.broadcasts).toHaveLength(1);
    expect(harness.broadcasts[0]).toMatchObject({ reason: "task_created", title: "历史" });
    const meta = await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId });
    expect(meta).toMatchObject({ title: "历史", updatedAt: 3_000, harness: { id: "echo" } });
    // 行已存在的再次订阅：只登记，不重复广播 task_created。
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    expect(harness.broadcasts).toHaveLength(1);
  });

  it("dispose 后 listener 归零且幂等", async () => {
    const sessionId = "sess_dispose_1";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ phase: "draft", seq: 0 }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    expect(runtime.listeners.size).toBe(1);
    harness.service.dispose();
    expect(runtime.listeners.size).toBe(0);
    harness.service.dispose(); // 幂等
    expect(runtime.listeners.size).toBe(0);
  });
});

// ── runtime 冷会话删除修复（真实 runtime + 真实 store，不拉子进程）──

/** 手写一个最小 syncer（真实 runtime + 真实 repo；inner 像路由层一样转交 runtime）。 */
function createRealRuntimeHarness(args: {
  runtime: HarnessRuntime;
  workspacePath: string;
  /** 池级归属判定（生产里 pool.warmup 在装配时已落定，测试用静态判定模拟）。 */
  isHarnessSession(sessionId: string): boolean;
}) {
  const broadcasts: BroadcastRecord[] = [];
  const innerReconcileCalls: string[][] = [];
  const service = createHarnessTaskIndexSync({
    pool: {
      forSession: () => args.runtime,
      isHarnessSession: args.isHarnessSession,
    },
    inner: {
      sendConversationCommandV4: async (params: { envelope: CommandEnvelope }) =>
        args.runtime.handleCommand(params.envelope),
      subscribeConversationV4: async (params: { sessionId: string }) => {
        await args.runtime.loadPersisted(params.sessionId);
        return { ack: { subscriptionId: "sub_real", mode: "snapshot", logEpoch: "epoch" } };
      },
      reconcileSessionsIndexV4: async (params: { sessionIds: string[] }) => {
        innerReconcileCalls.push(params.sessionIds);
        return { sessions: [] };
      },
    },
    taskIndexRepo: repo as unknown as Parameters<
      typeof createHarnessTaskIndexSync
    >[0]["taskIndexRepo"],
    emitChanged: (target, _meta, reason) => {
      broadcasts.push({ taskId: target.taskId, reason });
    },
    notifyReady: () => {},
    log: () => {},
  });
  return { service, broadcasts, innerReconcileCalls };
}

/** 预写一行「崩溃前已入库」的任务行（无终态 status）。 */
async function seedRunningRow(sessionId: string): Promise<void> {
  await repo.applyCliFacts({
    meta: {
      taskId: sessionId,
      traceId: "t",
      title: "",
      workspacePath: "/tmp/ws",
      createdAt: 1_000,
      updatedAt: 2_000,
      mode: "default",
      provider: "glm",
    },
    titleSource: "default",
  });
}

describe("runtime 冷会话 deleteSession（H1）", () => {
  it("重启后未打开过的冷任务：不等预热直接删除——文件删除、行 tombstone、task_deleted 广播", async () => {
    const storeDir = path.join(dataDir, "cold-store");
    await mkdir(storeDir, { recursive: true });
    const store: HarnessSessionStore = createHarnessSessionStore({ dir: storeDir });
    // 手工造一个冷会话文件（meta 首行）——不经过 createHarnessSession；warmup 的
    // 扫描在 runtime 构造时启动且只跑一次，文件必须先于 runtime 存在。
    const coldId = "sess_cold_delete";
    await writeFile(
      path.join(storeDir, `${coldId}.jsonl`),
      `${JSON.stringify(metaOf(coldId))}\n`,
      "utf8",
    );
    await seedRunningRow(coldId);
    const runtime = createHarnessRuntime({
      resolveHarness: () => undefined,
      defaultCwd: "/tmp/ws",
      store,
      log: () => {},
    });
    const harness = createRealRuntimeHarness({
      runtime,
      workspacePath: "/tmp/ws",
      // 池级归属索引已落定（生产语义）：池的 owners 在装配 warmup 时建立。
      isHarnessSession: (sessionId) => sessionId === coldId,
    });
    // 不等预热（不 await runtime.warmup()）直接删：deleteSessionRecord 内部先等
    // warmup 落定再判定（H1 根因 a），removeRow 用 params 的 workspace 兜底
    // tombstone 行并广播（根因 b）。此前：文件留着、行永不 tombstone。
    const ack = await harness.service.sendConversationCommandV4({
      workspacePath: "/tmp/ws",
      envelope: {
        commandId: "cmd_cold_del",
        clientId: "test",
        sessionId: coldId,
        type: "deleteSession",
        payload: {},
        issuedAt: Date.now(),
      },
    } as never);
    expect(ack.status).toBe("accepted");
    const files = await readdir(storeDir);
    expect(files).not.toContain(`${coldId}.jsonl`);
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: coldId })).toBeNull();
    expect(harness.broadcasts.at(-1)).toMatchObject({
      reason: "task_deleted",
      taskId: coldId,
    });
    expect(runtime.isHarnessSession(coldId)).toBe(false);
  });

  it("对账拦截（H2）：本进程删除过的 harness ID 不送 inner，直接回 schema 合法已删事实", async () => {
    const sessionId = "sess_del_reconcile";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ phase: "completedSuccess", seq: 1 }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    await harness.service.sendConversationCommandV4({
      workspacePath: "/tmp/ws",
      envelope: harness.envelopeOf("deleteSession", { sessionId, payload: {} }),
    } as never);
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: sessionId })).toBeNull();
    harness.reconcileCalls.length = 0;
    const result = await harness.service.reconcileSessionsIndexV4!({
      workspacePath: "/tmp/ws",
      sessionIds: [sessionId, "sess_alive_cli"],
    } as never);
    // 已删 ID 被剔除、不触达 inner；其余 ID 原样透传。
    expect(harness.reconcileCalls).toEqual([["sess_alive_cli"]]);
    expect(result.sessions).toEqual([
      {
        sessionId,
        exists: true,
        deleted: true,
        title: "",
        titleSource: "default",
        createdAt: 0,
        updatedAt: 0,
      },
    ]);
  });
});

// ── 重启后崩溃行状态收敛（S5，真实 runtime + 真实 store，不拉子进程）──

describe("重启后崩溃行状态收敛（S5）", () => {
  it("turn 中断的冷会话重新打开：行从无终态收敛为 error，不重复广播 task_created", async () => {
    const storeDir = path.join(dataDir, "s5-store");
    await mkdir(storeDir, { recursive: true });
    const store = createHarnessSessionStore({ dir: storeDir });
    const coldId = "sess_crash_reopen";
    // 手工构造「turn 进行中」的持久化记录（不含 endTurn 收尾，模拟进程被杀）。
    const { createHarnessSessionProjection } =
      await import("../../src/agent-harness/sessionProjection.js");
    const projection = createHarnessSessionProjection({ sessionId: coldId });
    projection.beginTurn({ text: "中断前", commandId: "cmd_s5", clientId: "client_s5" });
    projection.applyAcpUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "半" },
    } as never);
    await store.create(metaOf(coldId));
    await store.append(coldId, projection.takeDeltas());
    // 崩溃前已写的任务行：running（无终态 status）。
    await seedRunningRow(coldId);
    expect(
      (await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: coldId }))?.status,
    ).toBeUndefined();
    // 重启：新 runtime + 新 syncer；inner.subscribe 像路由层一样先 loadPersisted。
    const runtime = createHarnessRuntime({
      resolveHarness: () => undefined,
      defaultCwd: "/tmp/ws",
      store,
      log: () => {},
    });
    await runtime.warmup();
    const harness = createRealRuntimeHarness({
      runtime,
      workspacePath: "/tmp/ws",
      isHarnessSession: (sessionId) => runtime.isHarnessSession(sessionId),
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId: coldId,
    } as never);
    // S5：登记时发现快照终态（冷恢复收尾 endTurn(error)）与行持久状态（无 status）
    // 不一致 → 补写一次行收敛。
    expect(await repo.getTaskMeta({ workspacePath: "/tmp/ws", taskId: coldId })).toMatchObject({
      status: "error",
    });
    // 行已存在 → 不重复广播 task_created；收敛写行也被签名去重抑制，全程零广播。
    expect(harness.broadcasts).toHaveLength(0);
    // 冷恢复收尾的 delta 落盘是异步追加：等一拍再结束，避免 afterEach 的 rm 竞态。
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
});

describe("流式期间的纯 seq 推进写行节流", () => {
  it("同一窗口内多次 seq 推进只写一次行；窗口过后再写；终态不受节流立即写", async () => {
    const sessionId = "sess_seq_flush";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ title: "", phase: "running", seq: 1 }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
      seqFlushIntervalMs: 400,
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    const broadcastsAfterRegister = harness.broadcasts.length;
    const before = harness.getWriteCount();
    // 同一节流窗口内连续 5 次纯 seq 推进：首次立即写，其余 4 次被节流；全程不广播。
    for (let seq = 2; seq <= 6; seq += 1) {
      runtime.setSnapshot(snapshotOf({ title: "", phase: "running", seq }));
      await settle();
    }
    expect(harness.getWriteCount()).toBe(before + 1);
    expect(harness.broadcasts).toHaveLength(broadcastsAfterRegister);
    // 窗口过后再推进：再写一次（基线 seq 未被节流路径推进，所以不会漏）。
    await new Promise((resolve) => setTimeout(resolve, 450));
    runtime.setSnapshot(snapshotOf({ title: "", phase: "running", seq: 7 }));
    await settle();
    expect(harness.getWriteCount()).toBe(before + 2);
    // 终态：phase 变化走必写路径并广播、续发，不受节流影响（仍在窗口内）。
    runtime.setSnapshot(snapshotOf({ title: "", phase: "completedSuccess", seq: 8 }));
    await settle();
    expect(harness.getWriteCount()).toBe(before + 3);
    expect(harness.broadcasts).toHaveLength(broadcastsAfterRegister + 1);
    expect(harness.broadcasts.at(-1)).toMatchObject({ reason: "task_status_changed" });
  });
});

describe("任务行标题回退（harness 不设标题时用首条用户输入）", () => {
  function snapshotWithInput(spec: SnapshotSpec, inputText: string): ConversationSnapshot {
    const base = snapshotOf(spec);
    return {
      ...base,
      rows: {
        window: [
          {
            rowId: 1,
            turnId: "turn-1",
            kind: "userInput",
            text: inputText,
            origin: "realUser",
            createdAt: Date.now(),
            createdAtSeq: 1,
          },
        ],
      },
    } as unknown as ConversationSnapshot;
  }

  it("创建时无标题 → 首行为空标题；首条用户输入到达 → 行标题取其截断；harness 设标题后覆盖", async () => {
    const sessionId = "sess_title_fallback";
    const runtime = createFakeRuntime({
      sessionId,
      snapshot: snapshotOf({ harness: { id: "echo", name: "Echo" } }),
      meta: metaOf(sessionId),
      lastActivityAt: 1_500,
    });
    const harness = createHarness({
      workspace: { workspacePath: "/tmp/ws" },
      runtimes: new Map([[sessionId, runtime]]),
    });
    await harness.service.subscribeConversationV4({
      workspacePath: "/tmp/ws",
      sessionId,
    } as never);
    const rowTarget = { workspacePath: "/tmp/ws", taskId: sessionId };
    expect((await repo.getTaskMeta(rowTarget))?.title).toBe("");

    // 首条用户输入：多行文本折叠成单行后截断到 60 字符。
    const longInput = `第一行  ${"内容".repeat(50)}\n第二行`;
    runtime.setSnapshot(
      snapshotWithInput({ harness: { id: "echo" }, phase: "running", seq: 1 }, longInput),
    );
    await settle();
    const fallback = (await repo.getTaskMeta(rowTarget))?.title ?? "";
    expect(fallback.length).toBe(61); // 60 字符 + 省略号
    expect(fallback.startsWith("第一行 内容内容")).toBe(true);
    expect(fallback).not.toContain("\n");
    // 这一步 phase 也从 draft 变为 running：广播 reason 由 phase 变化裁决为 task_status_changed，
    // 回退标题随同一条广播带出。
    const titleBroadcast = harness.broadcasts.find((item) => item.reason === "task_status_changed");
    expect(titleBroadcast?.title).toBe(fallback);

    // harness 之后设置了标题：覆盖回退值。
    runtime.setSnapshot(
      snapshotWithInput(
        {
          title: "Harness 标题",
          titleSource: "generated",
          harness: { id: "echo" },
          phase: "running",
          seq: 2,
        },
        longInput,
      ),
    );
    await settle();
    expect((await repo.getTaskMeta(rowTarget))?.title).toBe("Harness 标题");
  });

  it("回退标题按码点截断：不在代理对中间切开（emoji 输入不会出现半个字符）", () => {
    const emoji = "\u{1F600}"; // 一个码点、两个 UTF-16 单元
    const title = harnessDisplayTitle(
      snapshotWithInput({ harness: { id: "echo" } }, emoji.repeat(70)),
    );
    const chars = Array.from(title);
    expect(chars).toHaveLength(61); // 60 个码点 + 省略号
    expect(chars.at(-1)).toBe("…");
    expect(chars.slice(0, -1).every((char) => char === emoji)).toBe(true);
  });
});
