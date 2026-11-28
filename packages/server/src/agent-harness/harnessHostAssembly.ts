/**
 * Agent Harness 生产装配件（阶段 2b-1 / 2b-2）。
 *
 * 职责：读配置文件（agent-harness.json）→ 文件存在即创建运行时实例池（按工作区
 * 懒建实例，0 个启用也装配——阶段 2b-3 管理接口热生效要求路由层就位）并完成冷会话
 * 预热，向外提供 wrapAgentService 钩子（经 createServerHostServices 的同名可选参数
 * 把路由层装进生产服务）；配置文件不存在时 load 返回 { active: false }（调用方不传
 * 钩子，生产行为与未引入本模块前完全一致）。配置变更经 reload() 热生效（换池的
 * resolveHarness，并对配置变化/被禁用/被移除的 harness 关闭既有连接，复审 N4）；
 * 启动时无文件、之后经接口写入的部署需要重启一次（requiresRestart）。
 *
 * 装配次序（阶段 2b-2）：wrapAgentService(base, ctx) 返回「任务索引同步器（外）→
 * 路由层（内）→ base」——任务索引同步器必须拦到 createSession/renameSession/
 * deleteSession 的 ACK 与订阅入口；最外层的 host-only RPC 封堵由 http.ts 负责。
 * ctx.taskIndexRepo 缺席（测试直接调 wrapAgentService(base) 不给 ctx）时退化为
 * 纯路由层（不装任务行同步，现有 2b-1 测试零改动）。
 *
 * 失败纪律：配置文件存在但解析失败 → load 抛错（启动失败并说明路径与原因）。
 * 静默当成未配置会让用户以为配置生效了——绝不吞掉。
 *
 * 日志纪律：只打 harness 的 id/name/数量与工作区数量、command 的 basename；
 * args 可能含 token、env 值可能是凭据——一律不打（harnessConfig.redacted 同款口径）。
 *
 * dispose：任务索引同步器 listener 清理 → facade 订阅清理 → 池 closeAll（关掉全部
 * harness 子进程）；幂等，重复调用是 no-op。
 */
import path from "node:path";
import type { IZCodeAgentService } from "@zcode/services";
import {
  createHarnessConfigStore,
  type HarnessConfigEntry,
  type HarnessConfigFile,
  type RedactedHarnessConfigEntry,
} from "./harnessConfig.js";
import { createHarnessRoutingFacade, type HarnessRoutingFacade } from "./harnessRoutingFacade.js";
import { createHarnessRuntimePool, type HarnessRuntimePool } from "./harnessRuntimePool.js";
import {
  harnessHandshakeRegistry as defaultHandshakeRegistry,
  type HarnessHandshakeRegistry,
} from "./harnessHandshakeRegistry.js";
import { harnessEntryContentDiffers } from "./harnessAdminUpsert.js";
import {
  createHarnessTaskIndexSync,
  type HarnessTaskIndexEvents,
  type HarnessTaskIndexStore,
  type HarnessTaskIndexSync,
} from "./harnessTaskIndex.js";
import type { HarnessConfig } from "./harnessRuntime.js";

export interface HarnessHostAssemblyResult {
  /** false = 配置文件不存在（未配置）；此时 wrapAgentService 为 undefined。 */
  active: boolean;
  /** 启用的 harness 数（active 时有值；全部 enabled:false 时为 0）。 */
  harnessCount?: number;
  /**
   * createServerHostServices 的 wrapAgentService 钩子（active 时有值）。第二参数 ctx
   * 由 createLocalServices 传入（taskIndexRepo/taskIndexSyncer 延迟解引用）；ctx 缺席
   * 或 taskIndexRepo 缺席时退化为纯路由层（不装任务行同步）。
   */
  wrapAgentService?: (
    agentService: IZCodeAgentService,
    ctx?: { taskIndexRepo?: HarnessTaskIndexStore; taskIndexSyncer?: () => unknown },
  ) => IZCodeAgentService;
}

export interface HarnessHostAssembly {
  load(): Promise<HarnessHostAssemblyResult>;
  /**
   * 阶段 2b-3 热生效：重读配置 → 池 setResolveHarness（路由层无需重建）→ 并对
   * 「配置发生变化、被禁用、被移除」的 harness 关闭各实例上的既有连接（复审 N4：
   * 绝不让旧参数的进程在配置变更后继续为新会话服务；被关闭连接上的在途 turn 由
   * runtime 的 onHarnessExit 既有路径以 error 收尾）。返回的 active 是「本进程
   * 路由层是否已装配」（load 时文件存在即装配，之后恒定）；配置从无到有而本进程
   * 启动时未装配路由层（wrapAgentService 无法事后插入 services 集合）→
   * requiresRestart: true，UI 需提示重启。从有到无：路由层保留，解析函数置空并
   * 关闭全部既有连接（没有任何 harness 可路由，既有会话仍可回看）。
   */
  reload(): Promise<{ active: boolean; harnessCount?: number; requiresRestart: boolean }>;
  /** 管理面观测：本进程是否装配了路由层（load 时文件存在即 true，此后恒定）。 */
  routeLayerInstalled(): boolean;
  /** 管理面观测：池里当前工作区实例数（未装配路由层时 0）。 */
  workspaceInstanceCount(): number;
  /** 空闲回收接线用：当前池（未装配路由层时 undefined；reload 不创建池）。 */
  getPool(): HarnessRuntimePool | undefined;
  /** 幂等停机：任务索引 listener + facade 订阅清理 + 全部工作区实例的子进程回收。 */
  dispose(): Promise<void>;
}

export interface HarnessHostAssemblyDeps {
  configFilePath: string;
  storeDir: string;
  log?(message: string): void;
  /**
   * 握手登记处（缺省进程级单例）：运行时握手（onHandshake）与配置变更清除都写这里；
   * 管理接口（harnessAdmin）读取——测试注入同一实例即可端到端断言。
   */
  handshakeRegistry?: HarnessHandshakeRegistry;
}

/** createLocalServices 传入的 wrap ctx（结构化；services 侧类型与之形状一致）。 */
interface WrapContext {
  taskIndexRepo?: HarnessTaskIndexStore;
  taskIndexSyncer?: () => Partial<HarnessTaskIndexEvents> | undefined;
}

/**
 * 复审 N4：本次 reload 需要关闭既有连接的 harness id——上次生效配置里启用、且这次
 * 「被移除 / 被禁用 / 配置内容变化」的条目。上次就禁用的条目按约定没有活连接（上次
 * reload 已关），跳过。
 */
function harnessIdsNeedingClose(
  previous: HarnessConfigFile | undefined,
  next: HarnessConfigFile | undefined,
): string[] {
  if (previous === undefined) return [];
  const nextById = new Map((next?.harnesses ?? []).map((entry) => [entry.id, entry]));
  const ids: string[] = [];
  for (const entry of previous.harnesses) {
    if (entry.enabled === false) continue;
    const updated = nextById.get(entry.id);
    if (
      updated === undefined ||
      updated.enabled === false ||
      harnessEntryContentDiffers(entry, updated)
    ) {
      ids.push(entry.id);
    }
  }
  return ids;
}

export function createHarnessHostAssembly(deps: HarnessHostAssemblyDeps): HarnessHostAssembly {
  const log = (message: string): void => deps.log?.(`[agent-harness:assembly] ${message}`);
  const handshakeRegistry = deps.handshakeRegistry ?? defaultHandshakeRegistry;
  const configStore = createHarnessConfigStore({ filePath: deps.configFilePath, log });
  let pool: HarnessRuntimePool | undefined;
  let facade: HarnessRoutingFacade | undefined;
  let taskIndexSync: HarnessTaskIndexSync | undefined;
  let disposed = false;
  /** load 时文件存在即装配路由层；此后恒定（reload 只换解析函数，不重建路由层）。 */
  let routeLayerInstalled = false;
  /**
   * 上次生效的完整配置（load/reload 成功读取后保存）：reload 用它与本次读取做 diff，
   * 找出需要关闭既有连接的 harness id（复审 N4）。
   */
  let lastLoadedConfig: HarnessConfigFile | undefined;

  /** 关闭全部实例上指定 harness 的既有连接（幂等；无池/无实例时 no-op）。 */
  async function closeHarnessConnectionsEverywhere(harnessIds: string[]): Promise<void> {
    if (harnessIds.length === 0) return;
    await Promise.all(
      (pool?.workspaceInstances() ?? []).map(({ runtime }) =>
        Promise.all(harnessIds.map((id) => runtime.closeHarnessConnections(id))),
      ),
    );
  }

  /** 按「启用集合」构造 id → HarnessConfig 解析函数（load 与 reload 共用）。 */
  function makeResolver(
    enabled: HarnessConfigEntry[],
  ): (id: string | undefined) => HarnessConfig | undefined {
    const enabledById = new Map(enabled.map((entry) => [entry.id, entry]));
    return (id) => {
      // undefined（createSession 未带 harness——路由层不会路由到 harness 运行时，
      // 防御兜底）与未注册 id 一律 undefined → runtime 回 harnessNotFound ACK。
      if (id === undefined) return undefined;
      const entry = enabledById.get(id);
      if (entry === undefined) return undefined;
      const config0: HarnessConfig = {
        id: entry.id,
        name: entry.name ?? entry.id,
        command: entry.command,
        args: entry.args ?? [],
        ...(entry.env !== undefined ? { env: entry.env } : {}),
      };
      return config0;
    };
  }

  /** 脱敏摘要（日志用）：id=command 的 basename；args/env 绝不进日志。 */
  function summaryOf(enabled: HarnessConfigEntry[]): string {
    return configStore
      .redacted({ version: 1, harnesses: enabled })
      .map((entry: RedactedHarnessConfigEntry) => `${entry.id}=${path.basename(entry.command)}`)
      .join(",");
  }

  return {
    async load(): Promise<HarnessHostAssemblyResult> {
      if (disposed) throw new Error("harness host assembly already disposed");
      // read：文件不存在 → undefined（未配置）；解析失败 → 抛错（不吞）。
      const config: HarnessConfigFile | undefined = await configStore.read();
      // 阶段 2b-3：激活判据从「有启用的 harness」放宽为「配置文件存在」——文件存在
      // 即使 0 个启用也装配路由层（管理接口写入后的热生效要求路由层已就位）；文件
      // 不存在仍然 { active: false } 不装（未配置部署的生产行为零变化，首次写入
      // 需要重启一次，由 reload 的 requiresRestart 与管理接口响应明确告知）。
      if (config === undefined) {
        log(`not configured (${deps.configFilePath})`);
        return { active: false };
      }
      const enabled = config.harnesses.filter((entry) => entry.enabled !== false);
      pool = createHarnessRuntimePool({
        resolveHarness: makeResolver(enabled),
        storeDir: deps.storeDir,
        log,
        // 握手成功 → 登记处（认证指引数据面，管理接口读取）。
        onHandshake: (harnessId, handshake) => handshakeRegistry.record(harnessId, handshake),
      });
      // 冷会话归属索引 + 既有实例预热：必须在暴露 wrapAgentService 之前落定，
      // 否则启动窗口内的对账可能把已持久化的 harness 会话误标 CLI 孤儿。
      await pool.warmup();
      lastLoadedConfig = config;
      routeLayerInstalled = true;
      log(`loaded ${enabled.length} enabled harness(es): ${summaryOf(enabled) || "(none)"}`);
      // 闭包内 pool 已非 undefined（load 先建池再装配钩子）；局部引用让收窄对闭包生效。
      const poolRef = pool;
      return {
        active: true,
        harnessCount: enabled.length,
        wrapAgentService: (base, ctx) => {
          facade = createHarnessRoutingFacade({ base, resolver: poolRef, log });
          const wrapCtx = ctx as WrapContext | undefined;
          const taskIndexRepo = wrapCtx?.taskIndexRepo;
          if (taskIndexRepo === undefined) {
            log("task index sync not installed (no taskIndexRepo in wrap ctx)");
            return facade;
          }
          // syncer 延迟解引用：广播/续发入口在调用期取值（syncer 在钩子返回后创建）。
          const syncerOf = (): Partial<HarnessTaskIndexEvents> | undefined =>
            wrapCtx?.taskIndexSyncer?.();
          taskIndexSync = createHarnessTaskIndexSync({
            pool: poolRef,
            inner: facade,
            taskIndexRepo,
            emitChanged: (target, meta, reason, options) =>
              syncerOf()?.emitWorkspaceTaskListChanged?.(target, meta, reason, options),
            notifyReady: (target, outcome) =>
              syncerOf()?.notifyExternalSessionTerminal?.(target, outcome),
            log,
          });
          return taskIndexSync;
        },
      };
    },

    async reload(): Promise<{ active: boolean; harnessCount?: number; requiresRestart: boolean }> {
      if (disposed) throw new Error("harness host assembly already disposed");
      const config: HarnessConfigFile | undefined = await configStore.read();
      if (config === undefined) {
        // 复审 N4：从有到无时，上次生效配置里的全部启用条目都视为被移除——关闭它们
        // 在各实例上的既有连接，再置空解析函数。路由层保留；既有会话仍可回看（实例
        // 与持久化保留），已存在会话再发消息回 harnessSessionGone、新建会话回
        // harnessNotFound 失败 ACK（harnessRuntime.ts 的解析兜底）。
        const removedIds = harnessIdsNeedingClose(lastLoadedConfig, undefined);
        await closeHarnessConnectionsEverywhere(removedIds);
        // 配置变更会关闭连接：被移除/禁用条目的握手登记一并清除。
        for (const id of removedIds) handshakeRegistry.clear(id);
        pool?.setResolveHarness(() => undefined);
        lastLoadedConfig = undefined;
        log(`reloaded: not configured (${deps.configFilePath}); route layer kept`);
        return { active: routeLayerInstalled, requiresRestart: false };
      }
      const enabled = config.harnesses.filter((entry) => entry.enabled !== false);
      // 复审 N4：先按 diff 关闭「配置变化 / 被禁用 / 被移除」harness 的既有连接，
      // 再换解析函数——两者之间没有窗口问题（解析函数不变时旧连接也已被关，新会话
      // 会按新配置重建）。被关连接上的在途 turn 由 runtime 的 onHarnessExit 以 error
      // 收尾（与 harness 崩溃同路径）。
      const changedIds = harnessIdsNeedingClose(lastLoadedConfig, config);
      await closeHarnessConnectionsEverywhere(changedIds);
      for (const id of changedIds) handshakeRegistry.clear(id);
      // reload 不重建池（既有实例的会话表、冷会话索引与预热结果保留）；池尚未创建
      // （启动时无文件）时不补建——路由层不在，建了也无路由方，等重启装配。
      pool?.setResolveHarness(makeResolver(enabled));
      lastLoadedConfig = config;
      log(`reloaded ${enabled.length} enabled harness(es): ${summaryOf(enabled) || "(none)"}`);
      return {
        active: routeLayerInstalled,
        ...(routeLayerInstalled ? { harnessCount: enabled.length } : {}),
        // 路由层未装配（本进程启动时无配置文件）：这次写入的配置要等重启才生效
        // （wrapAgentService 无法事后插入 services 集合），管理接口响应据此提示。
        requiresRestart: !routeLayerInstalled,
      };
    },

    routeLayerInstalled: () => routeLayerInstalled,

    workspaceInstanceCount: () => pool?.activeWorkspaceCount() ?? 0,

    getPool: () => pool,

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      // 顺序：任务索引 listener（挂在工作区实例的 runtime 上）→ facade 自己的订阅
      // 与帧 emitter → 全部 harness 子进程。只摘自己的资源，不 dispose base 的 agent
      // service（standalone server 的信号处理路径原本不 dispose agent service）。
      taskIndexSync?.dispose();
      taskIndexSync = undefined;
      facade?.detachHarness();
      facade = undefined;
      await pool?.closeAll();
      pool = undefined;
    },
  };
}
