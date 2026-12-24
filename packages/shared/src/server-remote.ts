import { z } from "zod";
import { compatibilityManifestSchema } from "./source-server/compatibility.js";

export const SERVER_REMOTE_PROTOCOL_VERSION = 1;

const serverRemoteWorkspaceInfoShape = {
  path: z.string().trim().min(1),
  label: z.string().trim().min(1).optional(),
  workspaceIdentity: z.string().trim().min(1).optional(),
};

/** 客户端 wire 解析忽略同 protocolVersion 下新增的 optional 字段。 */
export const serverRemoteWorkspaceInfoSchema = z.object(serverRemoteWorkspaceInfoShape);

/** Server 构造自身出参时使用 strict schema，避免意外泄漏字段。 */
export const serverRemoteWorkspaceInfoOutputSchema = z
  .object(serverRemoteWorkspaceInfoShape)
  .strict();

const serverRemoteInfoBaseShape = {
  serverId: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
  version: z.string(),
  protocolVersion: z.literal(SERVER_REMOTE_PROTOCOL_VERSION),
  authRequired: z.boolean(),
};

/**
 * Web 远程控制被控端（device relay）配置：随 /api/server-info 下发，供手机页取
 * relay WS 地址。enabled=false 表示本 Server 未启用被控（无凭据或未开 env 门禁）。
 * 2026-11-22 语义拆分：enabled 只表达 env 配置启用（isWebRemoteControlEnabled），不再
 * 混入启动时 relay 连接结果快照；连接健康改由 connectionStatus（启动装配结果）与
 * /api/web-remote-control/pairing（实时状态）下发，消除「同一概念两处不同语义」——
 * 旧语义在 relay auth-required 时把 enabled 置 false，与 pairing 端点「远控已尝试启用」
 * 的 enabled=true 互相矛盾，也易被误读成配置被关闭。旧客户端按 optional 字段忽略。
 */
export const serverWebRemoteControlInfoSchema = z
  .object({
    enabled: z.boolean(),
    relayWsUrl: z.string().min(1),
    endpointOrigin: z.string().trim().min(1).optional(),
    connectionStatus: z.enum(["started", "auth-required"]).optional(),
  })
  .strict();

export type ServerWebRemoteControlInfo = z.infer<typeof serverWebRemoteControlInfoSchema>;

export const serverRemoteInfoSchema = z.object({
  ...serverRemoteInfoBaseShape,
  workspaces: z.array(serverRemoteWorkspaceInfoSchema),
  compatibility: compatibilityManifestSchema.strip().optional(),
  migration: z.object({ failedPathCount: z.number().int().nonnegative() }).optional(),
  identity: z
    .object({
      osUser: z.string().trim().min(1),
      hostname: z.string().trim().min(1),
    })
    .optional(),
  capabilities: z.object({
    desktopContinuous: z.literal(true),
    websocketRpc: z.literal(true),
    virtualProjects: z.literal(true).optional(),
    // 旧 Server 缺少新增 dynamic event，必须先声明能力再订阅，避免异常打进对端读循环。
    processResourceTelemetry: z.boolean().optional(),
    remoteConversationTelemetry: z.boolean().optional(),
    // 受管 worktree 服务（docs/git/worktree.md §3.13、§9.2）：声明后本机才为该设备创建 worktree 代理。
    managedWorktrees: z.literal(true).optional(),
  }),
  webRemoteControl: serverWebRemoteControlInfoSchema.optional(),
});

export const serverRemoteInfoOutputSchema = z
  .object({
    ...serverRemoteInfoBaseShape,
    workspaces: z.array(serverRemoteWorkspaceInfoOutputSchema),
    compatibility: compatibilityManifestSchema.optional(),
    migration: z.object({ failedPathCount: z.number().int().nonnegative() }).strict().optional(),
    identity: z
      .object({
        osUser: z.string().trim().min(1),
        hostname: z.string().trim().min(1),
      })
      .strict()
      .optional(),
    capabilities: z
      .object({
        desktopContinuous: z.literal(true),
        websocketRpc: z.literal(true),
        virtualProjects: z.literal(true).optional(),
        // 输入和严格输出保持同一能力合同，否则新 Server 会在监听前被自身 schema 拒绝。
        processResourceTelemetry: z.boolean().optional(),
        remoteConversationTelemetry: z.boolean().optional(),
        managedWorktrees: z.literal(true).optional(),
      })
      .strict(),
    webRemoteControl: serverWebRemoteControlInfoSchema.optional(),
  })
  .strict();

export const serverRemoteAnonymousInfoSchema = z.object({
  version: z.string(),
  protocolVersion: z.literal(SERVER_REMOTE_PROTOCOL_VERSION),
  authRequired: z.literal(true),
  compatibility: compatibilityManifestSchema.strip().optional(),
});

export type ServerRemoteWorkspaceInfo = z.infer<typeof serverRemoteWorkspaceInfoSchema>;

export type ServerRemoteInfo = z.infer<typeof serverRemoteInfoSchema>;

export type ServerRemoteAnonymousInfo = z.infer<typeof serverRemoteAnonymousInfoSchema>;

export const serverRemoteHostCapabilitySchema = z
  .object({
    capability: z.string().trim().min(1),
    expiresAt: z.number().int().positive(),
  })
  .strict();

export type ServerRemoteHostCapability = z.infer<typeof serverRemoteHostCapabilitySchema>;
