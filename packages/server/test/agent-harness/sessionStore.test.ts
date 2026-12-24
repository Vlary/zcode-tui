// harness 会话 JSONL 存储单测：写入/重放一致性、损坏行容错、sessionId 白名单、list 排序。
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { conversationSnapshotSchema } from "@zcode/shared/zcode-protocol-v4";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createHarnessSessionProjection,
  type HarnessSessionProjection,
} from "../../src/agent-harness/sessionProjection.js";
import {
  createHarnessSessionStore,
  type HarnessSessionStore,
} from "../../src/agent-harness/sessionStore.js";

let storeDir: string | undefined;
let store: HarnessSessionStore | undefined;
let clock = 0;

function now(): number {
  clock += 1;
  return 1_700_000_000_000 + clock;
}

beforeEach(async () => {
  clock = 0;
  storeDir = await mkdtemp(path.join(tmpdir(), "harness-store-test-"));
  store = createHarnessSessionStore({ dir: storeDir, log: () => {} });
});

function metaFor(sessionId: string): Parameters<HarnessSessionStore["create"]>[0] {
  return {
    type: "meta",
    sessionId,
    harnessId: "echo",
    harnessName: "Echo",
    cwd: "/tmp/work",
    createdAt: now(),
    title: "",
    titleSource: "default",
  };
}

/** 驱动一个实时投影走完整 turn，返回最终快照。 */
function driveLiveTurn(): { projection: HarnessSessionProjection; snapshot: ConversationSnapshot } {
  const projection = createHarnessSessionProjection({ sessionId: "sess_live", now });
  projection.beginTurn({ text: "hello world", commandId: "cmd_1", clientId: "client_1" });
  projection.applyAcpUpdate({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "思考一" },
  } as never);
  projection.applyAcpUpdate({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "思考二" },
  } as never);
  projection.applyAcpUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "hello world" },
  } as never);
  projection.applyAcpUpdate({ sessionUpdate: "usage_update", used: 1200, size: 200000 } as never);
  projection.applyAcpUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tc1",
    title: "List files",
    status: "pending",
    rawInput: { dir: "." },
  } as never);
  projection.applyAcpUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc1",
    status: "completed",
    rawOutput: { files: ["a.txt"] },
  } as never);
  projection.endTurn({ stopReason: "end_turn" });
  return { projection, snapshot: projection.getSnapshot() };
}

function assertSnapshotValid(snapshot: ConversationSnapshot): void {
  const parsed = conversationSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) throw new Error(`snapshot invalid: ${parsed.error.message}`);
}

describe("sessionStore", () => {
  it("create/append 后重放：快照与实时快照 toEqual（含 seq/revision）", async () => {
    const { projection: live } = driveLiveTurn();
    const snapshot = live.getSnapshot();
    assertSnapshotValid(snapshot);
    const deltas = live.takeDeltas();
    expect(deltas.length).toBeGreaterThan(0);
    await store!.create(metaFor("sess_live"));
    await store!.append("sess_live", deltas);
    const replayProjection = createHarnessSessionProjection({ sessionId: "sess_live", now });
    const { meta, replayedDeltas } = await store!.replay("sess_live", replayProjection);
    expect(meta).toMatchObject({ sessionId: "sess_live", harnessId: "echo" });
    expect(replayedDeltas).toBe(deltas.length);
    assertSnapshotValid(replayProjection.getSnapshot());
    // 重放快照与实时快照逐字段相等。
    expect(replayProjection.getSnapshot()).toEqual(snapshot);
    // 重放的 delta 不进待取队列。
    expect(replayProjection.takeDeltas()).toEqual([]);
  });

  it("create 幂等：已有文件保持首行 meta 不变", async () => {
    await store!.create(metaFor("sess_dup"));
    await store!.create({ ...metaFor("sess_dup"), harnessName: "Renamed" });
    const meta = await store!.readMeta("sess_dup");
    expect(meta?.harnessName).toBe("Echo");
  });

  it("appendMeta：以最后一条 meta 为准（renameSession 落盘）", async () => {
    await store!.create(metaFor("sess_rename"));
    await store!.appendMeta({ ...metaFor("sess_rename"), title: "重命名", titleSource: "custom" });
    const meta = await store!.readMeta("sess_rename");
    expect(meta).toMatchObject({ title: "重命名", titleSource: "custom" });
  });

  it("损坏行跳过继续重放：坏行之后的合法 delta 仍读得回", async () => {
    const { projection: live } = driveLiveTurn();
    const deltas = live.takeDeltas();
    await store!.create(metaFor("sess_corrupt"));
    await store!.append("sess_corrupt", deltas.slice(0, 3));
    // 手工夹入一行非法 JSON 与一行 type 不明，再追加剩余合法 delta。
    const { writeFile, readFile } = await import("node:fs/promises");
    const file = path.join(storeDir!, "sess_corrupt.jsonl");
    const existing = await readFile(file, "utf8");
    await writeFile(file, `${existing}{not-json}\n{"type":"weird"}\n`, "utf8");
    await store!.append("sess_corrupt", deltas.slice(3));
    // 投影 sessionId 与实时驱动一致（快照 toEqual 含 sessionId 字段）。
    const replayProjection = createHarnessSessionProjection({ sessionId: "sess_live", now });
    const { replayedDeltas } = await store!.replay("sess_corrupt", replayProjection);
    // 全部合法 delta 都重放（坏行跳过），重放快照与实时快照一致。
    expect(replayedDeltas).toBe(deltas.length);
    const snapshot = live.getSnapshot();
    expect(replayProjection.getSnapshot()).toEqual(snapshot);
  });

  it("非法 sessionId 拒绝（防路径穿越 + Windows 保留名）", async () => {
    await expect(store!.create(metaFor("../evil"))).rejects.toThrow();
    await expect(store!.append("a/b", [])).rejects.toThrow();
    await expect(store!.readMeta("x".repeat(129))).rejects.toThrow();
    await expect(store!.delete("sess with space")).rejects.toThrow();
    // Windows 保留设备名（不区分大小写）。
    await expect(store!.create(metaFor("CON"))).rejects.toThrow();
    await expect(store!.appendMeta(metaFor("com1"))).rejects.toThrow();
    await expect(store!.delete("Nul")).rejects.toThrow();
  });

  it("list 按 createdAt 倒序，且不依赖 this（解构调用可用）", async () => {
    await store!.create(metaFor("sess_old"));
    await store!.create(metaFor("sess_new"));
    await store!.create(metaFor("sess_mid"));
    const metas = await store!.list();
    expect(metas.map((meta) => meta.sessionId)).toEqual(["sess_mid", "sess_new", "sess_old"]);
    // 解构后调用（this 断开）仍可用。
    const { list } = store!;
    expect((await list()).map((meta) => meta.sessionId)).toEqual([
      "sess_mid",
      "sess_new",
      "sess_old",
    ]);
  });

  it("首行非 meta 的文件视为损坏：readMeta/replay 返回空", async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(storeDir!, { recursive: true });
    await writeFile(
      path.join(storeDir!, "sess_bad_head.jsonl"),
      `${JSON.stringify({ type: "delta", delta: { op: "row.appended", row: { rowId: 1 } } })}\n`,
      "utf8",
    );
    await expect(store!.readMeta("sess_bad_head")).resolves.toBeUndefined();
    const projection = createHarnessSessionProjection({ sessionId: "sess_bad_head", now });
    const { meta, replayedDeltas } = await store!.replay("sess_bad_head", projection);
    expect(meta).toBeUndefined();
    expect(replayedDeltas).toBe(0);
  });

  it("meta 行携带 acpSessionId（D1：内部 ID 只作为数据持久化）", async () => {
    await store!.create({ ...metaFor("sess_d1"), acpSessionId: "sess_echo_1" });
    const meta = await store!.readMeta("sess_d1");
    expect(meta?.acpSessionId).toBe("sess_echo_1");
  });

  it("list 容错（M2）：杂散文件名与损坏文件逐个跳过，合法会话照常返回", async () => {
    await store!.create(metaFor("sess_ok"));
    const { writeFile } = await import("node:fs/promises");
    // 白名单外的杂散文件名（含空格/括号，sessionId 校验必抛）。
    await writeFile(path.join(storeDir!, "backup copy (1).jsonl"), "{}\n", "utf8");
    // 内容损坏的文件（首行非 meta）。
    await writeFile(
      path.join(storeDir!, "broken-head.jsonl"),
      `${JSON.stringify({ type: "delta", delta: { op: "row.appended", row: { rowId: 1 } } })}\n`,
      "utf8",
    );
    // 不抛错，且只返回合法会话（池级归属索引预热不再被单个坏文件打断）。
    const metas = await store!.list();
    expect(metas.map((meta) => meta.sessionId)).toEqual(["sess_ok"]);
  });

  it("落盘权限（S2）：目录 0700、新文件 0600（已存在文件不改）", async () => {
    const { stat, chmod } = await import("node:fs/promises");
    // 用嵌套子目录隔离 mkdtemp 自身的 0700：目录由 store 的 mkdir 创建才能验证 mode。
    const nestedDir = path.join(storeDir!, "nested", "sessions");
    const nestedStore = createHarnessSessionStore({ dir: nestedDir, log: () => {} });
    await nestedStore.create(metaFor("sess_mode"));
    expect((await stat(nestedDir)).mode & 0o777).toBe(0o700);
    const file = path.join(nestedDir, "sess_mode.jsonl");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // 已存在文件不被追加写改权限（先放宽到 0644，再 append，仍为 0644）。
    await chmod(file, 0o644);
    await nestedStore.appendMeta({ ...metaFor("sess_mode"), title: "改名" });
    expect((await stat(file)).mode & 0o777).toBe(0o644);
  });

  it("delete 后 readMeta 为空", async () => {
    await store!.create(metaFor("sess_gone"));
    await store!.delete("sess_gone");
    await expect(store!.readMeta("sess_gone")).resolves.toBeUndefined();
  });

  it("空数组不写文件；store 只按 type 分行不做 schema 校验（重放侧由投影防御）", async () => {
    await store!.create(metaFor("sess_empty"));
    await store!.append("sess_empty", []);
    const { readFile } = await import("node:fs/promises");
    const content = await readFile(path.join(storeDir!, "sess_empty.jsonl"), "utf8");
    expect(content.split("\n").filter((line) => line !== "")).toHaveLength(1);
  });
});
