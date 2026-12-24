import {
  RequestError,
  type DeleteSessionResponse,
  type ForkSessionResponse,
  type ListSessionsResponse,
  type SessionInfo,
} from "@agentclientprotocol/sdk";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { AcpBridgeRuntimeContext } from "./bridge-context.js";
import { asRecord, optionalString, validateSessionCwd } from "./session-config.js";
import { workspaceRef, type SessionLifecycleOps } from "./session-lifecycle.js";

// ============================================================
// 会话管理：session/list / session/fork / session/delete
// ============================================================
// 三个方法都只做「ACP 形状 ↔ zcode-protocol 形状」的翻译，业务事实（会话持久化、
// 分叉点、删除、历史）全部由 app-server 持有：
// - list：app-server session/list（zcodeSessionListParamsSchema，strict）按
//   workspace.workspacePath **精确相等**过滤（SQL 层不规范化路径），没有游标/
//   偏移量 → 桥一次取全（limit 1000），不返回 nextCursor；
// - fork：从源会话**最后一条助手消息**分叉（target { kind: "message", messageId }），
//   新会话继承父会话的 workspace/模型/模式（bootstrap server-operations.ts
//   registerForkedSessionRuntime 以 { kind: "inherit", parent } 物化）→ 请求里的
//   cwd 必须与源会话工作目录一致，mcpServers / additionalDirectories 无法另指。
//   app-server 只对**已加载**的会话 fork（requireSession；未加载报 -32004，不会
//   冷加载），因此源会话必须已在本连接的会话表里（session/new|load|resume 之后）。
//
//   为什么不用 latestCheckpoint：ZCode 的 workspace checkpoint 只在工具改文件等
//   时机产生（core/src/runtime/methods/workspace-checkpoints.ts:181-195：没有
//   checkpoint 时抛 "No workspace checkpoint is available yet."），一轮纯对话的
//   会话根本没有检查点，fork 必然失败。ACP 的 session/fork 语义是「基于现有会话的
//   上下文创建新会话、不影响原会话」，对应 ZCode 的 **message** 分叉：fork 点之后
//   没有工作区检查点时就走纯对话路径、不碰任何文件
//   （core/src/runtime/methods/workspace-fork.ts:151-157；其写入的 fork 通知见
//   core/src/runtime/helpers/rewind.ts:283-292）；逆推 turn 目标
//   （server-operations.ts resolveForkTarget，:3310-3324）也只是取「该轮最后一条
//   assistant 消息」。
// - delete：v4/command 的 deleteSession（软删除持久会话行 + 释放 resident
//   runtime，不级联删子会话）；见 handleDelete 的注释。
//
// 隔离：会话表按桥实例（= ACP 连接）分域，list 与 fork 都不越过本连接读取别的
// 连接创建的运行时；list 只回 sessionId / cwd / title / updatedAt，app-server
// 多给的字段（status/model/createdAt 等）一律不透传。
//
// delete 与上面两个不同：它**就是**要跨连接删持久会话（ACP 语义如此——客户端
// 删线程就是要删数据，见 handleDelete 的注释）。

/** 一次取全的会话条数上限（app-server 侧默认 50，且没有游标可续页）。 */
const ACP_SESSION_LIST_LIMIT = 1000;

/**
 * app-server 的 createdAt / updatedAt 是 epoch 毫秒整数
 * （zcodeSessionInfoSchema 的 timestampMsSchema）；ACP SessionInfo.updatedAt 是
 * RFC 3339 / ISO 8601 字符串。这些情况都返回 undefined（调用方据此不带该字段）：
 * - 非数字 / 非有限数；
 * - 超出 Date 可表示范围（toISOString 会抛 RangeError）；
 * - 年份不在 0000–9999：RFC 3339 的 date-fullyear 是 4 位定长，而 Date 对超出
 *   范围的年份输出扩展形式（如 `+275760-09-13T…`），客户端按 4 位正则解析会失败。
 */
function toIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const year = date.getUTCFullYear();
  if (year < 0 || year > 9999) return undefined;
  return date.toISOString();
}

/**
 * app-server ZCodeSessionInfo（宽松读取）→ ACP SessionInfo。
 * - sessionId / cwd 是 ACP 必填项：缺任何一个整项跳过而不是发非法项——Zed 对
 *   sessions 数组做整批反序列化，一项非法会让整个列表解析失败；
 * - title 只有 trim 后非空才带，值取 trim 后的（纯空白标题没有展示价值；ACP 允许
 *   null/缺省，发空串只是噪音）；
 * - updatedAt 只在能转成 RFC 3339 时带；
 * - 刻意不带 additionalDirectories：app-server 的 session/list 不提供该信息
 *   （zcodeSessionInfoSchema 没有该字段），编不出来。
 */
export function toAcpSessionInfo(item: unknown): SessionInfo | undefined {
  const record = asRecord(item);
  const sessionId = optionalString(record?.sessionId);
  if (!sessionId) return undefined;
  // 工作目录在 workspace.workspacePath（zcodeSessionInfoSchema.workspace.
  // zcodeWorkspaceRefSchema）；这是 ACP 必填的 cwd，缺失即跳过。
  const cwd = optionalString(asRecord(record?.workspace)?.workspacePath);
  if (!cwd) return undefined;
  const title = optionalString(record?.title)?.trim();
  const updatedAt = toIsoTimestamp(record?.updatedAt);
  return {
    sessionId,
    cwd,
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/**
 * 源会话快照里**最后一条助手消息**的 id（session/fork 的分叉点）。
 *
 * 快照形状：`snapshot.messages[]` 的每一项是 `{ info, parts }`
 * （packages/shared/src/zcode-protocol-legacy-types.ts:479-486 的
 * zcodeMessageWithPartsSchema），role 在 `info.role`、消息 id 在 `info.messageId`
 * ——wire 上的字段名是 messageId（core 侧 message.info.id 由
 * bootstrap/src/zcode-protocol/message-mapper.ts:20、:43 映射成 messageId）。
 * 读取方式与 session-replay.ts:237-246 一致（asRecord + optionalString 的宽松读取）。
 *
 * 取最后一条而不是第一条：分叉点决定新会话复制到哪条消息为止，取第一条会把整段
 * 后续对话切掉。系统 timeline 事件（fork / compact / 模型切换等由
 * core/src/runtime/methods/timeline-persistence.ts 写入的 `role: "assistant"`、
 * `semantics.origin: "system"` 消息）不是模型的对话内容，跳过——否则一个只有
 * timeline 事件的会话会绕过「无可分叉消息」的校验。任何异常形状（messages 不是
 * 数组、info 缺失、id 非字符串）都只是跳过该项，整体返回 undefined 而不抛错。
 */
export function latestAssistantMessageId(snapshot: unknown): string | undefined {
  const messages = asRecord(snapshot)?.messages;
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const info = asRecord(asRecord(messages[index])?.info);
    if (optionalString(info?.role) !== "assistant") continue;
    if (optionalString(asRecord(info?.semantics)?.origin) === "system") continue;
    const messageId = optionalString(info?.messageId);
    if (messageId) return messageId;
  }
  return undefined;
}

export interface SessionManagementDeps {
  /** 放行会话类请求前取「当前」app-server（按需 spawn + prepareAppServer）。 */
  prepareSessionRequest: SessionLifecycleOps["prepareSessionRequest"];
  /** 激活（入会话表 + subscribe + settings 缓存 + 命令目录通知）并绑定模型。 */
  activateSessionFromSnapshot: SessionLifecycleOps["activateSessionFromSnapshot"];
  /** new/load/resume 共用的响应构造（settings 缺失时回落 build 模式）。 */
  sessionLifecycleResponse: SessionLifecycleOps["sessionLifecycleResponse"];
  /**
   * delete 成功后的本地清理，与 session/close 共用同一段实现
   * （session-lifecycle.ts 的 clearLocalSessionState：在途 prompt 按 cancelled
   * 结算 + 清兜底 timer + 删会话表条目）。注入而非直连，避免两个模块互相 import。
   */
  clearLocalSessionState: SessionLifecycleOps["clearLocalSessionState"];
}

/** v4/command 信封（只声明本桥用到的字段；acks 的其余键宽松读取）。 */
export interface V4CommandEnvelope {
  workspace?: {
    workspacePath: string;
    workspaceKey: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
  };
  commandId: string;
  clientId: string;
  sessionId: string | null;
  type: "deleteSession";
  payload: Record<string, never>;
  issuedAt: number;
}

/**
 * 发 deleteSession 用的固定 clientId：app-server 只把它记进幂等指纹与 pending
 * 展示（不需要事先登记），用固定值便于在 app-server 日志里认出 ACP 桥。
 */
export const ACP_DELETE_CLIENT_ID = "zcode-acp-bridge";

/**
 * 构造 deleteSession 的 v4 命令信封（纯函数，便于单测）。
 *
 * 信封字段全部由 packages/shared/src/zcode-protocol-v4/command.ts:444-462 的
 * commandEnvelopeSchema 约束：commandId 只是 z.string()（不校验 uuid），
 * clientId 同理；sessionId 必须非 null；payload 是 z.object({})（不需要
 * baseRevision / baseLogEpoch）；issuedAt 是 z.number()（Unix 毫秒）。
 *
 * workspace 可选，且**未加载的会话刻意不带**：gateway 的冷恢复由
 * `!sessionExists` 触发，与信封有没有 workspace 无关（v4-gateway.ts:778-791）；
 * 不带时按会话自己存储的身份恢复、不做 lineage 比对（server-operations.ts:1825-1854
 * 的 validateSessionActivationWorkspace 在 workspace 缺省时直接放行）。而
 * session/list 出参的 workspace 由 `buildWorkspaceRef({ workspacePath })` 构造
 * （server-operations.ts:1897），**不带 workspaceIdentity**——WS 宿主给会话写的是
 * `remote:<serverId>:<cwd>` 身份，拿这个缺身份的 workspace 去冷恢复会在 identity
 * 比对处失败（project.session-lineage-invalid），反而不如不带。已加载的会话带上
 * 本连接口径的 workspaceRef，只为「查表后被驱逐」的竞态兜底。
 */
export function buildDeleteSessionEnvelope(input: {
  sessionId: string;
  workspace?: V4CommandEnvelope["workspace"];
  now?: number;
  commandId?: string;
}): V4CommandEnvelope {
  return {
    ...(input.workspace ? { workspace: input.workspace } : {}),
    commandId: input.commandId ?? randomUUID(),
    clientId: ACP_DELETE_CLIENT_ID,
    sessionId: input.sessionId,
    type: "deleteSession",
    payload: {},
    issuedAt: input.now ?? Date.now(),
  };
}

/**
 * v4/command 的 ACK 语义（CommandAck，command.ts:567-580）→ 桥的判定。
 *
 * - `applied`：accepted / noop / duplicate —— 明确的「已收口」三态；
 * - `unconfirmed`：failed + `fault.command.queryUnavailable`。**不能当成功**：它是
 *   command-inbox.ts:275-284 外层 catch 的兜底，`prepareDecision` 里任何异常都回
 *   它、原始 reasonCode 被丢弃——会话真的不存在（notFound）、会话存在但冷恢复失败
 *   （fault.subscribe.resumeFailed）、会话正在 restart（fault.sessionLifecycle.stopping）、
 *   持久账本读取抛错，四种情况 ACK 完全相同。协议注释也写明它表示「无法确认命令
 *   是否执行」、调用方不得据此做破坏性清理（command.ts:584-587）。桥据此再查一次
 *   持久化事实（见 handleDelete）才敢收口；
 * - `failed`：其余 failed / rejected / stale / 未知 status / 非对象 / 缺 status。
 *   桥不能替客户端猜测副作用是否发生。
 */
export type DeleteAckOutcome =
  | { kind: "applied"; status: "accepted" | "noop" | "duplicate" }
  | { kind: "unconfirmed"; reasonCode: string }
  | { kind: "failed"; message: string };

/** 兜底 ACK 的 reasonCode（无法确认命令是否执行，不是执行失败）。 */
const QUERY_UNAVAILABLE_REASON = "fault.command.queryUnavailable";

export function interpretDeleteAck(ack: unknown): DeleteAckOutcome {
  const record = asRecord(ack);
  const status = optionalString(record?.status);
  if (!record || !status) {
    return {
      kind: "failed",
      message: `zcode acp: session/delete got an unexpected v4/command response: ${describeAck(ack)}`,
    };
  }
  if (status === "accepted" || status === "noop" || status === "duplicate") {
    return { kind: "applied", status };
  }
  const reasonCode = optionalString(record.reasonCode);
  if (status === "failed" && reasonCode === QUERY_UNAVAILABLE_REASON) {
    return { kind: "unconfirmed", reasonCode };
  }
  // 失败原因：reasonCode 是该协议的结构化分流键（command-inbox.ts 的 queryUnavailableAck
  // 等），message 可能缺省（queryUnavailable 就没有 message），两者都写出来。
  const detail = [
    `status ${status}`,
    reasonCode ? `reasonCode ${reasonCode}` : undefined,
    optionalString(record.message) ? `message: ${optionalString(record.message)}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(", ");
  return { kind: "failed", message: `zcode acp: session/delete was not applied (${detail})` };
}

/** ACK 形状的诊断串（非对象/缺 status 时进错误 message；截断避免回显巨型负载）。 */
function describeAck(ack: unknown): string {
  if (typeof ack !== "object" || ack === null) return `expected an object, got ${typeof ack}`;
  let serialized: string;
  try {
    serialized = JSON.stringify(ack) ?? "undefined";
  } catch {
    serialized = "[unserializable]";
  }
  return serialized.length > 300 ? `${serialized.slice(0, 300)}…` : serialized;
}

/**
 * 该会话是否有在途 prompt（session/delete 的前置拒绝条件）。
 *
 * 只看本桥的会话表：别的连接创建的会话在本表里没有条目，桥看不到它们的 turn
 * 状态，无法判断——交给 app-server 直接 dispose（它的 deleteSession 没有 busy
 * 检查，v4-bridge.ts:1257-1267）。这是已知取舍：宁可删掉运行中的跨连接会话，
 * 也不要为了「绝对安全」把删除整个拒掉（客户端删线程就是要删数据）。
 */
export function isBusyForDelete(
  sessions: ReadonlyMap<string, { promptSettle?: unknown; promptReject?: unknown }>,
  sessionId: string,
): boolean {
  const state = sessions.get(sessionId);
  if (!state) return false;
  return Boolean(state.promptSettle || state.promptReject);
}

export interface SessionManagementOps {
  handleList(context: {
    params: { cwd?: string | null; cursor?: string | null };
  }): Promise<ListSessionsResponse>;
  handleFork(context: {
    params: {
      sessionId?: string;
      cwd?: string;
      mcpServers?: unknown[];
      additionalDirectories?: unknown;
      systemPrompt?: unknown;
    };
  }): Promise<ForkSessionResponse>;
  handleDelete(context: { params: { sessionId?: string } }): Promise<DeleteSessionResponse>;
}

export function createSessionManagementOps(
  ctx: AcpBridgeRuntimeContext,
  deps: SessionManagementDeps,
): SessionManagementOps {
  /**
   * session/list（SDK 1.9.0 ListSessionsRequest/Response 稳定方法）。cwd 非空时
   * 按 handleNew 同样的 workspace 引用（workspacePath + identity/key）过滤——与
   * session/new|load|resume 的归属口径一致，远程 workspace 会话才排得出来；
   * cwd 空/null/缺省时不带 workspace，列出全部。
   *
   * 请求里的 cursor 忽略：桥从不返回 nextCursor（一次取全、没有游标），客户端
   * 不该带；带了也按第一页处理。
   */
  const handleList = (context: {
    params: { cwd?: string | null; cursor?: string | null };
  }): Promise<ListSessionsResponse> => {
    // F7/R2：可选 cwd——不带（null/缺省）时列出全部（既有行为），带了只校验
    // 「非空绝对路径」（不查存在性：客户端可能列出已删项目的会话）。校验是异步的。
    // 旧实现用 optionalString 把空串静默当成「没带」，现在明确拒绝。
    const promise = (async (): Promise<ListSessionsResponse> => {
      const cwdCheck = await validateSessionCwd(context.params.cwd, { requireExisting: false });
      if (!cwdCheck.ok) {
        throw RequestError.invalidParams(undefined, cwdCheck.message);
      }
      const requested = cwdCheck.cwd;
      // list 可能先于任何 session/new 到达（Zed 启动时先拉列表）：走与 new/load
      // 相同的放行路径按需启动 app-server；无 cwd 时用进程 cwd 作子进程 cwd。
      const current = await deps.prepareSessionRequest(requested ?? process.cwd());
      const listed: unknown = await current.request("session/list", {
        ...(requested ? { workspace: workspaceRef(ctx, requested) } : {}),
        limit: ACP_SESSION_LIST_LIMIT,
      });
      const entries = asRecord(listed)?.sessions;
      const sessions: SessionInfo[] = [];
      for (const entry of Array.isArray(entries) ? entries : []) {
        const info = toAcpSessionInfo(entry);
        if (info) sessions.push(info);
      }
      return { sessions };
    })();
    return promise.catch((error: unknown) => {
      ctx.deps.log(
        `zcode acp: session/list failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw ctx.hooks.wrapBridgeError(error, "session/list failed");
    });
  };

  /**
   * session/fork：只认本连接的会话表（app-server 也只对已加载的会话 fork），
   * 前置校验全部 -32602 并说明原因——每种拒绝都对应一条「客户端怎么做才对」。
   */
  const handleFork = async (context: {
    params: {
      sessionId?: string;
      cwd?: string;
      mcpServers?: unknown[];
      additionalDirectories?: unknown;
      systemPrompt?: unknown;
    };
  }): Promise<ForkSessionResponse> => {
    // async 函数：cwd 校验是异步的（R2）。所有拒绝仍是 -32602，只是以 rejected
    // promise 的形式抛出（SDK 对同步 throw 与 reject 的处理等价）。
    const { sessionId, cwd, mcpServers, additionalDirectories } = context.params;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw RequestError.invalidParams(undefined, "zcode acp: session/fork requires sessionId");
    }
    const state = ctx.sessions.get(sessionId);
    if (!state) {
      // app-server 不会为 fork 冷加载会话（server-operations.ts
      // forkSession 的 requireSession），必须先 load/resume 激活。
      throw RequestError.invalidParams(
        undefined,
        `zcode acp: source session is not loaded: ${sessionId}; call session/load before session/fork`,
      );
    }
    // 进行中的 turn 在 app-server 侧同样会拒绝（-32010），这里提前按参数错误
    // 拒绝：客户端拿到的是明确的原因，而不是转发层包装过的内部错误。
    if (state.promptSettle || state.promptReject) {
      throw RequestError.invalidParams(
        undefined,
        "zcode acp: cannot fork while a prompt is running for this session",
      );
    }
    const requested = optionalString(cwd);
    if (!requested) {
      throw RequestError.invalidParams(
        undefined,
        "zcode acp: session/fork requires cwd (the source session working directory)",
      );
    }
    // 分叉继承源会话的 workspace（{ kind: "inherit", parent }），请求改不了执行
    // 目录：与源会话 cwd 不一致时直接拒绝，避免客户端误以为 fork 到了别处。
    //
    // 比较基准有两个，任一命中即放行（对应 app-server isSameSessionWorkspacePath
    // 的 resolve 相等 + 归属判定，server-operations.ts:1769-1781）：
    // - state.cwd：快照里的权威会话目录（worktree 会话是 worktree，load/resume 在
    //   请求路径不同时会回落到持久化目录）；
    // - state.requestedCwd：客户端加载时请求的路径，也就是 session/list 返回、客户
    //   端据此发 fork 的那个值。
    // 只认其一会让「list → load → fork」在受管 worktree 或大小写漂移时必被拒绝，
    // 而客户端无从得知该换哪个路径。
    const sourceCwd = optionalString(state.cwd);
    const requestedOnLoad = optionalString(state.requestedCwd);
    const matches = (candidate: string | undefined): boolean =>
      candidate !== undefined && resolve(requested) === resolve(candidate);
    if (!matches(sourceCwd) && !matches(requestedOnLoad)) {
      throw RequestError.invalidParams(
        undefined,
        `zcode acp: fork inherits the source session working directory; expected ${sourceCwd ?? requestedOnLoad ?? "(unknown)"}, got ${requested}`,
      );
    }
    // F7/R2：fork 的 cwd 只校验「非空绝对路径」——与源会话的比较是本函数的职责，
    // 存在性不查（源会话目录可能已被移动/删除，客户端手里的路径就是它加载时的那个）。
    const cwdCheck = await validateSessionCwd(requested, { requireExisting: false });
    if (!cwdCheck.ok) {
      throw RequestError.invalidParams(undefined, cwdCheck.message);
    }
    // mcpServers / additionalDirectories 同样是继承的（app-server session/fork
    // 入参里没有这两个字段）：带了非空值即拒绝，不静默丢弃用户意图。
    if (Array.isArray(mcpServers) && mcpServers.length > 0) {
      throw RequestError.invalidParams(
        undefined,
        "zcode acp: session/fork inherits mcpServers from the source session; omit mcpServers",
      );
    }
    if (Array.isArray(additionalDirectories) && additionalDirectories.length > 0) {
      throw RequestError.invalidParams(
        undefined,
        "zcode acp: session/fork inherits additionalDirectories from the source session; omit additionalDirectories",
      );
    }
    const current = ctx.server;
    if (!current) {
      throw RequestError.internalError(undefined, "zcode acp: app-server is not running");
    }
    const promise = (async (): Promise<ForkSessionResponse> => {
      // 分叉点 = 源会话最后一条助手消息，所以要先读一次当前快照（与 load 的已激活
      // 路径同一读法：session-lifecycle.ts 的 handleLoad 用 session/read 取权威消息）。
      // 不传 expectedRevision：ACP 的 fork 请求没有 revision 概念。
      const source: unknown = await current.request("session/read", { sessionId });
      const messageId = latestAssistantMessageId(source);
      if (!messageId) {
        // 纯对话还没有任何助手回复时没有可分叉的点；这不是客户端参数错误能修好的，
        // 但按约定仍用 -32602 并说明原因（客户端应先在源会话里跑一轮）。
        throw RequestError.invalidParams(
          undefined,
          `zcode acp: source session has no assistant message to fork from: ${sessionId}; run a prompt in the source session first`,
        );
      }
      // target: message —— 对话分叉（不碰工作区），对应 ACP session/fork 的语义；
      // latestCheckpoint 依赖工作区检查点，纯对话会话没有（见文件头注释）。
      const forked: unknown = await current.request("session/fork", {
        sessionId,
        target: { kind: "message", messageId },
      });
      const forkedSessionId = optionalString(asRecord(forked)?.forkedSessionId);
      if (!forkedSessionId) {
        throw RequestError.internalError(
          undefined,
          "zcode acp: session/fork returned no forkedSessionId",
        );
      }
      // 与 session/new 一致：只激活不回放历史（客户端要历史可对分叉出的会话再发
      // session/load）。activateSessionFromSnapshot 的 available_commands_update
      // 经 setImmediate 排在 fork 响应之后，与 load 路径同一时机。
      await deps.activateSessionFromSnapshot(
        forkedSessionId,
        asRecord(forked)?.snapshot,
        requested,
      );
      return deps.sessionLifecycleResponse(forkedSessionId, true) as ForkSessionResponse;
    })();
    return promise.catch((error: unknown) => {
      ctx.deps.log(
        `zcode acp: session/fork failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      // app-server 的 -32010（turn 进行中）/ -32004（**会话未激活**）在
      // app-server-client.ts 里只保留 message（JSON-RPC code 不透传）→ 统一
      // 包成 -32603，原因仍在 message 里可读。按 message 字符串匹配 code 太脆弱
      // （文案随时会变），因此对这条路径**统一**追加一句恢复提示。提示是条件句
      // （"if the source session is not active"），-32010 的 message 已明确说明
      // 是回合进行中，两个原因并列出现不会误导。桥自身抛出的 RequestError（如
      // app-server 没返回 forkedSessionId）不追加：重新 load 对它无济于事。
      const wrapped = ctx.hooks.wrapBridgeError(error, "session/fork failed");
      if (
        !(error instanceof RequestError) &&
        wrapped instanceof RequestError &&
        wrapped.code === -32603
      ) {
        throw new RequestError(
          wrapped.code,
          `${wrapped.message}; if the source session is not active, call session/load and retry`,
          wrapped.data,
        );
      }
      throw wrapped;
    });
  };

  /**
   * session/delete（SDK 1.9.0 DeleteSessionRequest/Response）：把 ACP 的「删线程」
   * 落到 app-server 的 v4 命令面 `deleteSession`（软删除会话行 + 释放 resident
   * runtime，见下）。
   *
   * 隔离（与 list/fork 的取舍不同，必须写明）：本方法**只凭 sessionId 删除**，
   * 会作用于其它连接创建的持久化会话——ACP 的语义就是「客户端删线程就是要删数据」，
   * 不是释放本连接的运行时（那是 session/close）。因此：
   * - 「在途 prompt」的判断只对本连接会话表里的会话有效（别的连接的会话在本表里
   *   没有条目，桥看不到它们的 turn 状态）；跨连接会话由 app-server 直接 dispose
   *   （它的 deleteSession 没有 busy 检查，v4-bridge.ts:1257-1267 只软删行 + 关实例）。
   *
   * 信封的 workspace：本连接加载过的会话带 workspaceRef(state.cwd)（与 new/load/fork
   * 同一归属口径，只为「查表后被驱逐」的竞态兜底——会话在内存里本不需要冷恢复）；
   * **未加载的会话刻意不带**，理由见 buildDeleteSessionEnvelope 注释（list 出参的
   * workspace 缺 identity，带上会让 WS 宿主的会话在 lineage 校验处失败）。
   *
   * 收口：ACK 为 applied 才成功；unconfirmed（queryUnavailable 兜底）**不直接判
   * 成功**，再查一次持久化事实——`session/list { sessionIds: [id] }` 会过滤
   * `time.deleted`（server-operations.ts:1871），查不到才说明会话确实已不在
   * （不存在 / 本次或此前已删，幂等成立）；仍查得到说明删除没生效 → -32603。
   *
   * 成功后做与 session/close 相同的本地清理（在途 prompt 按 cancelled 结算 + 清
   * timer + 删会话表条目），返回 {}（DeleteSessionResponse 只有可选 _meta）。
   */
  const handleDelete = (context: {
    params: { sessionId?: string };
  }): Promise<DeleteSessionResponse> => {
    const sessionId = optionalString(context.params.sessionId);
    if (!sessionId) {
      throw RequestError.invalidParams(undefined, "zcode acp: session/delete requires sessionId");
    }
    // 在途 prompt 必须在本桥拒绝：app-server 的 deleteSession 没有 busy 检查，会直接
    // dispose 运行实例，回合事件流断在这里，客户端只能等兜底超时。
    if (isBusyForDelete(ctx.sessions, sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        "zcode acp: cannot delete while a prompt is running for this session",
      );
    }
    const localState = ctx.sessions.get(sessionId);
    // 本连接加载过的会话：workspace 用它的权威会话目录（state.cwd，与 new/load/fork
    // 同一归属口径）；requestedCwd 只在 cwd 缺失时兜底（理论上 activate 恒写入其一）。
    const localCwd = optionalString(localState?.cwd) ?? optionalString(localState?.requestedCwd);
    // spawn 的子进程 cwd：本连接加载过的会话用它的目录，否则进程 cwd（与 list 一致）。
    const requested = localCwd ?? process.cwd();
    const promise = (async (): Promise<DeleteSessionResponse> => {
      const current = await deps.prepareSessionRequest(requested);
      // 只有本连接加载过的会话才带 workspace（见方法注释与 buildDeleteSessionEnvelope）。
      const workspace = localCwd ? workspaceRef(ctx, localCwd) : undefined;
      const ack: unknown = await current.request(
        "v4/command",
        buildDeleteSessionEnvelope({ sessionId, ...(workspace ? { workspace } : {}) }),
      );
      const outcome = interpretDeleteAck(ack);
      if (outcome.kind === "failed") {
        throw RequestError.internalError(undefined, outcome.message);
      }
      if (outcome.kind === "unconfirmed") {
        // 兜底 ACK 不能替会话存在性作结论：复查持久化事实（该分支过滤 time.deleted）。
        const recheck: unknown = await current.request("session/list", {
          sessionIds: [sessionId],
        });
        // fail-closed：复查响应形状畸形（sessions 不是数组）时不能当成「查不到 →
        // 已删除」——桥不替客户端猜测副作用是否发生。
        if (!Array.isArray(asRecord(recheck)?.sessions)) {
          throw RequestError.internalError(
            undefined,
            `zcode acp: session/delete could not be confirmed (${outcome.reasonCode}); the persistence recheck returned an unexpected shape`,
          );
        }
        if (findListedSession(recheck, sessionId)) {
          throw RequestError.internalError(
            undefined,
            `zcode acp: session/delete could not be confirmed (${outcome.reasonCode}) and the session still exists: ${sessionId}`,
          );
        }
      }
      // 与 session/close 同一段本地清理（幂等：跨连接会话在本表里没有条目）。
      deps.clearLocalSessionState(sessionId);
      return {};
    })();
    return promise.catch((error: unknown) => {
      ctx.deps.log(
        `zcode acp: session/delete failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw ctx.hooks.wrapBridgeError(error, "session/delete failed");
    });
  };

  return { handleList, handleFork, handleDelete };
}

/**
 * 从 app-server session/list 的响应里取 sessionId 相等的那一项（宽松读取：
 * `sessions` 不是数组、项非对象、sessionId 不匹配都只是跳过）。
 */
function findListedSession(
  listed: unknown,
  sessionId: string,
): Record<string, unknown> | undefined {
  const sessions = asRecord(listed)?.sessions;
  if (!Array.isArray(sessions)) return undefined;
  for (const entry of sessions) {
    const record = asRecord(entry);
    if (record && optionalString(record.sessionId) === sessionId) return record;
  }
  return undefined;
}
