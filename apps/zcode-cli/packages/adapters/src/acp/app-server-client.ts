import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";

// ============================================================
// zcode-protocol app-server 子进程的 NDJSON over stdio 客户端
// ============================================================
// 协议约定：NDJSON over stdio、JSON-RPC 风格但无 jsonrpc 字段；事件通知为
// { method: "session/event", params: envelope }（bootstrap server-operations.ts
// sendProtocolSessionEvent 的 envelope）。从 index.ts 拆出，让桥主体不超过
// oxlint 的单文件行数上限。

export interface AcpPendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export interface BridgeDeps {
  onNotification(method: string, params: unknown): void;
  onServerRequest(method: string, id: number | string, params: unknown): void;
  onExit(code: number | null): void;
  /**
   * 诊断日志（缺省丢弃）：stdout 回调抛出后的报告出口。**不得**用 console.* ——
   * 桥进程的 stdout 是 ACP 的 NDJSON 协议通道。
   */
  log?: (message: string) => void;
}

/** 桥发给 app-server 的 runtime 偏好缺省值（session/requestRuntimePreferences 应答）。 */
export const RUNTIME_PREFERENCES_DEFAULT = {
  nativeSearchEnhancementsEnabled: false,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: true,
  modelContextBudgetStrategy: "preflight-v1",
} as const;

/** session/prompt 兜底超时的默认值（既有行为：10 分钟）。 */
const DEFAULT_PROMPT_TIMEOUT_MS = 10 * 60 * 1_000;

/** 覆盖 session/prompt 兜底超时的环境变量（首次 session/prompt 才读，运行期不改）。 */
export const ACP_PROMPT_TIMEOUT_ENV = "ZCODE_ACP_PROMPT_TIMEOUT_MS";

const PROMPT_TIMEOUT_MIN_MS = 60_000;
const PROMPT_TIMEOUT_MAX_MS = 86_400_000;

/**
 * 解析 prompt 兜底超时环境变量：设置时必须是 [60s, 24h] 内的纯十进制整数
 * （严格 /^\d+$/：parseInt/Number 都会吞掉前后空白与小数，放行会静默改语义），
 * 否则回退默认值并经 onInvalid 警告一次。promptFallbackTimeoutMs()（下）传
 * stderr 写入——本模块不得用 console.*：桥进程的 stdout 是 ACP 的 NDJSON 协议通道。
 */
export function resolvePromptTimeoutMs(
  raw: string | undefined,
  onInvalid?: (message: string) => void,
): number {
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (parsed >= PROMPT_TIMEOUT_MIN_MS && parsed <= PROMPT_TIMEOUT_MAX_MS) {
      return parsed;
    }
  }
  if (raw !== undefined && onInvalid) {
    onInvalid(
      `zcode acp: ignoring invalid ${ACP_PROMPT_TIMEOUT_ENV}="${raw}" ` +
        `(expected integer in [${PROMPT_TIMEOUT_MIN_MS}, ${PROMPT_TIMEOUT_MAX_MS}]); ` +
        `using default ${DEFAULT_PROMPT_TIMEOUT_MS}ms`,
    );
  }
  return DEFAULT_PROMPT_TIMEOUT_MS;
}

/**
 * session/prompt 的兜底超时：turn 完成事件丢失时不能让请求永久挂起。**首次调用**
 * 时按环境变量解析一次并缓存（评测 30 分钟任务需要拉长，见 ACP_PROMPT_TIMEOUT_ENV）：
 * 惰性求值保证非 acp 子命令（module 被静态 import）不会因为该变量非法而在启动时
 * 打印告警——只有真正跑到 ACP 兜底计时器的进程才解析。
 */
let promptFallbackTimeoutMsCache: number | undefined;

export function promptFallbackTimeoutMs(): number {
  promptFallbackTimeoutMsCache ??= resolvePromptTimeoutMs(
    process.env[ACP_PROMPT_TIMEOUT_ENV],
    (message) => process.stderr.write(`${message}\n`),
  );
  return promptFallbackTimeoutMsCache;
}

/** 仅供测试：清掉首次解析的缓存（非法值告警「只一次」与惰性求值都以它为前提）。 */
export function resetPromptFallbackTimeoutMsForTests(): void {
  promptFallbackTimeoutMsCache = undefined;
}

/**
 * session/cancel 后等待 cancelled 终态事件的兜底：app-server 应对取消尽快回报
 * turn.completed(resultType=cancelled)，超时则直接按 cancelled 收尾，不吊着客户端。
 */
export const ACP_CANCEL_FALLBACK_TIMEOUT_MS = 10 * 1_000;

/** kill() 的 SIGTERM → SIGKILL 升级间隔：进程 5s 内仍存活即强杀。 */
const SIGKILL_ESCALATION_MS = 5 * 1_000;

/**
 * 用量策略：ACP 的 UsageUpdate 是 { used: number, size: number }，size（上下文
 * 窗口）必填；zcode-protocol 的 ZCodeUsage（packages/shared zcode-task-types-core.ts）
 * 只有 token 计数、没有窗口大小。编造一个 size 会把客户端的上下文用量条指向
 * 错误刻度，因此只有拿得到窗口大小时才发 usage_update：优先环境变量
 * ZCODE_ACP_CONTEXT_WINDOW_SIZE（正整数，桥实例创建时读一次），其次宽松读取
 * wire 上 turn.completed 可能附带的 usage.contextWindowSize。两者都缺则不发。
 */
const CONTEXT_WINDOW_SIZE_ENV = "ZCODE_ACP_CONTEXT_WINDOW_SIZE";

export function readContextWindowSizeEnv(): number | undefined {
  const raw = process.env[CONTEXT_WINDOW_SIZE_ENV];
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** initialize 的 clientCapabilities 里本桥关心的部分（宽松读取）。 */
export interface ClientCapabilitiesWire {
  elicitation?: { form?: unknown } | null;
  /**
   * M6：SDK 要求客户端声明 session.notices 后 agent 才可发 notice
   * （types.gen.d.ts:3422-3435）；compaction_update 同为能力门禁更新
   * （CompactionUpdate 文档要求 ClientSessionCapabilities::compaction）。
   */
  session?: { notices?: unknown; compaction?: unknown } | null;
}

export interface AcpClientLike {
  notify(method: string, params: unknown): void;
  request(method: string, params: unknown): Promise<unknown>;
}

export class ZCodeAppServerClient {
  private nextId = 1;
  private readonly pending = new Map<number, AcpPendingRequest>();
  private buffer = "";
  private readonly deps: BridgeDeps;
  readonly process: ChildProcess;
  /** 进程已退出（error/close → failAll 置位）后的错误；置位后 request() 立即 reject。 */
  private exitFailure: Error | undefined;
  /** onExit 的上报守卫：error / close 都可能触发，每个实例至多上报一次（F8a）。 */
  private exitNotified = false;
  /** SIGKILL 升级计时器（kill() 可能被多次调用：只保留一个）。 */
  private sigkillTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `env`：**完整 spawn env**（宿主按 host 进程管理器同款次序组装后传入；组装方
   * 是 acp-server 的 serverAcp.ts，见其 spawnAppServer 注释——acp-bridge 模块清单
   * requires 为空，sanitize/runtime-env 的 shared 依赖必须留在宿主侧）。缺省不传
   * env 选项，子进程原样继承宿主 process.env（stdio 宿主现状不变）。
   *
   * 宿主组装次序与 packages/services/src/zcode-agent/zcodeAgentProcessManager.ts:1264-1277
   * 的 childEnv 逐层一致：sanitizeZCodeRuntimeEnv(process.env) 基底（剔除 CUA broker
   * 凭据、telemetry 敏感键、包管理器代理变量等）→ ZCODE_RUNTIME_ENV 重推导注入 →
   * resolveSpawnEnv 结果覆盖；其中 undefined 值的键在 child_process.spawn 组装
   * envPairs 时被跳过，等价于「删除该键」（node.ts resolveSpawnEnv 用
   * `key: undefined` 表达删除预装工具标记，语义一致）。host 的 childEnv 还有三层
   * （effectiveCommand.env、GEN_UI_OUTPUT_ROOT_ENV、workspaceIdentity/E2E 覆盖 env）：
   * 均不在 resolveSpawnEnv 结果里，桥的场景不适用，宿主不复制。
   */
  constructor(
    command: string,
    args: readonly string[],
    cwd: string,
    deps: BridgeDeps,
    env?: Record<string, string | undefined>,
  ) {
    this.deps = deps;
    this.process = spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
      ...(env ? { env } : {}),
    });
    this.process.stdout?.setEncoding("utf8");
    this.process.stdout?.on("data", (chunk: string) => this.consume(chunk));
    // stdin 写入失败（子进程退出后的 EPIPE、dispose kill 之后的在途 write 等）不设
    // 监听会变成 uncaught exception 打穿宿主进程；进程的 error/close 事件已负责
    // reject 全部 pending 并触发 onExit，这里只收口流级 error。
    this.process.stdin?.on("error", () => {});
    // F8(a)：error 事件（spawn ENOENT、进程被信号杀死等）不一定伴随 close（两者
    // 都有时 close 后到）。两个事件都尝试上报，onExit 由 notifyExit 内部守卫保证
    // 每个实例至多一次。
    this.process.on("error", (error) => {
      this.failAll(error);
      this.notifyExit(null);
    });
    this.process.on("close", (code) => {
      this.failAll(new Error(`app-server exited with code ${code ?? "unknown"}`));
      this.notifyExit(code);
    });
  }

  /**
   * onExit 的单次守卫：`error` 与 `close` 可能先后都触发（实测 cwd 不存在时是
   * `error(ENOENT)` → `close(-2)`，没有 exit 事件），只在第一次上报——上层按
   * 「app-server 退出」清会话表的操作重复执行会把重试后的新子进程会话一并清掉。
   */
  private notifyExit(code: number | null): void {
    if (this.exitNotified) return;
    this.exitNotified = true;
    this.deps.onExit(code);
  }

  /**
   * F6/R4c：stdout 回调不得把异常抛进子进程的 data 事件（= uncaught exception）。
   * 反向请求处理失败时除了记日志还要回一个错误响应——只吞不答的话 app-server 会
   * 持续重发同一业务请求（bootstrap server.ts:1188-1226 的重宣告机制）。
   */
  private runCallback(
    kind: "notification" | "request",
    method: string,
    id: number | string | undefined,
    action: () => void,
  ): void {
    try {
      action();
    } catch (error) {
      // stdio 宿主下这会让桥进程死，WS 宿主下整个 Web server 进程崩溃；吞掉并
      // 经注入的日志出口报告（未注入 log 时静默——保持既有无日志通道的行为）。
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log?.(`zcode acp: app-server ${kind} callback failed (${method}): ${message}`);
      if (kind === "request" && id !== undefined) {
        try {
          this.respond(id, {
            error: { code: -32603, message: `zcode acp: request handler failed: ${message}` },
          });
        } catch {
          // stdin 已销毁（进程退出中）：没有可应答的对象。
        }
      }
    }
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof message.method === "string" && message.id !== undefined) {
        const id = message.id as number | string;
        this.runCallback("request", message.method, id, () =>
          this.deps.onServerRequest(message.method as string, id, message.params),
        );
      } else if (typeof message.method === "string") {
        this.runCallback("notification", message.method, undefined, () =>
          this.deps.onNotification(message.method as string, message.params),
        );
      } else if (typeof message.id === "number" && message.error) {
        const entry = this.pending.get(message.id);
        if (entry) {
          this.pending.delete(message.id);
          const error = message.error as { message?: string };
          entry.reject(new Error(String(error.message ?? "app-server request failed")));
        }
      } else if (typeof message.id === "number") {
        const entry = this.pending.get(message.id);
        if (entry) {
          this.pending.delete(message.id);
          entry.resolve(message.result);
        }
      }
    }
  }

  request<T>(method: string, params: unknown): Promise<T> {
    // 已退出的进程上 stdin 写入是静默的：登记的 pending 永不结算，调用方永久挂起
    // （close 已触发过、不会再 failAll）。置位后直接 reject 同一个退出错误。
    if (this.exitFailure) {
      return Promise.reject(this.exitFailure);
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.process.stdin?.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  respond(id: number | string, body: unknown): void {
    this.process.stdin?.write(`${JSON.stringify({ id, ...((body ?? {}) as object) })}\n`);
  }

  notify(method: string, params: unknown): void {
    this.process.stdin?.write(`${JSON.stringify({ method, params })}\n`);
  }

  /**
   * 主动回收子进程：ACP 连接（stdio 进程 / WS 连接）关闭时常驻调用方必须显式
   * kill，否则 app-server 的 stdin 管道不关、不触发 owner-disconnected 清理
   * （bootstrap zcode-protocol/server.ts disconnectClient），子进程与 resident
   * 会话在常驻 server 进程内永久存活。SIGTERM 即断管道，close 事件再 reject
   * 全部 pending 请求。
   *
   * F8(d)：SIGTERM 可能被忽略（app-server 卡在不可中断的同步调用里）。发完
   * SIGTERM 起 5s 升级计时器，进程仍未退出则 SIGKILL；计时器 unref()——WS 宿主是
   * 常驻进程，不能被一个等待升级的 timer 拖住；进程 close 时清掉。
   */
  kill(): void {
    try {
      this.process.stdin?.end();
    } catch {
      // 进程可能已退出；close 处理器已回收 pending。
    }
    if (!this.process.killed) {
      this.process.kill("SIGTERM");
    }
    this.scheduleSigkillEscalation();
  }

  /** SIGKILL 升级（见 kill()）：进程已退出则什么都不做，计时器不占事件循环。 */
  private scheduleSigkillEscalation(): void {
    if (this.exitNotified) return;
    // kill() 可能被调用多次（dispose 与连接关闭两条路径）：只留一个升级计时器。
    if (this.sigkillTimer) return;
    this.sigkillTimer = setTimeout(() => {
      this.sigkillTimer = undefined;
      if (this.process.exitCode !== null || this.process.signalCode !== null) return;
      try {
        this.process.kill("SIGKILL");
      } catch {
        // 进程在检查与 kill 之间退出（ESRCH）：close 已回收 pending。
      }
    }, SIGKILL_ESCALATION_MS);
    // unref：常驻宿主（WS server）不能因为一个等待升级的 timer 无法退出。
    this.sigkillTimer.unref?.();
    this.process.once("close", () => {
      if (this.sigkillTimer) {
        clearTimeout(this.sigkillTimer);
        this.sigkillTimer = undefined;
      }
    });
  }

  private failAll(error: Error): void {
    this.exitFailure ??= error;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }
}
