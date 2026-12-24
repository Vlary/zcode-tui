/**
 * 与一个外部 harness（ACP agent 进程）之间的一条连接。
 *
 * 职责边界：spawn 子进程 + NDJSON 建连 + initialize + 会话级请求（带超时）+ 反向请求
 * （permission / elicitation）的挂起应答管理 + 进程退出收尾。会话内容到 V4 的投影不在
 * 这里（sessionProjection.ts），命令语义裁决不在这里（commandHandler.ts）。
 *
 * 安全边界：harness 的 env 只经 spawn 注入，绝不写进任何日志；stderr 只保留末尾 8KB
 * 供崩溃诊断，且落日志前必须过 redactSecrets 脱敏。
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client,
  ndJsonStream,
  type ClientConnection,
  type CreateElicitationResponse,
  type InitializeResponse,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PermissionOption,
  type PromptResponse,
  type RequestPermissionResponse,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { z } from "zod";
import { stderrTailSummary } from "./mapping.js";

// 日志不加前缀：生产装配只有最外层 assembly 叠一次前缀（审查修复 S3），内层透传。

/**
 * initialize 超时：harness 进程冷启动 + 初始化握手。给 2 分钟是因为 command 可以是
 * `npx -y <包名>` 这种形式——首次启动要联网下载安装（实测几十秒）；进程自己退出时在途请求
 * 会立即 reject，所以调大它只会拖慢「进程活着却始终不响应」这一种情况。
 */
const INITIALIZE_TIMEOUT_MS = 120_000;
/** 其余会话级请求超时。 */
const SESSION_REQUEST_TIMEOUT_MS = 30_000;
/** close() 时优雅退出窗口；超时 SIGKILL。 */
const CLOSE_GRACE_MS = 3_000;
/** stderr 尾部保留字节数（崩溃诊断用）。 */
const STDERR_TAIL_BYTES = 8 * 1024;
/** session/delete 这类生命周期请求的超时（带外清理，不宜久等）。 */
const SESSION_LIFECYCLE_TIMEOUT_MS = 5_000;

/**
 * agentCapabilities.sessionCapabilities.delete 的保守解析：声明了（值为对象，如 `{}`）
 * 才算支持；响应缺少、null 或形状不对一律 false——未声明的方法绝不调用（ACP 1.9：
 * 真实 harness 对这些键的声明是可选的，OpenCode 就不声明 delete）。
 */
export function parseSessionDeleteCapability(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const declared = (value: unknown): boolean => typeof value === "object" && value !== null;
  return declared((raw as { delete?: unknown }).delete);
}

/**
 * ACP 权限选项 → V4 permission payload options。
 * optionId 原样保留 ACP 值（回传 session/request_permission 时必须用它）；
 * label 取 ACP 的 name；未知 kind 兜底为 "custom"（ACP kind 是闭集，正常不会命中）。
 */
export function acpPermissionOptionsToV4(options: readonly PermissionOption[]): Array<{
  optionId: string;
  label: string;
  kind: "allowOnce" | "allowAlways" | "deny" | "custom";
}> {
  return options.map((option) => {
    let kind: "allowOnce" | "allowAlways" | "deny" | "custom";
    switch (option.kind) {
      case "allow_once":
        kind = "allowOnce";
        break;
      case "allow_always":
        kind = "allowAlways";
        break;
      case "reject_once":
      case "reject_always":
        kind = "deny";
        break;
      default:
        kind = "custom";
        break;
    }
    return { optionId: option.optionId, label: option.name, kind };
  });
}

export interface AcpHarnessExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
}

/**
 * session/update 的顶层宽松校验（防线 1）：SDK 1.9.0 内置的 zSessionNotification 对
 * plan_update 的 entries 做默认 zod 解析——缺少必填 priority 的条目会被剥掉、它不
 * 认识的嵌套扩展字段会被丢弃（并非不认识 plan 系列，PlanItems 的形状本身在 SDK 里）。
 * 自定义 parse 的理由是重放路径要保留任意嵌套字段与扩展键，条目级防御交给投影分支。
 * 这里只校验顶层（sessionId 非空字符串、update 带非空 sessionUpdate 字符串），嵌套
 * 字段 passthrough 原样保留——投影入口与各分支再做各自的字段防御（防线 2/3）。注：
 * SDK 路由器对其余未自定义 parse 的通知目前是第一道门（顶层畸形会先被它丢弃），
 * 本校验防御的是其它连接形态与直调路径。
 */
export const sessionNotificationSchema = z.object({
  sessionId: z.string().min(1),
  update: z.object({ sessionUpdate: z.string().min(1) }).passthrough(),
});

/**
 * 连接层 onNotification 用的 parse 包装（单测直调它——SDK 路由器在连接层先把顶层
 * 畸形拒掉，连接层测试无法区分两种 parse；单测绕开连接层直调才能确定性地覆盖本校验）。
 */
export function parseSessionNotification(params: unknown): {
  sessionId: string;
  update: SessionUpdate;
} {
  return sessionNotificationSchema.parse(params) as {
    sessionId: string;
    update: SessionUpdate;
  };
}

export interface AcpHarnessConnectionDeps {
  command: string;
  args: readonly string[];
  /** 追加在 process.env 之上的 env（绝不写进日志）。 */
  env?: Readonly<Record<string, string>>;
  cwd?: string;
  onSessionUpdate(sessionId: string, update: SessionUpdate): void;
  onPermissionRequest(args: {
    sessionId: string;
    toolCall: { toolCallId: string; title?: string | null; rawInput?: unknown };
    options: readonly PermissionOption[];
    /** 调用才回包（RequestPermissionResponse 形状）；连接关闭时由连接层代答 cancelled。 */
    respond(response: RequestPermissionResponse): void;
  }): void;
  onElicitationRequest(args: {
    sessionId: string;
    request: { message: string; requestedSchema?: unknown };
    respond(response: CreateElicitationResponse): void;
  }): void;
  onExit(info: AcpHarnessExitInfo): void;
  log(message: string): void;
}

export interface AcpHarnessConnection {
  initialize(): Promise<InitializeResponse>;
  requestSessionNew(cwd: string): Promise<NewSessionResponse>;
  requestSessionLoad(cwd: string, sessionId: string): Promise<LoadSessionResponse>;
  requestSessionSetMode(sessionId: string, modeId: string): Promise<void>;
  /**
   * session/set_config_option：成功响应带全量新目录（ACP 1.9 SetSessionConfigOption-
   * Response.configOptions），原样返回（归一化在调用方）；boolean 值按协议带 type:"boolean"。
   */
  requestSessionSetConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<unknown>;
  /** 不设超时：由 session/cancel 与进程退出收尾。 */
  requestSessionPrompt(sessionId: string, text: string): Promise<PromptResponse>;
  notifySessionCancel(sessionId: string): Promise<void>;
  /** session/close（5 秒超时）：错误向上抛，由调用方决定吞掉（只在声明了 close 时调用）。 */
  /** session/delete（5 秒超时）：错误向上抛，由调用方决定吞掉（只在声明了 delete 时调用）。 */
  requestSessionDelete(acpSessionId: string): Promise<void>;
  /**
   * 握手是否声明 sessionCapabilities.delete（未 initialize 前恒 false——未声明的方法
   * 绝不调用；session/close 不在此列：关闭连接的路径都是「会话保留」场景，见
   * harnessRuntime 的关闭路径注释）。
   */
  readonly sessionDeleteCapability: boolean;
  close(): Promise<void>;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, method: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`acp request timeout after ${timeoutMs}ms: ${method}`));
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

export function createAcpHarnessConnection(deps: AcpHarnessConnectionDeps): AcpHarnessConnection {
  const log = (message: string): void => deps.log(message);
  // env 只进 spawn，不进任何日志（上面 log 均不携带 env）。
  // detached + 负 pid：经 npx 等包装启动时孙进程同组收割，SIGKILL 不再只杀直接子进程。
  // Windows 无进程组信号语义，保持普通 kill（本模块仅服务 POSIX 部署面）。
  const useProcessGroup = process.platform !== "win32";
  const child = spawn(deps.command, [...deps.args], {
    cwd: deps.cwd,
    env: { ...process.env, ...deps.env },
    stdio: ["pipe", "pipe", "pipe"],
    ...(useProcessGroup ? { detached: true } : {}),
  });

  let stderrTail = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    // 有界缓冲：只保留末尾 8KB，防止长跑 harness 的 stderr 撑爆内存。
    stderrTail =
      (stderrTail + chunk).length > STDERR_TAIL_BYTES
        ? (stderrTail + chunk).slice(stderrTail.length + chunk.length - STDERR_TAIL_BYTES)
        : stderrTail + chunk;
  });

  // 反向请求的挂起应答：连接关闭 / 进程退出时代答 cancelled/cancel 并清空。
  // settled 防止 exit 代答与显式 respond 双发。
  const pendingClientResponses = new Set<{ settled: boolean; cancel(): void }>();
  // 在途正向请求：进程退出时全部 reject（带退出码与 stderr 尾部）。
  const inflightRejecters = new Set<(error: Error) => void>();

  const clientApp = client({ name: "zcode-harness" });
  // 握手声明的会话能力（initialize 后更新；之前/未声明时恒 false）。
  let sessionDeleteCapability = false;
  // session/update 用自定义 parse 的 onNotification 重载（schema 见模块顶层的
  // sessionNotificationSchema）。parse 抛错时 jsonrpc 层 catch 后忽略该通知
  //（连接与后续通知不受影响）。
  clientApp.onNotification(
    "session/update",
    {
      parse: parseSessionNotification,
    },
    (context) => {
      deps.onSessionUpdate(context.params.sessionId, context.params.update);
    },
  );
  clientApp.onRequest(
    "session/request_permission",
    (context): Promise<RequestPermissionResponse> => {
      return new Promise<RequestPermissionResponse>((resolve) => {
        const pending: { settled: boolean; cancel(): void } = {
          settled: false,
          cancel(): void {
            // RequestPermissionResponse 形状：outcome 的 cancelled 分支。
            settle({ outcome: { outcome: "cancelled" } });
          },
        };
        const settle = (response: RequestPermissionResponse): void => {
          if (pending.settled) return;
          pending.settled = true;
          pendingClientResponses.delete(pending);
          resolve(response);
        };
        pendingClientResponses.add(pending);
        deps.onPermissionRequest({
          sessionId: context.params.sessionId,
          toolCall: context.params.toolCall,
          options: context.params.options,
          respond: settle,
        });
      });
    },
  );
  clientApp.onRequest("elicitation/create", (context): Promise<CreateElicitationResponse> => {
    return new Promise<CreateElicitationResponse>((resolve) => {
      const pending: { settled: boolean; cancel(): void } = {
        settled: false,
        cancel(): void {
          settle({ action: "cancel" });
        },
      };
      const settle = (response: CreateElicitationResponse): void => {
        if (pending.settled) return;
        pending.settled = true;
        pendingClientResponses.delete(pending);
        resolve(response as never);
      };
      pendingClientResponses.add(pending);
      deps.onElicitationRequest({
        // form+sessionScope 必带 sessionId；requestScope（无会话）本阶段不投影。
        sessionId:
          "sessionId" in context.params && typeof context.params.sessionId === "string"
            ? context.params.sessionId
            : "",
        request: {
          message: context.params.message,
          requestedSchema:
            context.params.mode === "form" ? context.params.requestedSchema : undefined,
        },
        respond: settle,
      });
    });
  });
  // 其余反向方法（fs/*、terminal/* 等）未注册 handler：SDK 自动回 methodNotFound
  //（jsonrpc.js 对无 handler 请求 respondWithError(RequestError.methodNotFound(method))）。

  const connection: ClientConnection = clientApp.connect(
    // 参数顺序核对 SDK acp.d.ts：ndJsonStream(output: WritableStream, input: ReadableStream)。
    ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );

  let exited = false;
  /** close() 已发起（幂等门控：重复调用只等首次的 exitWaiter）。 */
  let closed = false;
  // 复审 S5：stdio 打开流计数——close() 的补杀门控用它判定「子进程可能还在」。
  // 三个 stdio 管道都 close（进程退出后 fd 关闭）才视为已确认无法再误杀。
  let openStdioStreams = 0;
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (stream === null) continue;
    openStdioStreams += 1;
    stream.once("close", () => {
      openStdioStreams -= 1;
    });
  }
  const exitWaiter = new Promise<AcpHarnessExitInfo>((resolve) => {
    const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (exited) return;
      exited = true;
      const info: AcpHarnessExitInfo = {
        code,
        signal,
        stderrTail: stderrTailSummary(stderrTail, STDERR_TAIL_BYTES),
      };
      // 1) 在途正向请求全部 reject（Promise.finally 会自行从 inflightRejecters 移除）。
      // M1：message 只放固定文案 + 退出码——它会进 control.lastError.message 落盘并
      // 下发 UI；stderr 尾部（可能含敏感段）只进 server 日志（已脱敏）。
      const error = new Error(`harness exited (code=${String(code)} signal=${String(signal)})`);
      for (const reject of inflightRejecters) reject(error);
      // 2) 挂起的反向请求代答 cancelled/cancel 并清空。
      for (const pending of pendingClientResponses) pending.cancel();
      pendingClientResponses.clear();
      resolve(info);
    };
    child.on("exit", (code, signal) => settle(code, signal));
    child.on("error", (error) => {
      log(`harness spawn error: ${error.message}`);
      settle(null, null);
    });
  });

  const tracked = <T>(method: string, op: () => Promise<T>): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      const rejecter = (error: Error): void => reject(error);
      inflightRejecters.add(rejecter);
      op()
        .then(resolve, reject)
        .finally(() => inflightRejecters.delete(rejecter));
    });
  };

  void exitWaiter.then((info) => {
    // S3：只打 command 的 basename，不打 args（args 可能含 token）；env 本就不进日志。
    log(
      `harness exited command=${path.basename(deps.command)} code=${String(info.code)} signal=${String(info.signal)} stderrTailBytes=${info.stderrTail.length}`,
    );
    deps.onExit(info);
  });

  const request = <T>(method: string, params: unknown, timeoutMs: number): Promise<T> => {
    return tracked(method, () =>
      withTimeout(connection.agent.request<T>(method, params as never), timeoutMs, method),
    );
  };

  return {
    async initialize(): Promise<InitializeResponse> {
      // clientCapabilities 只声明本阶段实现了的：文件系统与终端不提供（现状即如此，
      // 后续按需补声明）；elicitation.form 由投影转成 userInput 交互。
      const response = await request<InitializeResponse>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
          clientInfo: { name: "zcode-harness", version: "0.1.0" },
        },
        INITIALIZE_TIMEOUT_MS,
      );
      sessionDeleteCapability = parseSessionDeleteCapability(
        response.agentCapabilities?.sessionCapabilities,
      );
      return response;
    },
    requestSessionNew(cwd: string): Promise<NewSessionResponse> {
      return request<NewSessionResponse>(
        "session/new",
        { cwd, mcpServers: [] },
        SESSION_REQUEST_TIMEOUT_MS,
      );
    },
    requestSessionLoad(cwd: string, sessionId: string): Promise<LoadSessionResponse> {
      return request<LoadSessionResponse>(
        "session/load",
        { cwd, sessionId, mcpServers: [] },
        SESSION_REQUEST_TIMEOUT_MS,
      );
    },
    requestSessionSetMode(sessionId: string, modeId: string): Promise<void> {
      return request<unknown>(
        "session/set_mode",
        { sessionId, modeId },
        SESSION_REQUEST_TIMEOUT_MS,
      ).then(() => undefined);
    },
    requestSessionSetConfigOption(
      sessionId: string,
      configId: string,
      value: string | boolean,
    ): Promise<unknown> {
      // ACP 1.9 的 boolean 值要求显式 type:"boolean" 区分（字符串值即 select 的 value id）。
      const params =
        typeof value === "boolean"
          ? { sessionId, configId, value, type: "boolean" as const }
          : { sessionId, configId, value };
      return request<{ configOptions?: unknown }>(
        "session/set_config_option",
        params,
        SESSION_REQUEST_TIMEOUT_MS,
      ).then((response) => response?.configOptions ?? []);
    },
    requestSessionPrompt(sessionId: string, text: string): Promise<PromptResponse> {
      // session/prompt 不设超时：stop 与进程退出负责收尾。
      return tracked("session/prompt", () =>
        connection.agent.request<PromptResponse>("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text }],
        } as never),
      );
    },
    notifySessionCancel(sessionId: string): Promise<void> {
      return connection.agent.notify("session/cancel", { sessionId });
    },
    requestSessionDelete(acpSessionId: string): Promise<void> {
      return request<unknown>(
        "session/delete",
        { sessionId: acpSessionId },
        SESSION_LIFECYCLE_TIMEOUT_MS,
      ).then(() => undefined);
    },
    get sessionDeleteCapability() {
      return sessionDeleteCapability;
    },
    async close(): Promise<void> {
      // 幂等（closeHarnessConnections 与 spawnAndInitialize 的 catch 可能各调一次）：
      // 第二次调用直接等首次的 exitWaiter，不重复 end/kill/关连接。
      if (closed) {
        await exitWaiter;
        return;
      }
      closed = true;
      // 先结束 stdin 让 harness 自行退出；3 秒未退再 SIGKILL，避免卡死 server 关闭。
      child.stdin.end();
      const killTimer = setTimeout(() => {
        // 复审 S5：组 SIGKILL 门控——直接子进程已确认退出（exit 已触发）且 stdio 已
        // 全部关闭时，不再按旧 pid 对进程组补发 SIGKILL（pid 复用后会误杀无关进程）。
        // stdio 尚未全部关闭 = 子进程或经 npx 等包装且未自行 setsid 的孙进程仍持有
        // 管道（进程可能还在），照旧对进程组补一次 SIGKILL（组已不存在时 ESRCH 忽略）；
        // 直接子进程还活着时补 child.kill 兜底（EPERM 等异常也走这里）。
        if (exited && openStdioStreams === 0) return;
        if (useProcessGroup && child.pid !== undefined) {
          try {
            // 负 pid = 整个进程组（detached 使子进程成为组长）。
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // ESRCH（组已不存在）等错误忽略。
          }
        }
        if (!exited) child.kill("SIGKILL");
      }, CLOSE_GRACE_MS);
      killTimer.unref?.();
      try {
        connection.close(new Error("harness connection closed by runtime"));
      } catch (error) {
        log(
          `close: connection.close threw: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await exitWaiter;
    },
  };
}
