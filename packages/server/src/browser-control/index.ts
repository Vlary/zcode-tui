// browser-control-server 模块公开入口（publicEntrypoints 之一）。
// 对外只暴露 Web 模式浏览器控制桥的类型与工厂；实现细节留在 serverBrowserControl.ts。
export type {
  ServerBrowserControl,
  ServerBrowserControlAgentActivity,
  ServerBrowserControlScreenshot,
  ServerBrowserControlStatus,
  ServerBrowserControlTab,
} from "./serverBrowserControl.js";
export {
  createServerBrowserControl,
  SERVER_BROWSER_CONTROL_ENV,
  SERVER_BROWSER_EXECUTABLE_ENV,
} from "./serverBrowserControl.js";
