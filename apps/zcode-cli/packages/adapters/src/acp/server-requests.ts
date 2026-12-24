import { RUNTIME_PREFERENCES_DEFAULT } from "./app-server-client.js";
import type { AcpBridgeRuntimeContext } from "./bridge-context.js";
import { acpToolKind, buildToolDiffContent, inferToolLocations } from "./tool-call-enrichment.js";
import { optionalString } from "./session-config.js";
import {
  buildAcpPermissionOptions,
  resolveAcpPermissionResponse,
  type ZcodePermissionOptionWire,
} from "./permissions.js";
import {
  fromAcpElicitationResponse,
  toAcpElicitationRequest,
  type ZcodeUserInputRequestParamsLike,
} from "./elicitation.js";

// ============================================================
// app-server 反向请求处理（从 index.ts 按职责拆出，行为不变）
// ============================================================
// - session/requestRuntimePreferences：恒应答 RUNTIME_PREFERENCES_DEFAULT；
// - interaction/requestPermission → ACP session/request_permission（带必填
//   toolCall 描述，SDK RequestPermissionRequest），optionId 应答原样回选；
// - interaction/requestUserInput → ACP elicitation/create（仅当客户端声明
//   elicitation.form），应答按 interaction-broker 的解析键名折叠回
//   { answers: { question 文本: option.value } }；
// - M1：app-server 等待应答期间按同一业务 requestId 重宣告（bootstrap server.ts
//   1188-1226，每次换新 JSON-RPC id、1s 起翻倍；应答首个 id 后
//   cleanupClientRequest 清掉全部 requestKeys，后续 id 的应答被忽略
//   server.ts:1256-1270），桥按 requestId 去重，同一业务请求只转发一次；
// - interaction/requestProviderRuntimeHeaders：注入了解析通道就代答（result/error
//   原样回传），否则维持 -32601；同样纳入 requestId 去重与 TTL；
// - 通知 interaction/providerRuntimeHeadersCancelled（zcode-protocol/index.ts:512）
//   无需处理：forwardNotification 只消费 session/event，其余通知一律丢弃；
// - 兜底 TTL：客户端一直不答则保守 deny/decline 并清理条目，防泄漏。

/** 反向请求转发的兜底 TTL：到点保守 deny/decline 并清理，防泄漏。 */
const SERVER_REQUEST_RELAY_TTL_MS = 10 * 60 * 1_000;

export function createServerRequestHandler(ctx: AcpBridgeRuntimeContext) {
  const settleServerRelay = (requestId: string): void => {
    const pending = ctx.pendingServerRelays.get(requestId);
    if (!pending) return;
    ctx.pendingServerRelays.delete(requestId);
    clearTimeout(pending.timer);
  };

  return (method: string, id: number | string, params: unknown): void => {
    const current = ctx.server;
    if (!current) return;
    if (method === "session/requestRuntimePreferences") {
      current.respond(id, { result: RUNTIME_PREFERENCES_DEFAULT });
      return;
    }
    if (method === "interaction/requestPermission") {
      const record = params as {
        requestId?: string;
        sessionId?: string;
        toolCallId?: string;
        toolName?: string;
        input?: unknown;
        options?: ZcodePermissionOptionWire[];
      };
      // wire 上 options 是 zcodePermissionOptionSchema（strict）数组，每项自带
      // optionId 与完整应答 response（bootstrap permission-options.ts：
      // allow_once/allowSession/allow_project/deny 各含 {decision,
      // permissionUpdates?, reason}）。修复原因：旧实现按 optionId 字符串猜测
      // decision（'deny'?'deny':'allow'），把 escalate/modify 静默放大为 allow、
      // 丢弃 allow_project 的 permissionUpdates（项目持久规则不落地）与
      // allowSession 的会话免确认语义；正确做法是保留 optionId→原 option 映射、
      // 客户端选定后原样回选 option.response，即可通过 broker 的
      // zcodePermissionResponseSchema 校验（interaction-broker.ts）。
      const { optionById, request } = buildAcpPermissionOptions(record.options);
      if (!ctx.client || optionById.size === 0) {
        // 无客户端交互能力（连接未建立）时不再默认放行：保守拒绝并把理由透传给模型。
        current.respond(id, {
          result: {
            decision: "deny",
            reason: "Permission denied: no ACP client is attached to approve this request",
          },
        });
        return;
      }
      // M1：等待应答期间的重宣告（同 requestId、新协议 id）不再转发——客户端只
      // 收到一次请求；重发 id 无需应答（server.ts:1256-1270 忽略后续 id）。
      const relayKey = optionalString(record.requestId);
      if (relayKey && ctx.pendingServerRelays.has(relayKey)) return;
      if (relayKey) {
        const timer = setTimeout(() => {
          // 兜底 TTL：app-server 一直没等到应答（客户端失联/桥漏答），保守 deny
          // 并清理条目，防 Map 泄漏。
          ctx.pendingServerRelays.delete(relayKey);
          current.respond(id, {
            result: {
              decision: "deny",
              reason: "Permission relay timed out without an ACP client answer",
            },
          });
        }, SERVER_REQUEST_RELAY_TTL_MS);
        ctx.pendingServerRelays.set(relayKey, { serverId: id, timer });
      }
      // ACP 的 RequestPermissionRequest 必填 toolCall（SDK types.gen.d.ts），旧实现
      // 只发 { sessionId, options } 会被合规客户端拒绝。toolCall 描述这次待批准的
      // 调用，缺省字段从 zcodePermissionRequestParamsSchema 宽松读取。
      // name / locations / diff 与实时 tool_call 共用同一套纯函数（tool-call-
      // enrichment.ts）：客户端的授权弹窗据此显示「改哪个文件、改了什么」，cwd 取
      // 会话状态里记录的值（相对路径转绝对路径的基准）。
      const state = ctx.sessions.get(record.sessionId ?? "");
      const toolName = optionalString(record.toolName);
      const locations = inferToolLocations(toolName, record.input, state?.cwd);
      const diff = buildToolDiffContent(toolName, record.input, { cwd: state?.cwd });
      void ctx.client
        .request("session/request_permission", {
          sessionId: record.sessionId ?? "",
          toolCall: {
            toolCallId: record.toolCallId ?? record.requestId ?? "",
            title: record.toolName ?? record.toolCallId ?? "",
            ...(toolName ? { name: toolName } : {}),
            kind: acpToolKind(toolName),
            status: "pending",
            ...(record.input !== undefined ? { rawInput: record.input } : {}),
            ...(locations.length > 0 ? { locations } : {}),
            ...(diff.length > 0 ? { content: diff } : {}),
          },
          options: request,
        })
        .then((response) => {
          if (relayKey) settleServerRelay(relayKey);
          const resolved = resolveAcpPermissionResponse(response, optionById);
          if (resolved.ok) {
            current.respond(id, { result: resolved.result });
          } else {
            current.respond(id, { error: resolved.error });
          }
        })
        .catch(() => {
          if (relayKey) settleServerRelay(relayKey);
          current.respond(id, { error: { code: -32000, message: "permission relay failed" } });
        });
      return;
    }
    if (method === "interaction/requestUserInput") {
      // AskUserQuestion / ExitPlanMode 审批等用户输入请求：转 ACP elicitation/create。
      // 仅当客户端声明了 elicitation.form 能力才发请求（SDK ClientCapabilities.
      // elicitation.form，空对象 {} 即声明支持）；不支持或请求失败一律保守
      // decline——不替用户做选择，让模型的工具调用以「用户拒绝」收场。
      const record = params as ZcodeUserInputRequestParamsLike;
      const decline = (): { result: { action: "decline"; reason: string } } => ({
        result: { action: "decline", reason: "ACP client cannot answer user input" },
      });
      if (!ctx.client || ctx.clientCapabilities?.elicitation?.form == null) {
        current.respond(id, decline());
        return;
      }
      const elicitation = toAcpElicitationRequest(record, record.sessionId ?? "");
      if (!elicitation) {
        current.respond(id, decline());
        return;
      }
      // M1：同 permission——requestId 去重 + TTL 兜底 decline。
      const relayKey = optionalString(record.requestId);
      if (relayKey && ctx.pendingServerRelays.has(relayKey)) return;
      if (relayKey) {
        const timer = setTimeout(() => {
          ctx.pendingServerRelays.delete(relayKey);
          current.respond(id, decline());
        }, SERVER_REQUEST_RELAY_TTL_MS);
        ctx.pendingServerRelays.set(relayKey, { serverId: id, timer });
      }
      void ctx.client
        .request("elicitation/create", elicitation)
        .then((response) => {
          if (relayKey) settleServerRelay(relayKey);
          current.respond(id, { result: fromAcpElicitationResponse(response, record) });
        })
        .catch(() => {
          if (relayKey) settleServerRelay(relayKey);
          current.respond(id, decline());
        });
      return;
    }
    if (method === "interaction/requestProviderRuntimeHeaders") {
      // 零 UI 的凭据头解析：host 托管连接由 host 自动应答；ACP 桥没有 host 通道，
      // 由宿主注入 resolveProviderRuntimeHeaders（Web server 端点接 agent service）
      // 代答。防御性去重：当前 app-server 发该请求时不传 reannounceIntervalMs
      // （bootstrap zcode-protocol/provider-runtime-headers.ts:34-58），等待期间
      // 不会重发；这里仍复用权限/用户输入同一套 requestId 去重 + TTL 兜底，以防
      // 线上出现 id 对不上的重发时行为退化。
      const record = params as { requestId?: string };
      const relayKey = optionalString(record.requestId);
      const relay = ctx.deps.resolveProviderRuntimeHeaders;
      if (!relay) {
        // stdio 宿主现状：不注入即明确回 method not found，app-server 走既有降级。
        current.respond(id, {
          error: { code: -32601, message: `zcode acp: ${method} not handled` },
        });
        return;
      }
      if (relayKey && ctx.pendingServerRelays.has(relayKey)) return;
      if (relayKey) {
        const timer = setTimeout(() => {
          ctx.pendingServerRelays.delete(relayKey);
          current.respond(id, {
            error: { code: -32000, message: "provider runtime headers relay timed out" },
          });
        }, SERVER_REQUEST_RELAY_TTL_MS);
        ctx.pendingServerRelays.set(relayKey, { serverId: id, timer });
      }
      void relay(params)
        .then((outcome) => {
          if (relayKey) settleServerRelay(relayKey);
          if (outcome.ok) {
            current.respond(id, { result: outcome.result });
          } else if ("error" in outcome) {
            current.respond(id, { error: outcome.error });
          } else {
            current.respond(id, { result: outcome.result });
          }
        })
        .catch(() => {
          if (relayKey) settleServerRelay(relayKey);
          current.respond(id, {
            error: { code: -32000, message: "provider runtime headers relay failed" },
          });
        });
      return;
    }
    current.respond(id, { error: { code: -32601, message: `zcode acp: ${method} not handled` } });
  };
}
