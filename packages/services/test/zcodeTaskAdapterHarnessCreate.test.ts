// createTask 的 harness additive 参数回归（fork：Agent Harness 任务索引打通）：
// - 传 harness：v4Create 信封的 payload.config.harness 原样携带；readSession 投影的
//   session.harness 落进任务 meta（返回值与 task 行写入参数）。
// - 不传 harness：信封与基线逐字段相等（零行为变化）。
import { describe, expect, it, vi } from "vitest";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";
import { Emitter } from "@zcode/rpc";
import type { CommandAck, CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import type { IZCodeAgentService, ZCodeTaskIndexSyncer, ZCodeTaskMeta } from "@zcode/services";
import type { ZCodeSessionStateSnapshot } from "@zcode/shared";

function snapshotOf(harness: { id: string; name?: string } | undefined): ZCodeSessionStateSnapshot {
  return {
    protocol: { name: "zcode", version: 4 },
    session: {
      sessionId: "sess_adapter_1",
      workspace: { workspacePath: "/tmp/ws", workspaceKey: "/tmp/ws" },
      sessionKind: "interactive",
      title: "标题",
      mode: "build",
      status: "idle",
      ...(harness ? { harness } : {}),
      createdAt: 1_000,
      updatedAt: 2_000,
    },
    settings: {
      model: { available: [] },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: "build" },
    },
    projection: {
      sessionId: "sess_adapter_1",
      status: "idle",
      mode: "build",
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 0,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] },
    messages: [],
  } as unknown as ZCodeSessionStateSnapshot;
}

function createFixture(harness: { id: string } | undefined) {
  const envelopes: CommandEnvelope[] = [];
  const readSessionCalls: Array<{ sessionId: string }> = [];
  const presentationWrites: Array<Record<string, unknown>> = [];
  const broadcastReasons: string[] = [];
  let commandCounter = 0;
  const agentService = {
    async sendConversationCommandV4(params: { envelope: CommandEnvelope }): Promise<CommandAck> {
      envelopes.push(params.envelope);
      commandCounter += 1;
      return {
        commandId: params.envelope.commandId,
        status: "accepted",
        revisionAtDecision: 0,
        result: { type: "createSession", sessionId: "sess_adapter_1" },
      };
    },
    async readSession(params: { sessionId: string }) {
      readSessionCalls.push({ sessionId: params.sessionId });
      return snapshotOf(harness === undefined ? undefined : { ...harness, name: "Echo" });
    },
  } as unknown as IZCodeAgentService;
  const syncer = {
    async syncSnapshotAndBroadcast(snapshot: ZCodeSessionStateSnapshot): Promise<ZCodeTaskMeta> {
      return {
        taskId: snapshot.session.sessionId,
        traceId: "tr_fixed",
        title: snapshot.session.title,
        workspacePath: snapshot.session.workspace.workspacePath,
        createdAt: snapshot.session.createdAt,
        updatedAt: snapshot.session.updatedAt,
        mode: "default",
        provider: "glm",
      };
    },
    ensureSessionSubscription: vi.fn(),
    emitWorkspaceTaskListChanged: (_t: unknown, _m: unknown, reason: string) => {
      broadcastReasons.push(reason);
    },
    getWorkspaceEmitter: () => new Emitter<unknown>(),
    onSessionReadyEvent: () => ({ dispose: () => {} }),
    onSessionTerminalEvent: () => ({ dispose: () => {} }),
    mutateSessionFacts: vi.fn(),
    disposeAll: () => {},
  } as unknown as ZCodeTaskIndexSyncer;
  const taskIndexRepo = {
    async updateTaskPresentation(params: Record<string, unknown>) {
      presentationWrites.push(params);
      return null;
    },
    close: () => {},
  };
  const service = createZCodeTaskServiceAdapter({
    zcodeAgentService: agentService,
    taskIndexSyncer: syncer,
    taskIndexRepo: taskIndexRepo as never,
  });
  return { service, envelopes, readSessionCalls, presentationWrites, broadcastReasons };
}

const workspace = { workspacePath: "/tmp/ws", v4Create: true as const };

describe("createTask 的 harness additive 参数", () => {
  it("传 harness：envelope.config.harness 携带；session.harness 落进任务 meta", async () => {
    const fixture = createFixture({ id: "echo" });
    const result = await fixture.service.createTask({
      ...workspace,
      harness: { id: "echo" },
    } as never);
    expect(fixture.envelopes).toHaveLength(1);
    expect(
      (fixture.envelopes[0]!.payload as { config: { harness?: unknown } }).config.harness,
    ).toEqual({
      id: "echo",
    });
    expect(fixture.readSessionCalls).toEqual([{ sessionId: "sess_adapter_1" }]);
    // 返回值 meta 携带 readSession 投影的 harness 身份。
    expect(result.harness).toEqual({ id: "echo", name: "Echo" });
    // 任务行写入参数同样携带（行首写由 harness 任务索引同步器完成，这里验证透传）。
    expect(fixture.presentationWrites.length).toBeGreaterThanOrEqual(1);
    expect(
      fixture.presentationWrites.some(
        (params) => (params as { harness?: unknown }).harness !== undefined,
      ),
    ).toBe(true);
    expect(fixture.broadcastReasons).toEqual(["task_created"]);
  });

  it("不传 harness：envelope 与基线逐字段相等", async () => {
    const baseline = createFixture(undefined);
    await baseline.service.createTask({ ...workspace } as never);
    const withField = createFixture({ id: "echo" });
    await withField.service.createTask({ ...workspace, harness: { id: "echo" } } as never);
    const baseEnvelope = baseline.envelopes[0]!;
    const harnessEnvelope = withField.envelopes[0]!;
    // 摘掉 harness 后与基线逐字段相等（commandId 与 ACK sessionId 是每次随机的，
    // 归一为固定占位后比较；其余部分逐字节不变）。
    const normalize = (envelope: CommandEnvelope): CommandEnvelope => {
      const text = JSON.stringify(envelope)
        .replace(/"issuedAt":\d+/g, '"issuedAt":1')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "fixed");
      return JSON.parse(text) as CommandEnvelope;
    };
    const stripped = structuredClone(harnessEnvelope) as CommandEnvelope;
    delete (stripped.payload as { config: { harness?: unknown } }).config.harness;
    expect(normalize(stripped)).toEqual(normalize(baseEnvelope));
  });
});
