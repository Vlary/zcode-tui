/**
 * Agent Harness 运行时实例池（阶段 2b-1）。
 *
 * 阶段 1 的 createHarnessRuntime 每实例只支持一个工作目录（defaultCwd）；本池按
 * 工作区缓存实例：同一物理工作区懒创建一个实例，每个实例有自己的 harness 子进程
 * 组（连接按 harnessId 单例）与会话表——同一 harness 可被多个项目/工作区的任务
 * 使用，各工作区各自的子进程。
 *
 * 实例缓存键 = workspacePath（对规格「按 resolveWorkspaceKey 缓存」的必要收窄）：
 * resolveWorkspaceKey 的 identity 分量在冷会话上无法恢复——持久化 meta 只带 cwd
 * 路径（sessionStore 的 HarnessSessionMeta，无 identity），按 identity 键缓存会让
 * 「重启后 forSession(path) 懒建的实例」与「forWorkspace({path, identity}) 命中的
 * 实例」分裂成两个实例、同一物理工作区拉起两个 harness 子进程。按 path 归一后
 * 两者恒为同一实例；identity 的归属/帧过滤语义由 facade 侧的
 * resolveWorkspaceKey（订阅登记与下行帧过滤）继续承担，不受影响。
 *
 * 冷会话归属（ownerOf 语义）：池在 warmup() 时用一份独立的
 * createHarnessSessionStore({ dir: storeDir }) 做一次全局 list() 建立
 * 「sessionId → 工作区」索引；实例创建/删除会话经 deps 注入的
 * onSessionCreated/onSessionDeleted 钩子同步维护（harnessRuntime.ts）。
 * 预热窗口内被删除的会话不得被索引加回：onSessionDeleted 时记入 deleted 集合，
 * 索引建立时跳过（与实例侧 knownSessionIds 的 disposed 防御同款）。
 *
 * 预热成本（已知，留待后续优化，本阶段不改存储格式）：store.list() 会读取并解析
 * 每个会话文件的全部 delta 行（实测 62MB 约 89ms，随历史线性增长）。池只做一次
 * 全局 list() 建归属索引；每个实例创建时仍各自做一次 list() 预热自己的
 * knownSessionIds（阶段 1 实现原样保留）。优化方向：meta 单独落盘/索引文件。
 *
 * 本对象结构化满足 harnessRoutingFacade 的 HarnessRuntimeResolver（forWorkspace/
 * forSession/isHarnessSession/queryAck/warmup/hasWarmupSettled/releaseIfEmpty），
 * 可直接作为 resolver 注入 facade。forWorkspace 建实例前校验 workspacePath（M3：
 * 绝对路径 + 已存在目录）；实例有上限、createSession 失败后的空实例可回收（S1）。
 */
import { statSync } from "node:fs";
import path from "node:path";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import { createHarnessRuntime, type HarnessConfig, type HarnessRuntime } from "./harnessRuntime.js";
import { createHarnessSessionStore } from "./sessionStore.js";

// 日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（审查修复 S3），内层透传。

/** 工作区实例数上限（缺省 64，可由 deps 覆盖；审查修复 S1b）。 */
const DEFAULT_MAX_INSTANCES = 64;

export interface HarnessRuntimePoolDeps {
  /** 按 id 解析已启用的 harness 配置；undefined（未指定/未注册）时原样返回 undefined。 */
  resolveHarness(id: string | undefined): HarnessConfig | undefined;
  /** 全部工作区实例共享的会话持久化目录（每会话一个 <sessionId>.jsonl，全局唯一 ID）。 */
  storeDir: string;
  /** 工作区实例数上限（缺省 64；达到上限再新建工作区时抛明确错误，审查修复 S1b）。 */
  maxInstances?: number;
  log?(message: string): void;
  /** 连接握手成功后透传给实例 runtime（认证指引数据面）。 */
  onHandshake?(harnessId: string, handshake: { authMethods?: unknown; agentInfo?: unknown }): void;
}

export interface HarnessWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

/**
 * 实例级活动观测（阶段 2b-3 空闲回收扫描用）：由池在包装层维护，runtime 内部零改动。
 * 活动口径：命令到达/完成（handleCommand 前后）、订阅建立（subscribe 包装）与下行
 * listener 触发（投影提交 → facade drain）都推进 lastActivityAt；unsubscribe 与纯
 * 读路径（快照/回看/ACK 查询）不算活动——空闲计时从最后一次真实使用起算。
 *
 * 复审 N1：activeSubscriptions 只统计**路由层的下行订阅**（界面打开会话经 facade
 * subscribeConversationV4 挂的那类）。任务索引同步器等常驻内部簿记 listener 必须走
 * subscribeInternal（同样的触发语义、不进订阅计数）——否则它们登记后一直挂着，
 * activeSubscriptions 恒 ≥ 1，空闲回收对任何有已登记会话的实例都不生效。
 */
export interface HarnessInstanceActivity {
  /** 实例级最近活动时间戳（Date.now()）。 */
  lastActivityAt: number;
  /** 内存会话数（0 = 刚懒建/无会话实例：由空闲扫描经 releaseIfEmpty 回收）。 */
  activeSessions: number;
  /** 活跃订阅数（仅路由层的下行订阅；内部 listener 不计入，复审 N1）。 */
  activeSubscriptions: number;
  /** 在途 turn 数（phase running / prewarming）。 */
  runningTurns: number;
  /** 在途命令数（handleCommand 未返回；覆盖 spawn 初始化与 session/load 恢复窗口）。 */
  inflightCommands: number;
}

/**
 * 内部监听入口（复审 N1）：与 subscribe/unsubscribe 同样的触发语义（投影提交时被
 * 调用），但 listener 不计入 activeSubscriptions。池包装层是唯一生产实现；任务索引
 * 同步器等常驻 listener 必须走这里。
 */
export interface HarnessInternalListenerHost {
  subscribeInternal(sessionId: string, listener: () => void): void;
  unsubscribeInternal(sessionId: string, listener: () => void): void;
}

/** 带活动观测面的实例视图（workspaceInstances 返回；空闲回收消费）。 */
export type HarnessRuntimeInstance = HarnessRuntime &
  HarnessInternalListenerHost & {
    activity(): HarnessInstanceActivity;
  };

export interface HarnessRuntimePool {
  /** 按工作区取实例（懒创建；同一工作区键恒返回同一实例）。 */
  forWorkspace(workspace: HarnessWorkspaceRef): HarnessRuntime;
  /**
   * 会话寻址：冷会话也要能解析（订阅回看 / loadPersisted / 对账）——按归属索引
   * 懒创建对应工作区实例；索引未命中再查各实例内存表兜底；都没有 → undefined。
   */
  forSession(sessionId: string): HarnessRuntime | undefined;
  /** 全池并集判定（实例内存表 ∪ 各实例预热集合 ∪ 池归属索引）。 */
  isHarnessSession(sessionId: string): boolean;
  /** 全部实例的会话 ID 并集（含已持久化、尚未加载进内存的冷会话）。 */
  listSessionIds(): string[];
  /**
   * 跨实例 ACK 查询（commands/query）：非 null 键在归属实例的会话桶、null 键
   * （createSession 等全局命令）在各实例的全局桶——统一遍历全部实例，命中即返。
   */
  queryAck(sessionId: string | null, commandId: string): CommandAck | undefined;
  /** 全局归属索引预热 + 全部已创建实例的预热（幂等；之后新实例各自预热）。 */
  warmup(): Promise<void>;
  /** 池级预热与全部已创建实例的预热是否都已落定。 */
  hasWarmupSettled(): boolean;
  /**
   * S1（审查修复）：createSession 失败后的空实例回收——实例存在且没有任何会话
   * （内存表 ∪ 预热集合）时 closeAll 并从缓存移除；否则不动。返回是否回收了。
   */
  releaseIfEmpty(workspacePath: string): Promise<boolean>;
  /** 关闭全部实例的 harness 子进程连接（实例保留，可继续按需重建连接）。 */
  closeAll(): Promise<void>;
  /** 观测面：当前已创建的工作区实例数。 */
  activeWorkspaceCount(): number;
  /**
   * 阶段 2b-3 热生效：替换 resolveHarness（管理接口 upsert/remove 后 reload 调用）。
   * 只换解析函数，不重建实例（既有实例的会话表与冷会话索引保留）；之后所有实例
   * （含替换前创建的）都按新配置解析——instanceFor 捕获的是池内的可变引用。
   */
  setResolveHarness(resolveHarness: (id: string | undefined) => HarnessConfig | undefined): void;
  /** 观测面：全部工作区实例（键 + 带活动观测面的实例视图；空闲回收扫描用）。 */
  workspaceInstances(): Array<{ workspacePath: string; runtime: HarnessRuntimeInstance }>;
}

/** 归属索引条目：冷会话的归属工作区路径（= meta.cwd，= 实例缓存键）。 */
interface OwnerEntry {
  workspacePath: string;
}

export function createHarnessRuntimePool(deps: HarnessRuntimePoolDeps): HarnessRuntimePool {
  const log = (message: string): void => deps.log?.(message);
  const maxInstances = deps.maxInstances ?? DEFAULT_MAX_INSTANCES;
  /** 可变引用：setResolveHarness 热替换后，既有实例（经包装捕获）也按新配置解析。 */
  let resolveHarness: (id: string | undefined) => HarnessConfig | undefined = deps.resolveHarness;
  /** workspacePath（创建时原文）→ 实例（懒创建；同一物理工作区恒同一实例）。 */
  const instances = new Map<string, HarnessRuntimeInstance>();
  /** sessionId → 归属（全局 warmup 扫描建立 + 实例钩子增量维护）。 */
  const owners = new Map<string, OwnerEntry>();
  /** 本池生命周期内已删除的会话：全局索引建立时跳过（防预热窗口幽灵登记）。 */
  const deleted = new Set<string>();
  let indexWarmup: Promise<void> | undefined;
  let indexSettled = false;

  /**
   * M3（审查修复）：harness 子进程以 workspacePath 为 cwd spawn——必须是绝对路径
   * 且为已存在的目录。相对路径会在进程 cwd（不可信）下解析；目录不存在时 spawn
   * 必败。不满足则不建实例、抛明确错误（facade 转成 createSession 的 failed ACK）。
   */
  function assertWorkspacePath(workspacePath: string): void {
    if (!path.isAbsolute(workspacePath)) {
      throw new Error(
        "fault.command.executionFailed: harness workspacePath must be an absolute path; relative paths would resolve against an untrusted working directory",
      );
    }
    let stats: Awaited<ReturnType<typeof statSync>>;
    try {
      stats = statSync(workspacePath);
    } catch {
      // 复审 S7：错误消息只带 basename（目录短标识），不回显完整工作区路径。
      throw new Error(
        `fault.command.executionFailed: harness workspace directory does not exist: ${path.basename(workspacePath)}`,
      );
    }
    if (!stats.isDirectory()) {
      throw new Error(
        `fault.command.executionFailed: harness workspacePath is not a directory: ${path.basename(workspacePath)}`,
      );
    }
  }

  /**
   * 实例包装：在不触碰 harnessRuntime.ts 的前提下叠加活动观测面（阶段 2b-3）。
   * subscribe 必须把订阅者的原 listener 映射到包装 listener，unsubscribe 用同一张
   * 表反查——否则 runtime 内 Set 删不掉包装引用，订阅计数只增不减（泄漏）。
   */
  function wrapInstance(workspacePath: string, runtime: HarnessRuntime): HarnessRuntimeInstance {
    const activity = { lastActivityAt: Date.now(), inflightCommands: 0 };
    const touch = (): void => {
      activity.lastActivityAt = Date.now();
    };
    const wrappedListeners = new Map<() => void, () => void>();
    const wrapped: HarnessRuntimeInstance = {
      ...runtime,
      activity(): HarnessInstanceActivity {
        const sessions = runtime.listSessions();
        return {
          lastActivityAt: activity.lastActivityAt,
          activeSessions: sessions.length,
          activeSubscriptions: wrappedListeners.size,
          runningTurns: sessions.filter(
            (session) => session.phase === "running" || session.phase === "prewarming",
          ).length,
          inflightCommands: activity.inflightCommands,
        };
      },
      handleCommand: async (envelope) => {
        touch();
        activity.inflightCommands += 1;
        try {
          return await runtime.handleCommand(envelope);
        } finally {
          activity.inflightCommands -= 1;
          touch();
        }
      },
      subscribe(sessionId, listener) {
        const wrappedListener = (): void => {
          touch();
          listener();
        };
        wrappedListeners.set(listener, wrappedListener);
        runtime.subscribe(sessionId, wrappedListener);
      },
      unsubscribe(sessionId, listener) {
        const wrappedListener = wrappedListeners.get(listener);
        if (wrappedListener === undefined) {
          runtime.unsubscribe(sessionId, listener);
          return;
        }
        wrappedListeners.delete(listener);
        runtime.unsubscribe(sessionId, wrappedListener);
      },
      // 复审 N1：内部 listener 原样透传（不包装、不进 wrappedListeners）——既不推进
      // lastActivityAt 也不计入 activeSubscriptions，空闲判定只看路由层的下行订阅。
      subscribeInternal(sessionId, listener) {
        runtime.subscribe(sessionId, listener);
      },
      unsubscribeInternal(sessionId, listener) {
        runtime.unsubscribe(sessionId, listener);
      },
    };
    return wrapped;
  }

  /** 懒创建工作区实例（createHarnessRuntime 同步返回；连接在首次建会话才 spawn）。 */
  function instanceFor(workspacePath: string): HarnessRuntimeInstance {
    const existing = instances.get(workspacePath);
    if (existing !== undefined) return existing;
    // S1b：实例上限——防「每个新工作区路径都留下一个实例 + 一次全量 store.list()」
    // 的只增不减被外部输入放大。
    if (instances.size >= maxInstances) {
      throw new Error(
        `fault.command.executionFailed: harness workspace instance limit reached (${String(maxInstances)}); release unused workspaces first`,
      );
    }
    const runtime = createHarnessRuntime({
      // 捕获池内可变引用（非 deps 原函数）：热生效后旧实例也按新配置解析。
      resolveHarness: (id) => resolveHarness(id),
      defaultCwd: workspacePath,
      store: createHarnessSessionStore({ dir: deps.storeDir, log }),
      log,
      onSessionCreated: (sessionId, cwd) => {
        owners.set(sessionId, { workspacePath: cwd });
      },
      onSessionDeleted: (sessionId) => {
        deleted.add(sessionId);
        owners.delete(sessionId);
      },
      onHandshake: deps.onHandshake,
    });
    const wrapped = wrapInstance(workspacePath, runtime);
    instances.set(workspacePath, wrapped);
    return wrapped;
  }

  function buildIndexWarmup(): Promise<void> {
    // 独立 store（不带 log）：只读扫描建索引，不参与实例的写入链。
    const scanner = createHarnessSessionStore({ dir: deps.storeDir });
    return scanner
      .list()
      .then((metas) => {
        for (const meta of metas) {
          if (deleted.has(meta.sessionId)) continue;
          owners.set(meta.sessionId, {
            // 冷会话只有 cwd 路径（meta 无 identity）；与按 path 归一的实例缓存键一致。
            workspacePath: meta.cwd,
          });
        }
      })
      .catch((error: unknown) => {
        // 与实例侧同款：IO 错误（权限、磁盘）静默会让冷会话不被识别、对账误标，
        // 必须留日志；索引缺失时 forSession 仍可由实例内存表兜底。
        log(
          `pool warmup store.list failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        // 失败也算落定（与实例侧 hasWarmupSettled 语义一致）：对账不得永久等待。
        indexSettled = true;
      });
  }

  return {
    forWorkspace(workspace: HarnessWorkspaceRef): HarnessRuntime {
      // M3：建实例前校验（同步抛错；facade 的 createSession 分支转 failed ACK）。
      assertWorkspacePath(workspace.workspacePath);
      return instanceFor(workspace.workspacePath);
    },

    forSession(sessionId: string): HarnessRuntime | undefined {
      const owner = owners.get(sessionId);
      if (owner !== undefined) return instanceFor(owner.workspacePath);
      // 兜底：索引未命中（如索引建立失败）但某实例已认识该会话。
      for (const runtime of instances.values()) {
        if (runtime.isHarnessSession(sessionId)) return runtime;
      }
      return undefined;
    },

    isHarnessSession(sessionId: string): boolean {
      if (owners.has(sessionId)) return true;
      for (const runtime of instances.values()) {
        if (runtime.isHarnessSession(sessionId)) return true;
      }
      return false;
    },

    listSessionIds(): string[] {
      const ids = new Set<string>(owners.keys());
      for (const runtime of instances.values()) {
        for (const sessionId of runtime.listSessionIds()) ids.add(sessionId);
      }
      return [...ids];
    },

    queryAck(sessionId: string | null, commandId: string): CommandAck | undefined {
      for (const runtime of instances.values()) {
        const ack = runtime.queryAck(sessionId, commandId);
        if (ack !== undefined) return ack;
      }
      return undefined;
    },

    warmup(): Promise<void> {
      indexWarmup ??= buildIndexWarmup();
      const instanceWarmups = [...instances.values()].map((runtime) => runtime.warmup());
      return Promise.all([indexWarmup, ...instanceWarmups]).then(() => undefined);
    },

    hasWarmupSettled(): boolean {
      if (!indexSettled) return false;
      return [...instances.values()].every((runtime) => runtime.hasWarmupSettled());
    },

    async releaseIfEmpty(workspacePath: string): Promise<boolean> {
      const runtime = instances.get(workspacePath);
      if (runtime === undefined) return false;
      // 该实例还有任何会话（内存表 ∪ 预热集合）就绝不回收（S1：createSession 失败
      // 路径 + 复审 N1 的空闲扫描路径共用；有冷会话的工作区实例保留）。
      if (runtime.listSessionIds().length > 0) return false;
      instances.delete(workspacePath);
      await runtime.closeAll();
      // 复审 S7：日志只带工作区目录短标识，不回显完整路径。
      log(`released empty workspace instance: ${path.basename(workspacePath)}`);
      return true;
    },

    async closeAll(): Promise<void> {
      await Promise.all([...instances.values()].map((runtime) => runtime.closeAll()));
    },

    activeWorkspaceCount(): number {
      return instances.size;
    },

    setResolveHarness(next: (id: string | undefined) => HarnessConfig | undefined): void {
      resolveHarness = next;
    },

    workspaceInstances(): Array<{ workspacePath: string; runtime: HarnessRuntimeInstance }> {
      return [...instances].map(([workspacePath, runtime]) => ({ workspacePath, runtime }));
    },
  };
}
