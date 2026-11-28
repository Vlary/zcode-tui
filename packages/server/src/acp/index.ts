// acp-server 模块公开入口（publicEntrypoints 之一）。
// 对外只暴露 Web（standalone server）模式 ACP 端点的类型与工厂；WS 帧适配与桥实例管理留在 serverAcp.ts。
export type {
  AcpWebSocketSocket,
  CreateServerAcpEndpointOptions,
  ResolveAcpCliBundleOptions,
  ServerAcpEndpoint,
  ServerAcpInfo,
} from "./serverAcp.js";
export {
  createServerAcpEndpoint,
  isServerAcpOptIn,
  resolveAcpCliBundlePath,
  SERVER_ACP_CLI_BUNDLE_ENV,
  SERVER_ACP_ENV,
} from "./serverAcp.js";
