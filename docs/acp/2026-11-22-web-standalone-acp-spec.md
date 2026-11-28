# Web standalone ACP 接入规格

日期：2026-11-22。适用范围：**Web（standalone server）模式**与 `zcode acp` stdio 命令（共用同一桥实现）；桌面 Electron 路径不在本项目范围内。

> **后续更新（2026-11-30 ～ 12-01）**：下文「能力矩阵」是 11-22 当时的状态，现已过时。桥此后补齐了 `session/load`（含历史回放）、`session/resume`、`session/list`、`session/fork`、`session/delete`、`session/set_mode`、`session/set_config_option`，握手里声明 `loadSession`、`promptCapabilities.image` / `embeddedContext` 与 `sessionCapabilities.close` / `resume` / `additionalDirectories` / `list` / `fork` / `delete`，并支持图片输入、工具调用详情（工具名、文件位置、diff）以及计划 / 子智能体 / 斜杠命令目录事件；压缩事件、通知（notice）与 `elicitation/create`（提问）在客户端声明对应能力时可用。`fs/*` 与 `terminal/*` 仍不使用（ZCode 自己执行文件读写与命令）。现行状态以 `docs/specs/2026-11-29-agent-harness.md` §9「已知限制与后续」与 §10.4，以及设置页文案为准。

## 背景与问题

ACP（Agent Client Protocol）让 Zed 等编辑器以标准 JSON-RPC 协议驱动 coding agent。此前仓库只有一个 stdio 桥（`zcode acp`，apps/zcode-cli/packages/cli 的 acp-bridge）：

1. 桥实现把全局闭包（sessions map、app-server 单例）与 `process.stdin/stdout` 绑死在 `runAcpServer` 里，无法被常驻 server 复用；
2. permission 应答映射有缺陷：按 optionId 字符串猜测 `decision`（`'deny'?'deny':'allow'`），把 schema 合法值 `escalate`/`modify` 静默放大为 allow，并丢弃 `allow_project` 的 `permissionUpdates`（项目持久规则不落地）与 `allowSession` 的会话免确认语义——app-server 侧 interaction-broker 按 `zcodePermissionResponseSchema` 校验会拒绝这种残缺应答；
3. Web standalone 部署没有任何 ACP 接入端点。

## 执行桥（apps/zcode-cli/packages/adapters/src/acp/）

桥核心在 `@zcode/adapters/acp`（`createAcpBridgeAgent({ spawnAppServer, agentVersion, log })`），stdio 命令与 server 端点共用；放在 adapters 是因为 packages/server 不能依赖 apps 下的 @zcode/cli（zcode.cjs 单文件 bundle），而 server 已按 browser-use 先例内联 @zcode/adapters（tsup `noExternal`）。

- **宿主注入**：streams 与 app-server spawn 命令由宿主决定——stdio 命令 `ndJsonStream(stdin/stdout)` + `node <zcode 入口> app-server`；server 端点 SDK `AcpServer` + `node <zcode.cjs> app-server`。
- **连接隔离（评审「跨 WS 连接会话串扰」）**：每个工厂实例持有独立的 AgentApp、sessions map 与 app-server 子进程；server 端点对每条 WS 连接调用一次工厂（`AcpServer({ createAgent })`）。连接 A 不能操控连接 B 创建的会话；同一 server 上多连接 = 多个独立 agent 运行时。
- **permission 中继（评审「选错数据源」的修复）**：wire 的 options 是 `zcodePermissionOptionSchema`（strict）数组，每项自带 `optionId` 与完整应答 `response`（bootstrap permission-options.ts）。桥保留 optionId→原 option 映射，客户端 `session/request_permission` 应答 `{outcome:{outcome:"selected", optionId}}` 后**原样回选 `option.response`**（含 escalate/modify 的 decision、allow_project 的 permissionUpdates）；`cancelled`/未知形态保守 `deny`；未知 optionId 回 `-32602`；无客户端交互能力时保守 `deny`（不再默认 allow）。纯函数 `buildAcpPermissionOptions`/`resolveAcpPermissionResponse` 导出并有单测（adapters/tests/acp-bridge-permission.test.ts）。
- **孤儿连接清理（评审「孤儿连接无清理」的修复）**：
  - WS 断开 → SDK 连接 shutdown → `AgentConnection.closed` → `dispose()`：kill app-server 子进程（stdin end + SIGTERM，触发 app-server 的 owner-disconnected 清理）、clearTimeout 全部 prompt 兜底 timer、resolve 挂起 prompt；
  - session/prompt 的 10min 兜底 setTimeout 持有引用，turn 完成与连接销毁都会 clearTimeout（不再每次断连残留一个 timer）；
  - server 进程 SIGTERM/SIGINT：entry-http 的信号处理器把 `acpEndpoint.close()`（断开全部连接 + 全部子进程回收）并入既有 shutdown 列表（此前只回收 browserControl）；
  - 实测：e2e S2d 断开 WS 后 server 的 app-server 子进程退出（`app-server exited (143)`）。
- **session/close**：本地语义——zcode-protocol wire 没有「删除产品会话」的 session/close 请求（bootstrap server.ts「进程资源关闭，不使用」），会话生命周期与连接绑定；处理器只清本地投影，后续 prompt 回 `unknown session`。

## 端点契约（packages/server/src/acp/serverAcp.ts + http.ts）

- **帧语义（评审「stdio 语义误用于 WS 帧边界」）**：`/ws/acp` 不用 ndJsonStream（入方向按 `\n` 切分会让无换行 chunk 永久滞留，出方向整块单帧会让逐帧解析的客户端 parseError）。评审推荐的 `handleWebSocketConnection` 在 SDK 1.4.0 的 package exports 里**未暴露**（深导入会被 `ERR_PACKAGE_PATH_NOT_EXPORTED` 拒绝），等价公开封装是 `@agentclientprotocol/sdk/experimental/server` 的 `AcpServer.prepareWebSocketUpgrade().accept(socket)`（内部即 handleWebSocketConnection）：按「每帧一条 JSON-RPC 文本」收发、强制首条 initialize、返回 `{closed, close()}`。
- **WS 端点**：`GET /ws/acp`（hono `upgradeWebSocket`，与 `/ws`、`/ws/host` 同链路）。`/ws/` 前缀落入 authToken 中间件（`hasValidLiteToken`：`?token=` query 或 cookie；浏览器 WebSocket 无法带 Bearer header，非浏览器客户端两者皆可）。
- **HTTP 端点**：
  - `GET /api/acp/info` → `{enabled, configured, authRequired, endpoint, bundleConfigured, activeConnections}`。**每次请求实时构造**（不做启动时快照——webRemoteControl.enabled 快照 bug 的教训）；未装配时返回 `{enabled:false, configured:false, ...}` 的 disabled 语义而非 404。
  - `POST /api/acp/enabled`（body `{enabled:boolean}`）：运行时启停。关闭时 `AcpServer.close()` 断开全部连接并回收子进程；开启只放行后续新连接。门禁：endpoint 未装配（env 未开）→ 403；CSRF：`Content-Type: application/json` + Origin/Sec-Fetch-Site 跨站拒绝（与 browser-control command 端点同一三重门禁模式）。
- **开关语义（评审「鉴权门禁」与「设置状态所有者」的修订）**：
  - 部署层 env `ZCODE_SERVER_ACP`（默认**关闭**；`1/true/on/yes` 显式开启）是端点装配的唯一开关。与 `browserControlCommandsEnabled`（token‖opt-in）不同：ACP 是完整 agent 驱动能力面，不随 auth token 自动开启，token 部署也须显式 opt-in——保留「无 token + 显式 opt-in」的开放路径（评审反对一律 403 堵死 opt-in），但不放大默认面。
  - 运行时开关只改本进程内状态（`enabled` 标记），**不写任何持久化偏好**（无 AppSettings 字段、无 env 写入）：重启后以 `ZCODE_SERVER_ACP` 为准，UI 设置页有说明文案。不引入误导性死数据。
- **跨站防护（评审「跨站 WS 劫持」）**：`/ws/acp` upgrade 前中间件校验 Origin——存在且与请求 origin 不一致即 403；两头缺失（Zed 等非浏览器客户端）放行。浏览器可对局域网 server 发起 WS（不受 CORS 约束），cookie 部署下该门禁阻断跨站页面劫持。
- **未装配/运行时关闭时**：upgrade 请求 403（`@hono/node-ws` 对被拒 upgrade 只写状态行，body 恒空——客户端按状态码语义处理）。

## spawn 与 bundle 探测

- server 进程的 `argv[1]` 是 entry-http.js，不能沿用 stdio 命令的 spawn 假设。解析链（`resolveAcpCliBundlePath`）：`ZCODE_CLI_BUNDLE` env（绝对路径）→ 从 server 产物目录逐级向上探测 `apps/zcode-cli/packages/cli/dist/zcode.cjs`（覆盖仓库布局与 web-deploy 镜像 `/workspace` 只读挂载布局）。
- 探测失败不阻塞 server 启动：`/api/acp/info.bundleConfigured=false` + 首次 session/new 报错并提示设置 env（UI 状态行同步展示降级文案）。镜像已含 zcode.cjs；本地 `zcode web` 需先构建 @zcode/cli。
- 每条连接 spawn 的 app-server 继承 server 进程 env（HOME、凭据、代理与主链路一致）。

## 能力矩阵（预期降级，防回归标注）

- **支持**：`initialize`（`agentCapabilities:{}`）、`session/new`、`session/prompt`、`session/cancel`、`session/close`（本地语义）、`session/update` 流（agent_message_chunk/agent_thought_chunk/tool_call/usage_update）、`session/request_permission` 中继。
- **不支持（agentCapabilities 不声明，客户端不得假设）**：`session/load`/`loadSession`——WS 重连后旧 sessionId 一律 `unknown session`，需重新 `session/new`；`fs/*`、`terminal/*`、`elicitation/*`、`nes/*`、`document/*`、providers/\*。
- 事件订阅 `deliveryKind: "desktop-continuous"`：其「连接结束销毁整个承载进程」的契约假设在 per-connection app-server 模型下成立（每实例独占一个子进程并在连接关闭时 kill）。desktop-continuous 与 web-remote-replayable 是隔离的事件序列。
- **双运行时并存**：ACP 子进程与 server 主链路（`/ws` 的 web-remote-replayable ChannelServer）是两套并存的 agent 运行时（配置/凭据各一份、会话互不可见）；这是设计内行为，UI 设置页文案已注明连接会创建独立 agent 子进程。

## 设置页（packages/ui/src/settings/AcpSettingsSection.tsx）

- 分区 `acp`（`settingsNavigation.ts` 的 `SettingsSectionId`、`settingsPageConfig.ts` 的 `basics` 组、紧跟 browser；桌面模式隐藏——ACP 端点只存在于 standalone HTTP server，桌面侧由 `zcode acp` stdio 承接）。
- 结构复刻 BrowserSettingsSection：`SettingsGroupCard + SettingsRow + Switch`；数据面 fetch 相对路径 `/api/acp/info`（PhonePairingDialog 先例），失败（非 Web 部署/旧 server）渲染 unavailable 降级态而非报错。
- 开关：`POST /api/acp/enabled`；403 时 toast server 的指引文案。状态行展示 activeConnections、bundle 缺失降级、运行时说明。
- **接入说明（评审「写死 ws://host:3030 不可达」）**：WS 地址按页面 origin 推导（`location.protocol→ws/wss + location.host + /ws/acp`），容器 <宿主端口>:3030 映射部署下页面地址即客户端可达地址；token 用法按 `authRequired` 分别给文案（`?token=`，浏览器 WS 无自定义 Header 的等价 Bearer 说明）。
- 遥测：`settings.acp: toggle_acp_endpoint` 已登记进 userActionTraceCatalog。

## E2E（apps/zcode-cli/acp-e2e.mjs，跨平台；替换 Windows 硬编码路径的 acp-e2e.ts）

- S1 stdio（`node zcode.cjs acp`）：initialize（agentInfo.name=zcode）→ session/new → session/close；session/prompt（ACP_BRIDGE_OK）在模型凭据可用时才断言，否则 SKIP（协议层断言不依赖模型）。
- S2 WS（真 server 进程，`ZCODE_SERVER_ACP=1` + token + `ZCODE_CLI_BUNDLE`）：`/api/acp/info` 实时状态 → SDK client 经 `createWebSocketStream(ws://…/ws/acp?token=…)` initialize + session/new 往返 →（Linux）断开后 `/proc/<pid>/children` 验证 app-server 子进程回收 → 运行时 disable 后 upgrade 403。
- S3 安全：未装配 server upgrade 403 + info disabled 语义；装配 + token 下无 token upgrade 401；跨站 Origin upgrade 403。
- 运行：`node apps/zcode-cli/acp-e2e.mjs`（需先构建 @zcode/cli 与 @zcode/server；缺失退出 2）。

## 部署形态（scripts/docker/Dockerfile.web-deploy）

- 复用既有 3030 监听，**不新增对外端口**（规避映射端口错开 3030/<宿主端口> 规则）。
- env：`ZCODE_SERVER_ACP=1` 开启；可选 `ZCODE_CLI_BUNDLE=/workspace/apps/zcode-cli/packages/cli/dist/zcode.cjs`（镜像布局已可自动探测）；配 token 时客户端连接带 `?token=`。

### 接入示例

**方式一：ACP over WebSocket 客户端（Web standalone 部署）**。连接
`ws(s)://<server-host>:<port>/ws/acp[?token=<ZCODE_SERVER_AUTH_TOKEN>]`
（鉴权：`?token=` query；浏览器 WebSocket 无法携带 Authorization header，该 query 即 Bearer 的等价物）。SDK 客户端：

```js
import { client } from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import WebSocket from "ws";

const app = client({ name: "my-client" });
const conn = await app.connect(
  createWebSocketStream("ws://127.0.0.1:3030/ws/acp?token=<token>", { WebSocket }),
);
await conn.agent.request("initialize", {
  protocolVersion: 1,
  clientCapabilities: {},
  clientInfo: { name: "my-client", version: "0" },
});
const { sessionId } = await conn.agent.request("session/new", {
  cwd: "/workspace",
  mcpServers: [],
});
await conn.agent.request("session/prompt", {
  sessionId,
  prompt: [{ type: "text", text: "hello" }],
});
```

帧契约：每条 WS text frame 恰好一条 JSON-RPC 消息（首帧必须是 `initialize`；无换行分隔）。

**方式二：stdio（本机 CLI，行为与历史版本一致）**。`zcode acp`（NDJSON over stdio），Zed 等 stdio ACP 客户端按原方式配置 `command: zcode, args: [acp]`。

## 验收场景（2026-11-22 实测记录）

1. `node acp-e2e.mjs` 全过：S1a/S1b/S1c/S2a/S2b/S2d/S2c/S3b/S3c/S3a（`=== ACP-E2E PASS ===`）；S1d SKIP（容器内无模型凭据，`session/prompt: Internal error`，符合协议层不依赖模型的设计）。
2. permission 映射单测 6/6（adapters/tests/acp-bridge-permission.test.ts）。
3. UI 浏览器走查（zcode-web-deploy 镜像 chromium + playwright-core，访问真实 server）：假 API key 过登录门 → Ctrl+, 打开设置 → 侧栏 Basics 组出现「ACP Access」（紧跟 Browser Use）→ 分区渲染 ws endpoint、Active connections 状态、ZCODE_SERVER_ACP 运行时说明（`=== UI CHECK PASS ===`）。zh/en 文案键 parity 17/17；ui 包 tsc --noEmit 通过；@zcode/web vite build 通过。
4. bundle 自动探测：不设 `ZCODE_CLI_BUNDLE` 起容器内 server，`/api/acp/info` 返回 `bundleConfigured:true`（从 server dist 逐级上溯命中 /workspace/apps/zcode-cli/packages/cli/dist/zcode.cjs）。
