/**
 * Agent Harness 管理逻辑（阶段 2b-3）：查看（脱敏）、增改、删除配置与测试连接。
 *
 * 职责边界：配置的读改写经 HarnessConfigStore（原子写 0600）；校验复用
 * parseHarnessConfig（command 只放行绝对路径或纯 basename）；写入后经
 * assembly.reload() 热生效（本进程启动时未装配路由层时 requiresRestart: true）。
 * 测试连接不读也不写配置，直接用传入的命令做一次 ACP initialize（复审 S1：并发上限 2）。
 *
 * upsert 合并语义（复审 S8，UI 契约）：按 id 整条替换，body 的 args/env/name/enabled
 * **缺省 = 保留原值**；`args: []` / `env: {}` = 显式清空；`env: {…}` = 整体替换。
 * env 增量：`envAdd` 新增/覆盖单键、`envRemoveKeys` 删键，可同时出现、与 `env` 互斥。
 * id 过 `^[a-z0-9][a-z0-9-]{0,63}$`（复审 N3）。安全纪律（同 acpConnection）：env 值
 * 与 args 可能含凭据——list 只回脱敏视图（env 只暴露键名、args 只有 argCount），args
 * 原文经 reveal 回填；test 错误与日志只含退出码/signal/脱敏 stderr（截 500）与 basename。
 * upsert/remove 错误消息不回显值。竞态（复审 S2）：接口写入经 Promise 链串行化；与
 * 外部手改并发是后写者胜。管理面是单用户本机场景（harnessAdminAccess.ts）。
 */
import path from "node:path";
import type { InitializeResponse } from "@agentclientprotocol/sdk";
import { createAcpHarnessConnection, type AcpHarnessExitInfo } from "./acpConnection.js";
import {
  parseHarnessConfig,
  type HarnessConfigEntry,
  type HarnessConfigStore,
  type RedactedHarnessConfigEntry,
  type RevealedHarnessConfigEntry,
} from "./harnessConfig.js";
import type { HarnessHostAssembly } from "./harnessHostAssembly.js";
import { redactSecrets } from "./mapping.js";
import {
  harnessHandshakeRegistry,
  normalizeHandshakeAuthMethods,
  type HarnessAuthMethodInfo,
  type HarnessHandshakeRegistry,
  type HarnessHandshakeView,
} from "./harnessHandshakeRegistry.js";
import {
  harnessEntryContentDiffers,
  parseUpsertBody,
  resolveUpsertEnv,
} from "./harnessAdminUpsert.js";

/** GET /api/agent-harness 的数据面（http 层补 available 与 manage 字段）。 */
export interface HarnessAdminListResult {
  /** 本进程路由层是否已装配（启动时配置文件存在即 true；决定 UI 的重启提示）。 */
  active: boolean;
  enabledCount: number;
  /** 脱敏视图（JSON.stringify 整个返回值也不泄漏 env 值）+ 最近握手信息。 */
  harnesses: Array<RedactedHarnessConfigEntry & HarnessHandshakeView>;
  /** 池里当前工作区实例数（运行态观测；未装配路由层时 0）。 */
  workspaceInstances: number;
}

export type HarnessUpsertResult =
  | { ok: true; harness: RedactedHarnessConfigEntry; requiresRestart: boolean }
  | { ok: false; error: string };

export type HarnessRemoveResult =
  | { ok: true; requiresRestart: boolean }
  | { ok: false; error: string };

export type HarnessConnectionTestResult =
  | {
      ok: true;
      durationMs: number;
      agentInfo: { name: string; version: string } | null;
      protocolVersion: number | null;
      authMethodCount: number;
      /** 归一化后的登录方式全量（认证指引数据面；与登记处一致）。 */
      authMethods: HarnessAuthMethodInfo[];
      capabilities: { loadSession: boolean; sessionCapabilityKeys: string[] };
    }
  | { ok: false; durationMs: number; error: string };

/**
 * http.ts 的 HttpServerOptions.agentHarnessAdmin（路由 + 访问判定所需上下文）；
 * hasAuthToken/allowLan 由 entry-http 从 env 注入。各方法入参形状见本文件头注释。
 */
export interface HarnessAdminApi {
  /** server 是否配置了 auth token（ZCODE_SERVER_AUTH_TOKEN；配了则全局中间件已校验）。 */
  readonly hasAuthToken: boolean;
  /** env ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN 的显式 opt-in（1/true/on/yes）。 */
  readonly allowLan: boolean;
  list(): Promise<HarnessAdminListResult>;
  /**
   * 单条回填视图（编辑表单用）：args 原文可见，env 值仍然不出（只暴露键名）；
   * id 不存在 → null。只挂受写接口同款门禁链保护的 reveal 端点，绝不进脱敏列表。
   */
  reveal(id: string): Promise<RevealedHarnessConfigEntry | null>;
  upsert(raw: unknown): Promise<HarnessUpsertResult>;
  /** 入参 { id }；id 不存在 → 幂等成功（不写文件不 reload）。 */
  remove(raw: unknown): Promise<HarnessRemoveResult>;
  /**
   * 两种形态：{ command, args?, env? } 用传入命令测（不读不写配置）；{ id } 用已保存
   * 条目测（env 值只在服务端可见）。两种都不写配置。
   */
  test(raw: unknown): Promise<HarnessConnectionTestResult>;
}

export interface HarnessAdminDeps {
  assembly: HarnessHostAssembly;
  configStore: HarnessConfigStore;
  /** 握手登记处（缺省进程级单例；测试注入隔离实例）。 */
  handshakeRegistry?: HarnessHandshakeRegistry;
  /** 日志只含 basename/数量/时长；args 与 env 值绝不进日志。 */
  log?(message: string): void;
  hasAuthToken: boolean;
  allowLan: boolean;
  /** test 的 initialize 超时（生产 2 分钟：npx 首次启动要联网下载；测试注入 1 秒）。 */
  testTimeoutMs?: number;
}

/** initialize 超时：harness 冷启动 + 握手给 2 分钟（npx 首次启动要下载）。 */
const DEFAULT_TEST_TIMEOUT_MS = 120_000;
/** 错误里 stderr 尾部的最大字符数（先 redactSecrets 再截断）。 */
const TEST_ERROR_STDERR_CHARS = 500;
/** 同时进行的测试连接上限（第 3 个起立即拒绝，不占进程）。 */
const MAX_CONCURRENT_TESTS = 2;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** 单条目校验：复用配置文件同一套 parseHarnessConfig，把 harnesses[0] 前缀换成 harness。 */
function validateSingleEntry(
  raw: unknown,
  idPlaceholder: string,
): { ok: true; entry: HarnessConfigEntry } | { ok: false; error: string } {
  // id 占位：test 的 spec 只有 command/args/env——校验规则（含 id 格式）与配置文件
  // 同源，占位后校验其余字段。upsert 的入参在 parseUpsertBody 里已显式校验 id 并
  // 合并出完整条目，传入前 id 已是合法值（占位不会被用到）。
  const candidate =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? { id: idPlaceholder, ...(raw as Record<string, unknown>) }
      : raw;
  const result = parseHarnessConfig({ version: 1, harnesses: [candidate] });
  if (!result.ok) {
    return { ok: false, error: result.error.replaceAll("harnesses[0]", "harness") };
  }
  const entry = result.config.harnesses[0];
  return entry !== undefined ? { ok: true, entry } : { ok: false, error: "harness entry missing" };
}

export function createHarnessAdmin(deps: HarnessAdminDeps): HarnessAdminApi {
  const log = (message: string): void => deps.log?.(`[agent-harness:admin] ${message}`);
  const handshakeRegistry = deps.handshakeRegistry ?? harnessHandshakeRegistry;
  const testTimeoutMs = deps.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
  let activeTests = 0;
  /** 复审 S2：配置读改写的进程内互斥链（upsert/remove 串行；失败只交给发起方）。 */

  let configWriteChain: Promise<unknown> = Promise.resolve();
  const serializeConfigWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const next = configWriteChain.then(task, task);
    configWriteChain = next.catch(() => undefined);
    return next;
  };

  /** 测试连接的并发名额（复审 S1：上限 MAX_CONCURRENT_TESTS，超出立即拒绝、不占进程）。 */
  async function runTestWithSlot(
    entry: HarnessConfigEntry,
    startedAt: number,
  ): Promise<HarnessConnectionTestResult> {
    if (activeTests >= MAX_CONCURRENT_TESTS) {
      return { ok: false, durationMs: 0, error: "too many concurrent tests" };
    }
    activeTests += 1;
    try {
      return await runConnectionTest(entry, startedAt);
    } finally {
      activeTests -= 1;
    }
  }

  async function testConnection(raw: unknown): Promise<HarnessConnectionTestResult> {
    const startedAt = Date.now();
    const requestedId =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as { id?: unknown }).id
        : undefined;
    if (requestedId !== undefined) {
      // 按已保存配置测试：env 值只在配置文件里；id 不存在是「测试结果」（ok:false）。
      if (typeof requestedId !== "string" || requestedId.trim() === "") {
        return { ok: false, durationMs: 0, error: "harness.id must be a non-empty string" };
      }
      const config = await deps.configStore.read();
      const saved = config?.harnesses.find((entry) => entry.id === requestedId);
      if (saved === undefined) {
        return { ok: false, durationMs: 0, error: `harness not found: ${requestedId}` };
      }
      const result = await runTestWithSlot(saved, startedAt);
      // 成功后写握手登记处（command 形态没有 id，不写）。
      if (result.ok) {
        handshakeRegistry.record(saved.id, {
          authMethods: result.authMethods,
          agentInfo: result.agentInfo,
        });
      }
      return result;
    }
    const validated = validateSingleEntry(raw, "connection-test");
    if (!validated.ok) {
      return { ok: false, durationMs: 0, error: validated.error };
    }
    return runTestWithSlot(validated.entry, startedAt);
  }

  async function runConnectionTest(
    entry: HarnessConfigEntry,
    startedAt: number,
  ): Promise<HarnessConnectionTestResult> {
    const commandBasename = path.basename(entry.command);
    // 不读不写配置：直接 spawn + initialize（反向请求代答取消；onExit 供错误组装）。
    let exitInfo: AcpHarnessExitInfo | undefined;
    const connection = createAcpHarnessConnection({
      command: entry.command,
      args: entry.args ?? [],
      ...(entry.env !== undefined ? { env: entry.env } : {}),
      onSessionUpdate: () => {},
      onPermissionRequest: (args) => args.respond({ outcome: { outcome: "cancelled" } }),
      onElicitationRequest: (args) => args.respond({ action: "cancel" }),
      onExit: (info) => {
        exitInfo = info;
      },
      log,
    });
    let initialized: InitializeResponse | undefined;
    let failure: string | undefined;
    try {
      initialized = await withTimeout(connection.initialize(), testTimeoutMs);
    } catch (error) {
      // 外层超时与内层超时/进程退出都落到这里；message 只含超时/退出码/signal 形状。
      failure = error instanceof Error ? error.message : String(error);
    }
    // 无论成败都回收进程组（close 幂等：stdin.end → grace → SIGKILL 兜底超时进程）。
    await connection.close();
    const durationMs = Date.now() - startedAt;
    if (initialized === undefined) {
      // close await exitWaiter 后必然已赋值：即使 initialize 因连接关闭失败，
      // 这里也能补上退出码/signal（超时分支为 SIGKILL）。
      const exitPart =
        exitInfo !== undefined
          ? ` (exit code=${String(exitInfo.code)} signal=${String(exitInfo.signal)})`
          : "";
      const stderrTail =
        exitInfo !== undefined && exitInfo.stderrTail !== ""
          ? `; stderr: ${redactSecrets(exitInfo.stderrTail).slice(-TEST_ERROR_STDERR_CHARS)}`
          : "";
      const error = `connection test failed for ${commandBasename}${exitPart}: ${failure ?? "unknown error"}${stderrTail}`;
      log(`connection test failed: command=${commandBasename} durationMs=${String(durationMs)}`);
      return { ok: false, durationMs, error };
    }
    const capabilities = initialized.agentCapabilities;
    const agentInfo = initialized.agentInfo;
    const authMethods = normalizeHandshakeAuthMethods(initialized.authMethods);
    log(
      `connection test ok: command=${commandBasename} durationMs=${String(durationMs)} authMethods=${String(authMethods.length)}`,
    );
    return {
      ok: true,
      durationMs,
      agentInfo:
        agentInfo && typeof agentInfo.name === "string" && typeof agentInfo.version === "string"
          ? { name: agentInfo.name, version: agentInfo.version }
          : null,
      protocolVersion:
        typeof initialized.protocolVersion === "number" ? initialized.protocolVersion : null,
      authMethodCount: authMethods.length,
      authMethods,
      capabilities: {
        loadSession: capabilities?.loadSession === true,
        sessionCapabilityKeys: Object.keys(capabilities?.sessionCapabilities ?? {}),
      },
    };
  }

  return {
    hasAuthToken: deps.hasAuthToken,
    allowLan: deps.allowLan,

    async list(): Promise<HarnessAdminListResult> {
      const config = await deps.configStore.read();
      const harnesses = config === undefined ? [] : deps.configStore.redacted(config);
      return {
        active: deps.assembly.routeLayerInstalled(),
        enabledCount: harnesses.filter((entry) => entry.enabled).length,
        harnesses: harnesses.map((entry) => ({
          ...entry,
          // 最近一次成功握手（无登记时双 null；写入方：test 连接 / 运行时 onHandshake）。
          ...(handshakeRegistry.get(entry.id) ?? { authMethods: null, agentInfo: null }),
        })),
        workspaceInstances: deps.assembly.workspaceInstanceCount(),
      };
    },

    async reveal(id: string): Promise<RevealedHarnessConfigEntry | null> {
      const config = await deps.configStore.read();
      if (config === undefined) return null;
      return deps.configStore.revealEntry(config, id);
    },

    async upsert(raw: unknown): Promise<HarnessUpsertResult> {
      // 字段级校验在读文件之前（形状错误不触发 IO）；读改写进互斥链（复审 S2）。
      // 合并语义：缺省字段保留原值（新建时缺省取空值）；command 缺省也保留原值
      // （新建时必填，由合并后的 validateSingleEntry 把关）。
      const parsed = parseUpsertBody(raw);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      return serializeConfigWrite(async () => {
        const { id, patch } = parsed;
        const current = (await deps.configStore.read()) ?? { version: 1, harnesses: [] };
        const existing = current.harnesses.find((entry) => entry.id === id);
        // 合并语义（复审 S8）：缺省字段保留原值（新建取空值）——command 也一样，界面只改
        // 名字时不必重填命令；新建条目缺 command 会在下面的校验被拒。
        // 合并后的完整条目再过 parseHarnessConfig（command 路径规则等同源校验）。
        const env = resolveUpsertEnv(existing?.env, patch);
        // name 显式传空串 = 清除展示名（之后显示回退为 id）；缺省才是保留原值。
        const name = patch.name === "" ? undefined : (patch.name ?? existing?.name);
        const merged: HarnessConfigEntry = {
          id,
          // 空串只为通过类型；新建且未提供 command 时由 validateSingleEntry 报错。
          command: patch.command ?? existing?.command ?? "",
          ...(name !== undefined ? { name } : {}),
          ...(patch.args !== undefined
            ? { args: patch.args }
            : existing?.args !== undefined
              ? { args: existing.args }
              : {}),
          ...(env !== undefined ? { env } : {}),
          ...(patch.enabled !== undefined
            ? { enabled: patch.enabled }
            : existing?.enabled !== undefined
              ? { enabled: existing.enabled }
              : {}),
        };
        const validated = validateSingleEntry(merged, id);
        if (!validated.ok) return { ok: false, error: validated.error };
        const entry = validated.entry;
        // read → 按 id 替换或追加 → write（原子写 0600）→ reload 热生效。文件损坏时
        // read 抛错向上（http 层 500）——静默覆盖会丢掉用户手写的其它条目。
        const harnesses = current.harnesses.some((existingEntry) => existingEntry.id === id)
          ? current.harnesses.map((existingEntry) =>
              existingEntry.id === id ? entry : existingEntry,
            )
          : [...current.harnesses, entry];
        await deps.configStore.write({ version: 1, harnesses });
        // 只在会关连接的生命周期字段变化时清握手登记（与 harnessHostAssembly 的
        // entryContentDiffers 同口径：command/args/env；第一批定死「只改展示名不关
        // 进程」——name/enabled 变化不清，登记保留）。enabled 的关闭场景由 reload
        // 的差集兜底清除。
        const lifecycleChanged = harnessEntryContentDiffers(entry, existing ?? { id, command: "" });
        if (lifecycleChanged) handshakeRegistry.clear(id);
        const reload = await deps.assembly.reload();
        log(`upserted harness id=${entry.id} command=${path.basename(entry.command)}`);
        return {
          ok: true,
          harness: deps.configStore.redacted({ version: 1, harnesses: [entry] })[0]!,
          requiresRestart: reload.requiresRestart,
        };
      });
    },

    async remove(raw: unknown): Promise<HarnessRemoveResult> {
      const id =
        typeof raw === "object" && raw !== null && typeof (raw as { id?: unknown }).id === "string"
          ? (raw as { id: string }).id
          : undefined;
      if (id === undefined || id.trim() === "") {
        return { ok: false, error: "body must be { id: string }" };
      }
      // 读改写进互斥链（复审 S2）：与并发 upsert 串行，不互相覆盖。
      return serializeConfigWrite(async () => {
        const current = await deps.configStore.read();
        if (current === undefined || !current.harnesses.some((entry) => entry.id === id)) {
          // 幂等成功：不写文件不 reload；requiresRestart 反映现状（见头注释）。
          const requiresRestart = current !== undefined && !deps.assembly.routeLayerInstalled();
          log(`removed harness id=${id} (idempotent, config untouched)`);
          return { ok: true, requiresRestart };
        }
        await deps.configStore.write({
          version: 1,
          harnesses: current.harnesses.filter((entry) => entry.id !== id),
        });
        handshakeRegistry.clear(id);
        const reload = await deps.assembly.reload();
        log(`removed harness id=${id}`);
        return { ok: true, requiresRestart: reload.requiresRestart };
      });
    },

    test: testConnection,
  };
}
