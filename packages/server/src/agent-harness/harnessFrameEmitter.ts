/**
 * harness 会话的 V4 topic 帧封装与订阅登记（路由层的下行帧流）。
 *
 * 帧形状（核对 wire.ts / transport.ts）：
 * - logical 帧 = conversationTopicFrameSchema 的五件套（topic/subscriptionId/fromSeq/toSeq/
 *   sentAt/payload），snapshot 帧 fromSeq 固定 0；
 * - 外层 wire 壳 = createTopicWireFrameSchema 的 complete 分支（wireVersion/kind/deliveryKind/
 *   logicalFrameId/logicalFrameOrdinal/topic/subscriptionId/frame），且校验壳与逻辑帧的
 *   topic、subscriptionId 一致；host 侧发射点（zcodeAgentService 的 conversation frame
 *   emitter）fire 的就是这一形状（conversationTopicWireCandidateSchema 解析产物）。
 *
 * seq 记账：快照（权威）每条 delta 一格 seq；deltas 帧 fromSeq = 上一帧 toSeq、
 * toSeq = 发帧时刻快照 seq，保证 (fromSeq, toSeq] 无洞。每帧发出前过 wire schema
 * safeParse 自检：生产失败记日志丢弃该帧、不抛（fail-closed 但不撕连接）。
 *
 * 帧大小纪律（与 CLI 生产侧同一口径）：snapshot 帧只带尾部窗口（行数上限
 * PROTOCOL_V4_LIMITS.snapshotTailWindowRows，totalCount/firstRowId 保留全序口径，
 * 更早历史经 rows/range 分页——apps/zcode-cli …/materialization/index.ts 的
 * conversationWireSnapshot 同款语义）；logical 帧超 1 MiB 物理上限时经
 * encodeTopicWireFrames 在 UTF-8 字节层分片（UI assembler 按片组装）。
 */
import { randomUUID } from "node:crypto";
import { Emitter, type Event } from "@zcode/rpc";
import {
  PROTOCOL_V4_LIMITS,
  V4_WIRE_PROTOCOL_VERSION,
  conversationTopicWireFrameSchema,
  encodeTopicWireFrames,
  measureTopicNotificationEnvelopeBytes,
  type ConversationTopicFrame,
  type ConversationTopicWireCandidate,
  type ConversationDelta,
  type ConversationSnapshot,
  type TopicFrameDeliveryKind,
} from "@zcode/shared/zcode-protocol-v4";
import type { HarnessRuntime } from "./harnessRuntime.js";

/** 物理帧上限（协议 core 的 maxFrameBytes；与 UI assembler 的拒收阈值一致）。 */
const MAX_PHYSICAL_FRAME_BYTES = PROTOCOL_V4_LIMITS.maxFrameBytes;

export interface HarnessFrameEmitterDeps {
  /** 单实例形状（阶段 2a 单测/装配）：所有会话都落到这一个 runtime。 */
  runtime?: HarnessRuntime;
  /** 池形状（阶段 2b-1）：按会话解析归属实例（冷会话先 loadPersisted 再 track）。 */
  runtimeFor?: (sessionId: string) => HarnessRuntime | undefined;
  log(message: string): void;
}

/**
 * 帧自检（导出供单测直测丢弃路径）：wire schema safeParse + deltas 帧语义检查
 * （非空、区间递增）。生产失败记日志丢弃该帧、不抛；测试强制断言。
 * 返回 true = 已投递给 fire。
 *
 * 丢弃而不发 typed fault：协议的 typed fault（TopicWireAssemblyFault）由消费端的
 * owned assembler 在本地产生（wire.ts 约定坏帧透传到客户端、wire-assembler.ts），
 * wire 帧本身只有 complete/fragment 两种形状、没有 host→client 的 fault 帧类型。
 * host 侧自检失败时无法合成一个「让客户端报 fault」的帧，只能记日志丢弃；代价是
 * 若丢的是首帧，UI 不会自行超时（没有「确认后首帧不到」的兜底），只能靠重连
 * resync 恢复——因此这里的失败必须留下 error 日志。
 */
export function publishValidatedHarnessFrame(
  wire: ConversationTopicWireCandidate,
  fire: (wire: ConversationTopicWireCandidate) => void,
  log: (message: string) => void,
): boolean {
  const parsed = conversationTopicWireFrameSchema.safeParse(wire);
  if (!parsed.success) {
    log(
      `drop invalid harness frame (${String((wire as { topic?: unknown }).topic)}): ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
    return false;
  }
  if (parsed.data.kind === "fragment") {
    // 本封装在 logical 帧超限时有意构造分片（encodeTopicWireFrames 产物），过 schema 即放行。
    fire(parsed.data);
    return true;
  }
  const frame = parsed.data.frame;
  if (
    frame.payload.kind === "deltas" &&
    (frame.payload.deltas.length === 0 || frame.toSeq <= frame.fromSeq)
  ) {
    log(
      `drop stale harness deltas frame (${frame.topic}): fromSeq=${frame.fromSeq} toSeq=${frame.toSeq}`,
    );
    return false;
  }
  fire(parsed.data);
  return true;
}

interface HarnessFrameSubscription {
  readonly subscriptionId: string;
  readonly sessionId: string;
  /** 登记时的 workspace 键（resolveWorkspaceKey 语义；下行帧按它过滤归属，S6）。 */
  readonly workspaceKey: string;
  /** runtime 的「有新 delta」监听器（unsubscribe 时按引用摘除）。 */
  readonly runtimeListener: () => void;
  /** 上一帧 toSeq；null = 首帧尚未发出（此时 deltas 到来直接补发 snapshot）。 */
  lastToSeq: number | null;
  /** logical 帧序号：每订阅从 1 递增（分片的所有 fragment 共享同一 logical 帧的序号）。 */
  ordinal: number;
}

export interface HarnessFrameHandle {
  /** 合并下行事件（workspace 级；帧自带 topic/subscriptionId，由外层 scope 过滤归属）。 */
  readonly event: Event<ConversationTopicWireCandidate>;
  /** 登记 harness 订阅并挂 runtime 监听（重复 subId 覆盖旧登记）。 */
  track(args: { subscriptionId: string; sessionId: string; workspaceKey: string }): void;
  /** 下一宏任务发出首帧 snapshot（deliveryKind "initial"）。 */
  scheduleInitialFrame(subscriptionId: string): void;
  /** resync：重发 snapshot 帧（deliveryKind "recovery"）；订阅不存在返回 false。 */
  resync(subscriptionId: string): boolean;
  /** 摘除登记与 runtime 监听；返回 true = 该 subId 确属本封装。 */
  release(subscriptionId: string): boolean;
  /** subId → 会话 ID（路由层 resync ACK 的 logEpoch 取值用）。 */
  sessionIdOf(subscriptionId: string): string | undefined;
  /** subId → 登记 workspace 键（路由层下行帧 per-workspace 过滤用）。 */
  workspaceKeyOf(subscriptionId: string): string | undefined;
  /** 某会话的全部订阅 ID（路由层查询/测试用）。 */
  subscriptionsOf(sessionId: string): string[];
  /** 处理 deltas（runtime listener 触发；单测可直接调用以观察取走-发帧行为）。 */
  drain(sessionId: string): void;
  dispose(): void;
}

export function createHarnessFrameEmitter(deps: HarnessFrameEmitterDeps): HarnessFrameHandle {
  const emitter = new Emitter<ConversationTopicWireCandidate>();
  const bySubscription = new Map<string, HarnessFrameSubscription>();
  const bySession = new Map<string, Set<string>>();
  const log = (message: string): void => deps.log(message);
  /**
   * 会话 → runtime（两种 deps 形状归一）。undefined 只在装配错误/会话刚被删除的
   * 竞态下出现：各调用点安全降级（取不到快照就不发帧，订阅链路的外层 resync
   * /sessionNotFound 语义兜底）。
   */
  function runtimeFor(sessionId: string): HarnessRuntime | undefined {
    if (deps.runtimeFor !== undefined) return deps.runtimeFor(sessionId);
    return deps.runtime;
  }

  /** 每帧发出前的自检（schema + deltas 语义）：失败记日志丢弃，不抛。 */
  function publish(wire: ConversationTopicWireCandidate): boolean {
    return publishValidatedHarnessFrame(wire, (validated) => emitter.fire(validated), deps.log);
  }

  /** snapshot 帧只带尾部窗口：行数上限与 CLI conversationWireSnapshot 同款。 */
  function tailWindowSnapshot(
    snapshot: ConversationSnapshot,
    tailRows: number,
  ): ConversationSnapshot {
    if (snapshot.rows.window.length <= tailRows) return snapshot;
    // totalCount/firstRowId 保留全序口径（rowsWindowSchema 的注释：window 首行 ===
    // firstRowId ⇔ 已到顶；更早历史经 rows/range 游标分页取回）。
    return {
      ...snapshot,
      rows: {
        window: snapshot.rows.window.slice(-tailRows),
        totalCount: snapshot.rows.totalCount,
        firstRowId: snapshot.rows.firstRowId,
      },
    };
  }

  /** logical 帧 → 物理帧数组：≤ 1 MiB 单帧 complete；超限经协议分片机制拆片。 */
  function wireFramesForLogicalFrame(
    frame: ConversationTopicFrame,
    deliveryKind: TopicFrameDeliveryKind,
    subscription: HarnessFrameSubscription,
  ): ConversationTopicWireCandidate[] {
    try {
      return encodeTopicWireFrames(frame, {
        deliveryKind,
        topic: frame.topic,
        subscriptionId: frame.subscriptionId,
        logicalFrameId: randomUUID(),
        // ordinal 按 logical 帧递增：同帧的全部 fragment 共享（UI assembler 的
        // ordinal 淘汰按 logical 帧为粒度）。
        logicalFrameOrdinal: subscription.ordinal++,
        measurePhysicalFrameBytes: (wire) => measureTopicNotificationEnvelopeBytes(wire).maxBytes,
      });
    } catch (error) {
      // 超出协议分片预算（单条 delta / 尾窗行 > assembly 上限或片数上限）：
      // 无帧可发，记日志丢弃；客户端断档后走 resync 恢复阶梯。
      log(
        `drop oversize harness frame (${frame.topic}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  /** 构造尾窗 tailRows 行的 snapshot complete 帧并计量（供二分减行）。 */
  function measureSnapshotCompleteBytes(
    subscription: HarnessFrameSubscription,
    snapshot: ConversationSnapshot,
    tailRows: number,
    deliveryKind: TopicFrameDeliveryKind,
  ): number {
    const logical = snapshotLogicalFrame(subscription, tailWindowSnapshot(snapshot, tailRows));
    const complete: ConversationTopicWireCandidate = {
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      kind: "complete",
      deliveryKind,
      logicalFrameId: "measure",
      logicalFrameOrdinal: 1,
      topic: logical.topic,
      subscriptionId: logical.subscriptionId,
      frame: logical,
    };
    return measureTopicNotificationEnvelopeBytes(complete).maxBytes;
  }

  /**
   * snapshot 帧构造：先取 CLI 同款尾窗（≤ snapshotTailWindowRows 行）；complete 仍超
   * 物理上限（单行极大）时继续减少尾窗行数直到达标（二分，字节量对行数单调），
   * 至少保留最后 1 行；1 行仍超限 → 交 wireFramesForLogicalFrame 分片。
   */
  function snapshotWireFrames(
    subscription: HarnessFrameSubscription,
    snapshot: ConversationSnapshot,
    deliveryKind: TopicFrameDeliveryKind,
  ): ConversationTopicWireCandidate[] {
    const maxRows = Math.min(
      PROTOCOL_V4_LIMITS.snapshotTailWindowRows,
      snapshot.rows.window.length,
    );
    let tailRows = maxRows;
    if (maxRows > 1) {
      // 捷径：完整尾窗达标就不减行。
      if (
        measureSnapshotCompleteBytes(subscription, snapshot, maxRows, deliveryKind) >
        MAX_PHYSICAL_FRAME_BYTES
      ) {
        // 字节量对行数单调（去掉一行 JSON 严格变小），二分找最大达标行数。
        let low = 1;
        let high = maxRows;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (
            measureSnapshotCompleteBytes(subscription, snapshot, mid, deliveryKind) <=
            MAX_PHYSICAL_FRAME_BYTES
          ) {
            low = mid;
          } else {
            high = mid - 1;
          }
        }
        tailRows = low;
      }
    }
    const logical = snapshotLogicalFrame(subscription, tailWindowSnapshot(snapshot, tailRows));
    return wireFramesForLogicalFrame(logical, deliveryKind, subscription);
  }

  function snapshotLogicalFrame(
    subscription: HarnessFrameSubscription,
    snapshot: ConversationSnapshot,
  ): ConversationTopicFrame {
    return {
      topic: `conversation/${subscription.sessionId}`,
      subscriptionId: subscription.subscriptionId,
      fromSeq: 0,
      toSeq: snapshot.seq,
      sentAt: Date.now(),
      payload: { kind: "snapshot", snapshot },
    };
  }

  function deltasLogicalFrame(
    subscription: HarnessFrameSubscription,
    deltas: ConversationDelta[],
    toSeq: number,
  ): ConversationTopicFrame {
    return {
      topic: `conversation/${subscription.sessionId}`,
      subscriptionId: subscription.subscriptionId,
      fromSeq: subscription.lastToSeq ?? toSeq - deltas.length,
      toSeq,
      sentAt: Date.now(),
      payload: { kind: "deltas", deltas },
    };
  }

  /**
   * 全部物理帧投递给 fire 才算成功（任一自检丢弃 = false）。snapshot 路径据此决定
   * 是否推进水位；deltas 路径无条件推进——丢弃的增量不重发，客户端的断档检查
   * （fromSeq 衔接）会发现缺口并走 recovery（resync）兜底。
   */
  function publishAll(wires: ConversationTopicWireCandidate[]): boolean {
    let delivered = true;
    for (const wire of wires) {
      if (!publish(wire)) delivered = false;
    }
    return delivered;
  }

  /**
   * 取增量并按订阅逐个发帧。runtime 的 delta 队列是「取走即清」的共享单队列：
   * 同会话多个订阅共享同一批 deltas（各订阅在同一轮 listener 触发点对齐水位），
   * 无订阅时不取（takeDeltas 会清队列，不能丢）。
   */
  function drain(sessionId: string): void {
    const ids = bySession.get(sessionId);
    if (ids === undefined || ids.size === 0) return;
    const subscriptions = [...ids]
      .map((subscriptionId) => bySubscription.get(subscriptionId))
      .filter(
        (subscription): subscription is HarnessFrameSubscription => subscription !== undefined,
      );
    if (subscriptions.length === 0) return;
    const established = subscriptions.filter((subscription) => subscription.lastToSeq !== null);
    // 首帧未发的订阅直接补 snapshot；快照是权威全量，无需消费共享 delta 队列。
    // 清队列只允许发生在「该会话此刻没有任何 established 订阅」时（快照已含这些
    // delta，且没有别的订阅还需要它们）——否则后加入者会把 established 订阅的
    // 增量悄悄清空（多订阅静默丢 delta）。
    const fresh = subscriptions.filter((subscription) => subscription.lastToSeq === null);
    for (const subscription of fresh) {
      emitSnapshotFor(subscription, "initial");
    }
    if (established.length === 0) return;
    const runtime = runtimeFor(sessionId);
    const deltas = runtime?.takeDeltas(sessionId) ?? [];
    if (deltas.length === 0) return;
    const snapshot = runtime?.getSnapshot(sessionId);
    if (snapshot === undefined) return;
    for (const subscription of established) {
      // 超限 logical 帧在此拆成多片按序发出；分片失败（超协议预算）无帧可发，
      // 日志已在构造层记录，客户端经 resync 恢复。
      publishAll(
        wireFramesForLogicalFrame(
          deltasLogicalFrame(subscription, deltas, snapshot.seq),
          "online",
          subscription,
        ),
      );
      subscription.lastToSeq = snapshot.seq;
    }
  }

  /**
   * 仅当该会话除本订阅外没有其他 established 订阅时才清 runtime 的共享 delta 队列：
   * 此时发出的新鲜快照已含队列里积压的增量，且没有别的订阅还需要它们；不清会在
   * 首帧后被当作增量重复下发（归约出现重复行）。有其他 established 订阅时绝不清——
   * 队列是共享单队列，清掉等于让它们静默丢 delta。
   */
  function clearPendingDeltasIfSoleEstablished(subscription: HarnessFrameSubscription): void {
    const ids = bySession.get(subscription.sessionId);
    if (ids !== undefined) {
      for (const otherId of ids) {
        if (otherId === subscription.subscriptionId) continue;
        const other = bySubscription.get(otherId);
        if (other !== undefined && other.lastToSeq !== null) return;
      }
    }
    runtimeFor(subscription.sessionId)?.takeDeltas(subscription.sessionId);
  }

  function emitSnapshotFor(
    subscription: HarnessFrameSubscription,
    deliveryKind: TopicFrameDeliveryKind,
  ): void {
    const snapshot = runtimeFor(subscription.sessionId)?.getSnapshot(subscription.sessionId);
    if (snapshot === undefined) return; // 会话已删：不发，等外层 resync/notOwned 语义兜底。
    clearPendingDeltasIfSoleEstablished(subscription);
    if (publishAll(snapshotWireFrames(subscription, snapshot, deliveryKind))) {
      subscription.lastToSeq = snapshot.seq;
    }
  }

  return {
    event: emitter.event,

    track({ subscriptionId, sessionId, workspaceKey }) {
      const runtime = runtimeFor(sessionId);
      // 重复 subId：先摘旧监听再重挂（同 ID 重订阅 = 替换语义）。
      const previous = bySubscription.get(subscriptionId);
      if (previous !== undefined) {
        runtimeFor(previous.sessionId)?.unsubscribe(previous.sessionId, previous.runtimeListener);
        bySession.get(previous.sessionId)?.delete(subscriptionId);
      }
      const runtimeListener = (): void => drain(sessionId);
      // 解析不到实例（装配错误/删除竞态）：登记保留但挂不上监听——不发帧，
      // 客户端经 resync/超时兜底；不抛（subscribe 的 ACK 纪律）。
      runtime?.subscribe(sessionId, runtimeListener);
      const subscription: HarnessFrameSubscription = {
        subscriptionId,
        sessionId,
        workspaceKey,
        runtimeListener,
        lastToSeq: null,
        ordinal: 1,
      };
      bySubscription.set(subscriptionId, subscription);
      let ids = bySession.get(sessionId);
      if (ids === undefined) {
        ids = new Set();
        bySession.set(sessionId, ids);
      }
      ids.add(subscriptionId);
    },

    scheduleInitialFrame(subscriptionId) {
      // 「下一宏任务」：subscribe 的 ACK 先送达客户端（上游时序纪律），随后才是首帧。
      setTimeout(() => {
        const subscription = bySubscription.get(subscriptionId);
        if (subscription === undefined || subscription.lastToSeq !== null) return;
        emitSnapshotFor(subscription, "initial");
      }, 0);
    },

    resync(subscriptionId) {
      const subscription = bySubscription.get(subscriptionId);
      if (subscription === undefined) return false;
      subscription.lastToSeq = null;
      emitSnapshotFor(subscription, "recovery");
      return true;
    },

    release(subscriptionId) {
      const subscription = bySubscription.get(subscriptionId);
      if (subscription === undefined) return false;
      runtimeFor(subscription.sessionId)?.unsubscribe(
        subscription.sessionId,
        subscription.runtimeListener,
      );
      bySubscription.delete(subscriptionId);
      bySession.get(subscription.sessionId)?.delete(subscriptionId);
      return true;
    },

    sessionIdOf(subscriptionId) {
      return bySubscription.get(subscriptionId)?.sessionId;
    },

    workspaceKeyOf(subscriptionId) {
      return bySubscription.get(subscriptionId)?.workspaceKey;
    },

    subscriptionsOf(sessionId) {
      return [...(bySession.get(sessionId) ?? [])];
    },

    drain,

    dispose() {
      for (const subscription of bySubscription.values()) {
        runtimeFor(subscription.sessionId)?.unsubscribe(
          subscription.sessionId,
          subscription.runtimeListener,
        );
      }
      bySubscription.clear();
      bySession.clear();
      emitter.dispose();
    },
  };
}
