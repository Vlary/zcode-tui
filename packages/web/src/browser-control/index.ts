// browser-control-web 模块公开入口（publicEntrypoints 之一）。
// 模块对外导出保持与 architecture-policy.yaml 声明一致：
// - WebBrowserControlPanel：右侧 Side Pane「Agent 浏览器」tab 的内容宿主
//   （packages/web/src/main.tsx 经 Root.webBrowserControlPane 注入）；
// - WebBrowserControlAutoReveal：「agent 用浏览器时自动打开面板」联动宿主
//   （docs spec 第六轮修复 B2；经 Root.webBrowserControlAutoReveal 注入）；
// - 观察轮询与命令客户端（useWebBrowserControlPanelState/client）为面板内部实现，
//   不对外导出（contract.md 的不变量见模块文档）。
export { WebBrowserControlPanel } from "./WebBrowserControlPanel.js";
export { WebBrowserControlAutoReveal } from "./WebBrowserControlAutoReveal.js";
