# Web standalone 浏览器控制与可用性规格

日期：2026-11-22。适用范围：**Web（standalone server）模式**；桌面 Electron 路径不在本项目范围内（本项目只维护 Web 端）。

## 背景与问题

Web standalone 部署（`node packages/server/dist/entry-http.js`）没有 Desktop main：

1. browser-use 的 executor 由桌面 Host 注入，Web 模式没有执行者；
2. 局域网明文 HTTP（非安全上下文）下 `crypto.randomUUID` 为 undefined，交互直接抛错；
3. 首屏 `zcode.z.ai/api/v1/client/configs` 直连是跨源请求被 CORS 拦截；
4. 观察面板（桌面 `<webview>` 形态）无法在浏览器里复用。

## 执行桥（packages/server/src/browser-control/）

- `createServerBrowserControl()` 在 server 进程内创建 ManagedCdp 无头 Chromium 运行时，把 `BrowserControlPort` 适配成 services 的 `BrowserControlExecutor`（list/execute）。
- **状态所有者**：runtime 实例、降级原因（`degradedReason`）、最近 agent 会话（`lastSessionId`）、会话白名单（`observedSessions`）都归该闭包所有；HTTP 路由只读。
- 浏览器**按需启动**：server 启动与 Chromium 可用性解耦；缺浏览器/launch 失败只降级为「browser 不可用」（list 返回空、execute 返回 `backend_unavailable`），绝不向调用栈抛错。
- env：`ZCODE_SERVER_BROWSER_CONTROL=0/false/off` 关闭；`ZCODE_BROWSER_EXECUTABLE` 指定 Chromium 绝对路径。
- 退出清理：SIGTERM/SIGINT 处理器 await `close()` 后再终止（`beforeExit` 在常驻 HTTP server 下不可达，勿改回）。

### 会话生命周期（防泄漏）

- ManagedCdp 对每个新 sessionId 新建独立 BrowserContext 且无回收。因此：
  - **白名单**：只有 executor（agent 驱动）登记过的 sessionId 才能被 status/screenshot 观察；显式传入未登记会话返回明确拒绝文案，不新建 context。
  - **闲置回收**：观察入口惰性清理超过 30 分钟无活动的会话（`browserControlPort.closeSession`），不引入定时器。
  - **agent 生命周期即时回收**（2026-11-23 第八轮，替代原 TODO）：CLI 回合结束 / 会话关闭时经
    `interaction/browserExecute` 下发的 `turnEnded` / `closeSession` 由 executor 适配到
    `browserControlPort` 的同名方法（不再当页面命令转发）；`closeSession` 成功后该会话移出
    观察白名单。闲置回收仍保留，兜住未经 CLI 关闭的会话。细节见文末「第八轮」。

## HTTP 端点契约（packages/server/src/http.ts）

一律 JSON、不抛 5xx（面板按字段渲染降级）：

- `GET /api/browser-control/status[?sessionId=]` → `{enabled, available, degradedReason?, browserId?, sessionId?, tabs[]}`。无 agent 会话是正常初始态，`degradedReason` 明确返回「No agent browser session has been observed yet」。
- `GET /api/browser-control/screenshot[?sessionId=&tabId=]` → `{ok:true, mimeType:"image/png", base64, tabId}` 或 `{ok:false, error}`。截图前先 list 确认已有 tab，观察轮询不得在空会话里新建 about:blank。客户端按 JSON 解析并用 data URL 渲染（服务端不返回二进制流）。
- 未装配（env 关闭）时两路由返回明确的 disabled 语义而非 404。
- `GET /api/client-configs?app_version=`：同源配置代理（见下）。上游失败返回 502，前端回退链（直连→内置默认）继续兜底。

## 观察面板（packages/web/src/browser-control/）

- 旧的右下角悬浮监视面板 `BrowserControlMonitor` 已移除（2026-11-22 第四轮，见下），由右侧 Side Pane 的「Agent 浏览器」tab（`web-browser-control`）承接；remote-control/share/callback 页不挂载。
- 仅轮询同源 `/api/browser-control/*`，tab 激活且页面可见才轮询。

### 2026-11-22 第四轮：Side Pane「Agent 浏览器」面板（ui 侧）

- **tab 模型**：`WebBrowserControlSidePaneTab`（`packages/ui/src/lib/workspaceSidePane.ts`）是 workspace 级单例 tab（与 git/developer-tools 同类可见性），经 `useAppPanels.handleOpenWebBrowserControl` 打开；不参与 browser/browser-use 的 residency/suspend 生命周期，也不需要 `shouldMountBrowserTabGuest`。
- **入口**（评审修订「app-shell 语义」——独立入口，不复用 webview browser 的 launcher/toggle/命令）：
  - Side Pane「打开标签页」launcher 独立条目 `web-browser-control`（`animatedSidePanePanelModel.ts`，图标 Eye，文案 `sidePane.webBrowserControl`）；
  - 命令面板 `open-web-browser-control`（`quickPickCommands.ts`，独立门控 `supportsWebBrowserControl`）；
  - 桌面入口对齐：侧边栏图标与文件树「用内置浏览器打开」由 webview 面板（桌面）继续承接，Web 模式的外链仍是 `window.open`（`handleOpenBrowserUrl` 语义不变）。
- **prop 链**：`RootProps.webBrowserControlPane?: ComponentType<{visible}>`（`root/types.ts`）→ `RootWorkspaceContent` → `App`（`useAppPanels({webBrowserControlAvailable: Boolean(pane)})`）→ `WorkspaceShellLayout`（`handleOpenWebBrowserControl` + `webBrowserControlPane`）→ `AnimatedSidePanePanel`（launcher + `tabs.map` 的 `web-browser-control` 分支）。宿主组件本体在 managed 模块 browser-control-web（`packages/web/src/browser-control/WebBrowserControlPanel.tsx`），由 `packages/web/src/main.tsx` 注入——ui 包不新建文件、无 fetch（HTTP 客户端与轮询 hook 全部在 web 包模块内）。
- **面板行为**（`WebBrowserControlPanel.tsx` + `useWebBrowserControlPanelState.ts`）：
  - 截图流 `object-contain` 缩放，**不改写 Agent viewport**（`browserViewportSet/Reset` 一期不发送，见上一轮「viewport 契约」）；click 坐标按 img 显示矩形与 natural 尺寸换算回页面坐标系。
  - 轮询：GET /status 5s；GET /screenshot 自适应（变化后 ~800ms，稳定后降到 2.5s）；仅 `visible`（tab 激活且面板可见）且 `document.visibilityState==="visible"` 时轮询；命令后立即补拉。
  - 命令：仅用户显式动作（navigate/back/forward/reload/click/type/press/cuaKeypress/cuaScroll/newTab/getState 探针）；page 命令显式带 tabId；切 tab 只改本地寻址（不发送 activateTab，不改写 agent 默认标签页）；IME 组合期间（`isComposing`/keyCode 229）不逐键转发；wheel 用非 passive 原生监听转 `cuaScroll`。
  - 保活语义：观察轮询不 touch `observedSessions`；getState 仅在面板锁定查看 tab 时一次性发送（每个 session:tab 一次），不用作轮询。
  - 后退/前进按钮态来自最近一次命令响应的 `BrowserCommandResult.state.canGoBack/canGoForward`（`packages/shared/src/browser-use/result.ts`）。
- **架构**：browser-control-web 模块 `requires: [shared, ui]`（`packages/web/src/browser-control/module.ts` 与 architecture-policy.yaml 同步）；`publicEntrypoints` 仍为 index.ts/contract.ts。
- **联合验收（与移动端 FP3 抽屉，评审计论「抽屉内的 IAB 面板」）**：390px 覆盖抽屉
  （`w-[min(88vw,28rem)]`）内打开本面板——截图 object-contain 可读、点击坐标按抽屉内实际
  显示矩形换算、触屏拖动走 cuaScroll、软键盘弹出（地址栏聚焦）不关闭抽屉；页面隐藏/切 tab
  时轮询挂起。
- **E2E**：`packages/web/test/e2e/manual-review/pending/main-mobile-shell.mjs`（MMS01–MMS04，
  主界面 390px 移动布局）；面板交互命令链（打开→轮询→点击→命令到达）依赖登录态与 services
  fixture，按 manual-review 流程在真实部署上执行或后续补 fixture（用例头部已注明限制）。

## 非安全上下文 crypto 兜底（packages/web/src/nonSecureCryptoPolyfill.ts）

- 仅在原生 `randomUUID` 缺失且 `getRandomValues` 可用时补 `randomUUID`（密码学随机，RFC 4122 v4）；localhost/HTTPS 严格 no-op。
- `crypto.subtle` 不伪造：安全调用点自行能力检测并显式报错；本地 id 降级走 `@zcode/shared` 的 `createLocalId()`。

## 同源配置代理

- 前端 `communityUrl.ts`：本代理 → 直连官方域 → 内置默认 的回退链；server 侧 `GET /api/client-configs` 复用 `IClientConfigService.getHelpAppConfigEnvelope`（与 getSnapshot 相同的 endpoint/出站代理/CA/缓存边界）。

## 部署形态（scripts/docker/）

- `Dockerfile.build-tools`（node:24-bookworm + 构建链 + pnpm 10.33.2）：一切构建/静态检查进容器，宿主不装工具链。
- `Dockerfile.web-deploy`（slim + chromium + CJK 字体）：只跑产物。slim 无 ca-certificates，须先用默认 HTTP 源装 CA 再切 HTTPS 源。
- 运行：`docker run -d --name <容器名> -p <宿主端口>:3030 --env-file .cache/deploy/<容器名>.env -v 仓库:/workspace:ro -v zcode-web-data:/data ... node /workspace/packages/server/dist/entry-http.js`。**映射端口不得等于默认端口 3030**。env 文件含 JWT，0600 且不入库。

## 验收场景（已实测，见工作流 dwfrun-64ca9269）

1. 非安全上下文页面 `typeof crypto.randomUUID === "function"` 且全程无 crypto 报错；
2. 控制台无 CORS 错误，`/api/client-configs` 走本代理（200）；
3. 服务端目录浏览器创建项目成功；
4. 「浏览器控制」「插件市场」不报 agent server command 未配置；
5. status/screenshot 面板链路可用、降级文案与 API 一致；
6. docker logs 无 agent 命令解析失败。

## 2026-11-22 第二轮：登录回调 / 分组 / 手机配对状态（三份勘察结论的修复记录）

### 登录回调（redirect_uri 架构限制与部署侧修复）

- **根因不在 crypto**：`redirect_uri` 是构建期钉死的官方域（`webZaiOAuthConfig.ts` 读 `zcodeEndpointUrls.webRemoteCallbackUrl`，产物实测为 `https://zcode.z.ai/remote/v4`）。从 `http://<LAN-IP>:<宿主端口>` 发起登录时，code/state 回调到官方页面，本实例收不到；官方页面无 pendingLogin 会报「OAuth CSRF 检测失败」。该 OAuth 链无 PKCE，`getRandomValues`/polyfill 的 `randomUUID` 在非安全上下文可用，crypto 不是本链故障点（受非安全上下文影响的是附件 checksum、workspace-hash 等另需 HTTPS 的功能）。
- **官方后端路由缺口**：本仓库 server 不实现 `/api/v1/oauth/token`、`/api/v1/remote/token`、`/api/v1/remote/device`（curl 实测 404×3）；这些依赖 zcode.z.ai 同源后端（dev 靠 `packages/web/vite.config.ts` 的代理键）。**部署反代是硬前提**：在 <宿主端口> 前置 nginx/caddy，把 `/api/v1/oauth/token`、`/api/v1/remote/*`（含 ws2 升级）转发到 `https://zcode.z.ai`，否则任何回调方案在 token 交换处 404。
- **已执行的部署修复**：web dist 以 `ZCODE_ENV=production` + `VITE_DEV_ORIGIN=http://<LAN-IP>:<宿主端口>` + `VITE_WEB_REMOTE_ALLOW_DEV_RETURN_TO=true` 重建（产物实测注入成功）。授权后官方回调页经 state 内 `return_to`（`oauthStateCodec.ts` 的 `PRIVATE_DEV_RETURN_TO_PATTERN` 覆盖 192.168.x.x 与 `/remote/v4`）把 code/state 转发回 <宿主端口>。**真实账号完整授权流未实测**；首次使用前需清一次浏览器 localStorage（CSRF nonce 存于发起 origin 的 localStorage，跨 origin 残留旧 pending 会误报）。
- 官方 OAuth client 的 redirect_uri 白名单在外部授权服务器上，本仓库无法让局域网 origin 直接作为 redirect_uri；坚持直连回调需 ZAI 官方登记白名单（用户侧不可修）。替代：直接用官方 `https://zcode.z.ai/remote/v4` 远控页配对本容器（被控端已具备 `ZCODE_WEB_REMOTE_CONTROL_JWT` 注册能力）。

### 分组（task-groups.admit ZodError 与 created-task-unavailable）

- **根因**：standalone server 的 ownerHostId 为 `remote:server:<hostname>`，而任务摄入在 `meta.workspaceIdentity` 为空时落库 `workspace_identity=null`、`workspace_key=<路径>`，`admitTaskIdentity` 再按 ownerHostId 盖 `host_id`，形成「远程 hostId + 无 identity」行；`task-groups.admit` 的 refine（`remoteHostIdFromWorkspaceIdentity(identity) ?? "local") === hostId`）拒绝这种 ref，placement 匹配也因 groupTaskKey 身份键分裂失败。
- **修复（方案A·投影补齐，不改存储格式）**：`project-repository.ts` 的 `readTasks` 与 readTree 的 `deletedTasks` 在行 host 为远程 Host 且投影 identity 为空时，用 `buildRemoteHostWorkspaceIdentity(host_id, root_path)` 补回稳定 identity（`backfillRemoteHostIdentity`，hostId 先过 identity 模块解析校验，local/脏值保持原投影）。生产库副本实测：`workspaceIdentity=remote:server:<id>:/data/home`，refine 不变式通过；重启后 `task-groups.admit OK`（此前必撞 `task-group.host-identity-mismatch`）。
- **部署要求**：容器固定 `ZCODE_SERVER_ID=<稳定id>`（`http.ts` 已支持），否则每次重建 hostname 变化会再造一代 host 行、历史任务失联（hosts 表已积累两代）。
- **残留限制**：从 `/api/server-info` 初始工作区（不带 identity）新建会话时，placement.task 仍按 hostId=local 构造，会与远程 host 事实行不匹配（toast「归属提交失败」，任务仍会经自动登记进组）；彻底收口需 server-info workspaces 下发 workspaceIdentity 或写入侧统一（方案B，需迁移 workspace_key，另行评估）。

### marketing-touch.query ZodError

- standalone 的 `getDeviceMid` 只读 Desktop 注入的 `agentTelemetry`，恒 undefined，`z.string().uuid().parse(undefined)` 必抛。修复：`createServerHostServices` 把已 `await ensureTelemetryDeviceMid()` 的同步值经 `agentTelemetry.getDeviceMid` 闭包传入 `createLocalServices`（billing 同源修复；失败保持缺省不注入、不伪造 ID）。实测 `marketing-touch.query` 经 /ws channel 返回 OK（此前日志累计 18 次 FAIL）。

### 手机配对状态语义

- `/api/server-info` 的 `webRemoteControl.enabled` 原为启动时 `relay.status==="started"` 一次性快照，与 `/api/web-remote-control/pairing` 的实时语义冲突。已拆分：`enabled` 只表达 env 配置启用，连接健康经新增 `connectionStatus`（"started"|"auth-required"，optional，旧客户端忽略）与 pairing 端点下发。实测：server-info 返回 `{enabled:true, connectionStatus:"started"}`，pairing 返回 `{enabled:true, status:"waiting-terminal"}`。
- UI 去抖（`PhonePairingDialog.tsx`）：降级态（off/未启用/error）需同一态连续 2 次轮询确认才切换显示，waiting↔paired 保持即时，瞬时异常不再闪「未启用」。server 侧无事件通道（manager 的 `onStatusChanged` 未装配），UI 仍为 2s 盲轮询；补 SSE/推送属后续版本事项。

### 本轮确认不修（设计内行为，勿当回归）

- `zcode-agent.subscribeSessionsIndexV4` FAIL「ZCode Agent runtime is not running」：UI 传 `runtimePolicy:"existing-only"` 的被动订阅在 runtime 重启窗口的设计内 dormant 降级，1 秒后自动恢复（实测 06:24:40 FAIL → 后续 OK），与分组/登录失败无因果。
- `sendConversationCommandV4` FAIL `project.remote-project-required`：`/workspace` 只读挂载工作区触发 remote-project 断言，是另一条待查链（server 的 remote-project 断言），单独立项。
- 「ZCode Built-in 相同 revision 对应不同内容」告警：宿主只读挂载 repo 与 `/data` 缓存内容不一致的噪音，与功能无关。

## 2026-11-22 第三轮：手机导航 bridge（server 版）与浏览器控制命令端点

### 手机项目/任务导航（packages/server/src/web-remote/）

- **能力**：`workspace-bridge-open` 的 `project` / `taskHostId`(+`taskId`/`fileTreeTaskId`) / 「仅 workspaceKey」三类 intent 在独立 server 上解析为目标目录并建立 `kind:"local"` bridge（对齐 desktop `prepareProjectWorkspace` 的编排顺序 desktop:1180-1218：先 prepare 得 target，再做 superseded/invalidation 检查）。未注入 `prepareProjectWorkspace` 时保留旧 server-lite 的 unsupported 行为（回归基线）。
- **内联实现（web-remote/index.ts `prepareServerProjectWorkspaceNavigation`）**，不直接复用 services 的 `createProjectWorkspaceNavigation`——其 readTask 匹配按 `item.hostId === hostId` 在独立 server（owner=`remote:server:<id>`）上永不命中，其 workspaceIdentity 相等性校验在 server 读侧投影下恒失败。语义：
  - **hostId 归一**复用 `IProjectService.route()`（project/index.ts:136-143）：手机原样 `taskHostId`/`project.hostId` 传给 `readTree`/`prepareSession`/`resolveSessionDirectories`，集合 {缺失, `"local"`, projectStorageHostId} 落本 Host，其余远程 host 抛 `project.host-offline` 透传。**绝不改写 tasks 表 workspace_key/host_id**（workspace_key 是 SQLite 主键隔离的真实依据）；归一只做在导航匹配层。
  - **任务匹配**不比对 `item.hostId`（readTree 已按 owner 过滤，project-repository.ts:257）；键同时接受 remote identity（手机任务列表）与 `workspacePath`（恢复链路 taskHostId="local" + 旧 bridge 路径键）两种形态。
  - **任务导航不调用 resolveSessionDirectories**：server 读侧的树上任务投影与 tasks 行同源（readTasks 用 row.root_path），没有可比较的第二目录来源；且 `resolveSessionDirectories` 在 remote owner 下对无项目归属的任务行触发 `project.remote-project-required` 断言（remote-policy.ts:23）。目录漂移由会话运行时各自校验。已登记约束：**导航匹配不得依赖 `backfillRemoteHostIdentity` 投影与 `resolveDirectories` 返回值 identity 的相等性**（project-repository.ts:123-139 注明 backfill 是临时投影、写入侧统一需迁移 workspace_key 另行评估）；后续存储迁移也不得把该相等性当作稳定契约。
  - **project 导航**走 `prepareSession`（remote owner 下 draft mkdir 与 initializeProjectRoot 不可达，无写副作用）；空 roots/多 roots/主目录缺失分别透传 `project.remote-single-root-required` / `project.primaryRootMissing` 等。
  - **unclassified draft（产品决策）**：手机全局「新建任务」发送 `projectId:null + draftId`（web main.tsx:1686-1703），在独立 server 上会被 remoteOwner 守卫拒绝。server 装配层把它**归一到 server 工作区目录（不 mkdir）**，以 `kind:"local"` 回 bridge 保住入口；草稿目录由手机端首条消息时落盘。
  - **「仅 workspaceKey」归一**：project-file-navigation.ts:22-34 的项目目录切换不带 intent 字段；键命中本 Host 未删除项目的 primary root 时按项目导航处理（复用 prepareSession 主目录复检），未命中维持「目标工作区不在当前 server 工作区列表中」既有文案。
- **恢复链路**：`getWorkspaces` 候选仿桌面（desktop:981-1001）把当前 bridge 的 target（补 label）并入 bootstrap/workspace-list/bridge 查找候选——server env 工作区恒单项，导航到项目目录后不补入会让恢复链路（webRemoteControlBridgeRecovery.ts:39-47）回退 server 工作区静默丢现场。
- **错误码契约**：导航 intent 失败经 `workspace-bridge-error` 的 `error` 字段只回固定集合 `WEB_REMOTE_CONTROL_NAVIGATION_ERROR_CODES`（shared web-remote-control.ts；含 `project.navigation-failed` 兜底），非导航失败维持原 message 透传（如「目标工作区不在当前 server 工作区列表中」）。**ui 侧 zh-CN/en-US 文案映射待补**（当前手机端对未知码显示裸 code，属 ui 包工作，不在 server 改动内）。
- **安全边界**：导航 target 不再限于 `ZCODE_SERVER_WORKSPACE`，扩展为 server SQLite 已保存的 projects roots / tasks workspacePath / server 工作区（unclassified draft 归一）——与 Web 直连 RPC 可见范围一致（IProjectService 经 ChannelServer 暴露）。
- **已知缺口（不在本次范围，登记防回归）**：
  - Root 内身份分裂：手机 Root 的 activeWorkspaceKey 是路径形态，任务列表键是 remote identity，同一工作区点第二个任务会被判为跨工作区而重建 bridge（useWebRemoteControlTaskOpen.ts:53-58）；tasks-index 投影 identity 为 undefined 与项目树投影非空并存。彻底收口需在手机 bridge 通道对 readTree 投影做 server 专用归一（涉及 SourceServerWorkspaceIdentityChannelServer 的 stable↔canonical 映射），另行立项。
  - remote host 导航（desktop remoteSessionId/Registry admission）不迁：server 无物理连接，kind 恒 local；task-pin/task-archive/workspace-create 仍回 unsupported-action。
- **部署**：server 改动需重建产物并重启容器（`pnpm --filter @zcode/server run build` → 重启 `<容器名>` 容器），仅重建 packages/web/dist 不生效；真机手机回归按「项目打开 / 任务打开 / 文件树 / 恢复现场」四场景。

### 浏览器控制命令端点（POST /api/browser-control/command）

- **能力面**：面板（Agent 浏览器控制）从只读观察升级为操控 agent 浏览器；一期沿用 JSON 请求-响应（不引入 startScreencast/SSE）。
- **安全（写端点三重门禁）**：
  1. 能力门禁：`browserControlCommandsEnabled`（http.ts options）——仅当配置 auth token 或显式 `ZCODE_SERVER_BROWSER_CONTROL_COMMANDS=1` 时由 entry-http 置 true；无 token 部署默认关闭（403 + 明确 disabled 语义）。
  2. CSRF：强制 `Content-Type: application/json`（hono `json()` 不校验 Content-Type，text/plain 跨站简单请求可被解析）；`Origin` 与请求 origin 不一致或 `Sec-Fetch-Site` 指示 cross-site/same-site 即拒绝；两头缺失（非浏览器客户端）放行。
  3. 命令面：`browserCommandSchema` 校验 + serverBrowserControl 白名单——方法仅 navigate/back/forward/reload/click/type/press/cuaKeypress/cuaScroll/getState/screenshot/activateTab/newTab/close/list（拒绝 evaluate/playwright/snapshot 等）；除 navigate/newTab 外的 page 命令必须显式带 tabId（面板不得改写 agent 不带 tabId 命令的默认 activeTab 目标，也不得隐式建 tab）。
- **会话与闲置回收**：交互命令复用 `executor.execute`（自动 touch observedSessions/lastSessionId，手动导航天然重置 30min 闲置回收）；显式 `sessionId` 仍需白名单（rejectUnobservedSession）；纯观察 status/screenshot 保持不 touch 不变。navigate 的 URL 白名单沿用 executor 层 `isAllowedManagedBrowserUrl`（page-command.ts:20-27，仅 http/https/about:blank）。
- **viewport 契约**：一期**不放行** `browserViewportSet`/`browserViewportReset`——Agent viewport 固定 1280×720 是运行契约（command-metadata.ts:11-15「Agent viewport 运行态不得读写」）；面板截图按 object-contain 缩放（BrowserControlMonitor.tsx:301-308 现成做法），坐标换算不依赖 viewport 改写。
- **后续（另行立项）**：adapters 长持 CDP session + Page.startScreencast + hono streamSSE 推流；面板 UI（ui 包 side-pane tab、轮询 hook、IME 组合输入映射）不在 server 改动内。

## 2026-11-22 第五轮：手动会话回退与 4xx 错误文案（验收「IAB 可交互」不可达的修复）

### 问题（验收 dwfrun 项 3 的失败证据）

1. standalone 部署可能长期没有 agent runtime（无可用模型、新建会话被
   `project.remote-project-required` 拒绝——见第二轮「残留限制」，单独立项），会话白名单
   只收 agent 驱动过的 sessionId，于是「等 agent 打开页面后截图流更新」「点击输入转发」
   在该部署上**结构性不可达**，面板只能停在降级文案。
2. 命令端点 403（`browserControlCommandsEnabled=false`）返回 BrowserCommandResult 形状
   （`error` 为 `{code,message}` 对象），而 web client 的 4xx 解析只按 `{error:string}` 取值，
   把对象原样塞进 `Error` message——面板渲染成「命令被拒绝: [object Object]」，操作者
   无法分辨「命令端点未开启」与「会话缺失」。

### 修复一：面板手动会话（ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION）

- **env**：`ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION=1/true/on/yes` 显式开启，默认关闭
  （`isBrowserControlManualSessionOptIn`，serverBrowserControl.ts）。
- **语义**：status/screenshot/executeCommand 三处共用同一解析——显式 `sessionId` 优先（白名单
  校验不变），其次最近 agent 会话（`lastSessionId`），两者皆无时回退固定手动会话
  `manual-panel`（独立 BrowserContext，不承载 agent 上下文）。**agent 会话一旦出现立即优先**，
  手动会话只是无 agent 部署的兜底，不是并行通道。
- **白名单一致性**：`rejectUnobservedSession` 对 `manual-panel` 豁免（仅当 env 开启）——
  缺省回退可达而显式请求被拒会造成两条矛盾的会话语义。未开启时一切照旧（含
  「面板不得凭空制造会话」的默认安全边界）。
- **闲置回收不变**：交互命令 touch 手动会话活动时间（30min 无命令交互即 closeSession），
  观察轮询（status/screenshot）不 touch——无人值守面板不得无限保活，手动会话同理。
- **安全边界**：与 `ZCODE_SERVER_BROWSER_CONTROL_COMMANDS` 同为部署级显式 opt-in；命令端点
  三重门禁（能力门禁/CSRF/命令白名单）不因此放宽。手动会话不承载 agent 上下文，与 agent
  会话 context 隔离。
- **验收路径**：无 agent runtime 的部署开启 `ZCODE_SERVER_BROWSER_CONTROL_COMMANDS=1` +
  `ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION=1` 后，面板地址栏 navigate → 截图流出现页面 →
  点击（坐标按 img 显示矩形换算）→ 键入/滚轮转发 → 截图流随交互更新——「IAB 可交互」
  的全部场景不再依赖 agent 会话存在。

### 修复二：4xx 错误文案解析（web client）

- `resolveBrowserControlHttpErrorMessage(payload, status)`（packages/web/src/browser-control/
  client.ts 导出）：`error` 为字符串直用；为对象且带 `message` 字符串时取 message；其余回退
  `HTTP <status>`。403 disabled 现在显示完整指引文案（“set an auth token or
  ZCODE_SERVER_BROWSER_CONTROL_COMMANDS=1 to enable”）而不是 `[object Object]`。
- 回归测试：`packages/web/test/browserControlClient.test.ts`（三种形态）；
  手动会话语义测试补进 `packages/server/test/browser-control/serverBrowserControlCommand.test.ts`
  （回退可达、agent 优先、开关关闭保持拒绝）。

### 本轮明确不修（既有登记，防回归）

- agent 会话在该部署不可达的根因链（`project.remote-project-required` / server-info
  identity 投影）维持第二轮「单独立项」结论；手动会话不是对该链的修复，只是面板交互
  链路的部署级可达性兜底。
- `zcode-agent.subscribeSessionsIndexV4` FAIL「runtime is not running」仍是设计内 dormant
  降级（第二轮已登记），与浏览器控制无因果。

### 实测记录（2026-11-22 第五轮）

- **部署**：env 文件追加 `ZCODE_SERVER_BROWSER_CONTROL_COMMANDS=1`、
  `ZCODE_SERVER_BROWSER_CONTROL_MANUAL_SESSION=1`、`ZCODE_SERVER_ID=<固定id>`（固定 id
  是第二轮部署要求——hostname 每次重建会造新一代 host 行导致历史任务失联；本轮曾因
  未固定而复现任务失联，按 hosts 表历史代恢复）。
- **server 侧交互链路（curl 实测，<容器名> 容器）**：无 agent 会话时
  `GET /status` 回退 `sessionId:"manual-panel"`（available:true）；`POST /command`
  navigate 打开 `http://<宿主>/`（url/title 正确）；click(200,170) 后按钮计数
  +1、click(550,400)+type("hello-iab") 后输入框显示文字且 oninput 回显
  `typed: hello-iab`——截图 base64 在 navigate/click/type 后均变化，视觉核验通过。
  `docker logs` 全程无 browser-control 报错。
- **回归测试**：`serverBrowserControlCommand.test.ts` 17 用例（含新增「面板视角
  status→navigate→screenshot→click」HTTP 集成）+ `browserControlClient.test.ts` 3 用例。
- **UI 渲染层实测受限（如实说明）**：ZCode IAB guest 在本会话恒
  `document.visibilityState=hidden`（宿主窗口不可见），面板轮询按设计挂起；workspace
  shell 的 side pane tab 提交链在该无模型部署上被 remote-project 链（单独立项）阻断，
  未能复现上一轮验收者打开面板 UI 的操作序列。面板 UI 组件本身（地址栏/坐标换算/
  键盘映射）为上一轮已验收代码，本轮 UI 侧唯一改动是 4xx 错误文案解析（单测覆盖）；
  「截图流更新/点击输入转发」以 server 数据链路实测 + HTTP 集成测试为证据。

## 2026-11-22 第六轮：点击反馈/无 tab 提示/坐标不变量与会话直达联动

点击转发链路本体（前端 handler→坐标换算→POST→server 白名单→ManagedCdp
page.mouse.click）在上一轮已端到端实测打通；本轮只修四个面板层缺陷并补会话联动。

### 修复 A1：副作用命令后立即刷新截图（含 navigate）

- 旧触发条件 `result.ok && (result.tab || result.tabs)` 只覆盖 newTab/list；
  click/type/press/cuaKeypress/cuaScroll 与 navigate/back/forward/reload 成功后都只返回
  `{ok:true}`（或不含 tab/tabs），面板要等下一轮截图轮询（800ms~2.5s）才可见效果——
  交互上表现为「点了没反应」。
- 修法（useWebBrowserControlPanelState.ts）：新增 `SIDE_EFFECT_COMMAND_METHODS`
  （navigate/back/forward/reload/click/type/press/cuaKeypress/cuaScroll）；成功后立即
  `setRefreshTick` 并复用既有 `POST_COMMAND_SCREENSHOT_DELAY_MS`（400ms）二段刷新。
  getState/screenshot/list 等只读方法不触发（避免把探针当副作用）。

### 修复 A2：无 tab 时不再静默丢弃交互

- click（面板 surface）、wheel（cuaScroll 监听不注册）、keydown（键盘转发）三条路径在
  `activeTabId === null` 时直接 return，无任何提示——上一轮被误判为「点击不生效」。
- 修法（WebBrowserControlPanel.tsx）：footer 增加常驻提示
  `webBrowserControl.noTabs`（「有会话但 tabs 为空」：`available && sessionId &&
tabs.length===0`）；现有 `noSession` 文案仍只覆盖「无 sessionId」。三条静默路径的
  return 保持（无 tab 无法寻址），可见性由 footer 提示承担。

### 修复 A3：坐标换算 DPR 不变量固化为面板断言

- 点击坐标换算依赖隐含不变量「截图 naturalWidth/Height == 页面 CSS px」
  （ManagedCdp context 未设 deviceScaleFactor，Playwright 默认 1）。未来任何人给
  context 加 deviceScaleFactor>1，点击坐标会按倍数静默偏移，复现「命令 ok 但页面
  无反应」的误判。
- 修法：`BrowserControlPageState` 透传 `viewportWidth/viewportHeight`（navigate 等命令
  响应的 state 已带）；面板记录 img natural 尺寸，与 `pageState.viewportWidth` 不一致
  时 footer 显示 `webBrowserControl.viewportMismatch` 警告（可见断言，mismatch 时坐标
  不可信）。

### 修复 B：会话直达入口与 agent 浏览器联动

- **B1 直达按钮**：工作区头部（WorkspaceHeader 动作区，终端按钮旁）新增
  「Agent 浏览器」按钮（Eye 图标，i18n `webBrowserControl.toggle`）；仅
  `webBrowserControlPane` 注入（Web standalone 壳）时显示。桌面入口不变。
- **B3 toggle 语义**：`useAppPanels.handleToggleWebBrowserControl`——面板未激活时
  打开并激活（等价 handleOpenWebBrowserControl），已激活时收起 Side Pane（对齐终端
  按钮的 toggle 模式）；按钮 active 态高亮。launcher/quickpick 仍走 open 语义。
- **B2 agent 浏览器联动**（对齐桌面 browserNavigationRequest 的 reveal 语义，桌面
  browserView\* 路径不动；**2026-11-23 第七轮修订，现行语义以文末「第七轮」为准**）：
  - server：`ServerBrowserControl.agentActivity()`——executor.list/execute（agent 驱动）
    记录 `lastAgentActivityAt`；新端点 `GET /api/browser-control/agent-activity` 返回
    `{enabled, active, lastActivityAt, sessionId}`，`active` = 最近 5 分钟内有 agent 驱动。
    **零副作用**：只读闭包变量，不 ensureRuntime/list，不会为探测拉起 Chromium；
    面板交互命令（executeCommand 路径）不点亮它（手动会话/面板操作不是 agent 活动）；
    ambient-context 来源（每条消息前的只读 ambient 收集）也不点亮。
  - web：`WebBrowserControlAutoReveal`（packages/web/src/browser-control）经
    `RootProps.webBrowserControlAutoReveal` 注入、App 挂载；面板未激活时每 10s 探测。
    现行触发条件（三者同时成立）：`lastActivityAt` **严格大于**已对齐的已知时间戳（边沿）、
    活动 `sessionId === activeTaskId`（当前会话）、该会话尚未消费过自动展开（会话内至多
    一次）；满足时调用 `handleAutoRevealWebBrowserControl(sessionId)`（打开+激活+展开当前
    折叠态，不落盘对话级偏好）。首帧只对齐不弹；面板激活、收起、切 tab、新建任务都不重置
    边沿。头部直达按钮/launcher/quickpick 的手动路径不变。

### 实测记录（2026-11-22 第六轮，<容器名> 容器 <宿主端口>）

- **构建自检（容器内）**：`pnpm run typecheck`（全仓 tsc -b，含 ui/web/server）通过；
  `pnpm --filter @zcode/server run build` 与 `pnpm --filter @zcode/web run build` 通过；
  `vitest run` browser-control 两测试文件 24 用例全过（含新增 agentActivity 5 用例与
  client 探测 2 用例）；改动文件 `oxfmt --check` 通过；`architecture:check --changed`
  本轮无新违规（剩余 4 项为工作区既有 ACP 半成品文件，另行处理）。
- **A1 点击即时反馈（UI 实测）**：宿主 chromium 探针在面板截图上点击 Learn more 链接
  （POST body `{"method":"click","x":635,"y":309,...}`），click 后 **9ms** 即触发新一轮
  截图拉取（修复前需等 800ms~2.5s 轮询）；同时 server 侧 getState 断言 URL 由 `/` 变为
  `/#learn-more-target`、scrollY 0→608——「截图流上的点击触发页面响应」验收通过。
- **A2 无 tab 提示（UI 实测）**：close 当前 tab 后（等 status 轮询 5s）footer 显示
  「当前无可操作标签页…」；地址栏 navigate 后截图流恢复。
- **A3 不变量（UI 实测负向）**：截图 natural=1280×720 == getState.viewport 1280×720，
  mismatch 警告不显示（断言路径在位）。
- **B2 探测链路（API+UI 实测）**：`GET /api/browser-control/agent-activity` 200 返回
  `{enabled:true,active:false,lastActivityAt:null}`；面板 navigate/click/cuaScroll 全套
  操作后仍 `active:false`（面板操作不点亮 agent 活动，单测覆盖 executor 驱动后
  `active:true` 与 5min 回落）；UI 面板关闭期间网络层捕获 10s 间隔的探测请求
  （AutoReveal 挂载并轮询）。**active=true → 自动 reveal 的完整边沿未端到端实测**：
  该部署无 agent runtime 点亮不了 active，由 server 单测 + 组件边沿逻辑（typecheck）
  分别覆盖，待有 agent 的部署补验。
- **B1/B3 头部按钮 UI 实测受阻（如实说明）**：该部署任务视图打不开（第二轮已登记的
  `project.remote-project-required` 链，单独立项），Web 壳 `activeTaskId===null` 时
  WorkspaceHeader 不渲染，按钮不可见。按钮渲染/toggle prop 链由 typecheck 保障；toggle
  的打开分支与已实测的 quickpick open 路径共用 `openWebBrowserControlSidePane`，收起
  分支复用既有 `setIsSidePaneCollapsed` 持久化路径。
- **回归**：cuaScroll +400/-400（scrollY 0→400→0）、地址栏 navigate 重置 scrollY 均通过；
  quickpick open 路径打开面板正常。
- **部署注意**：容器直接挂载仓库 `/workspace:ro` 跑 `dist/entry-http.js`，server 改动
  需 `pnpm --filter @zcode/server run build` 后 `docker restart <容器名>`。本轮曾
  出现一次构建产物把 `@zcode/services` 外置导致重启即 `ERR_MODULE_NOT_FOUND` 的坏 dist
  （重跑同一构建命令即恢复正常 bundle，未见源码级根因）；遇到同类崩溃先重跑构建。

## 2026-11-23 第七轮：面板常开（默认收起 / 仅 agent 真实使用 / 会话内至多一次）

### 问题

进入任务视图后右侧「Agent 浏览器」面板自动展开，点头部按钮收起后数秒内又弹回；纯聊天
（不涉及浏览器）也会点亮；用户从未手动打开过面板。

### 根因（读码证据）

1. **边沿状态不跨 effect 存活**：`WebBrowserControlAutoReveal` 的 `lastActive` 是 effect 内
   局部变量，effect 依赖 `[active, enabled]`——面板激活态一翻转（收起、切到 Git tab）effect
   就重建并重置为 false；server 的 5 分钟活动窗口内 `active` 仍为 true，下一次探测把旧活动
   当成 false→true 边沿再次 reveal。首帧同理：刷新/进工作区时窗口内有历史活动即自开。
2. **纯聊天也点亮**：server 的 executor.list/execute 对所有来源一律写 `lastAgentActivityAt`，
   而每条消息发送前的只读 ambient 收集（`collectBrowserAmbientContext`）也走这两个入口。
3. **无会话维度**：探测结果不带会话，后台会话的浏览器活动会弹开当前面板（桌面
   `applyBrowserUseSidePaneEvent` 只对 `sessionId === activeScope.ownerTaskId` reveal）。
4. **无去重 + 污染偏好**：reveal 走 `handleOpenWebBrowserControl` → `revealSidePaneForCurrentOwner`，
   会把对话级展开偏好落成 false；窗口回落再点亮又会再弹。

### 修复设计（代码）

| #   | 层                      | 改动                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | web `browser-control`   | 判定抽成纯函数 `applyWebBrowserControlAgentActivity`：已知活动时间戳放在 `useRef`（effect 依赖仅 `[enabled]`）；首帧 `known===null` 只对齐不弹；仅 `lastActivityAt` **严格大于** known 才推进并评估 reveal；面板已激活（`active` 经 ref 读取）时跳过 reveal 但照常探测，边沿照常被消费                                                                                                                                                                      |
| 2   | ui `taskSidePaneMemory` | 新增 `webBrowserControlAutoRevealKeys` + `claimWebBrowserControlAutoReveal(workspaceKey, sessionId)`（与 `claimPluginUiSidePaneAutoOpen` 同范式、同一内存 owner，同步消费）；`useAppPanels.handleAutoRevealWebBrowserControl(sessionId)` 未 claim 到直接返回；用户**手动收起** Agent 浏览器面板时（头部直达按钮的收起分支，或通用「收起右侧面板」且激活 tab 是 web-browser-control）也消费本会话额度（`consumeWebBrowserControlAutoRevealForCurrentOwner`） |
| 3   | services                | `BrowserControlExecutor.list/execute` 入参加可选 `source?: "ambient-context"`；`collectBrowserAmbientContext` 的 common 带该标记                                                                                                                                                                                                                                                                                                                            |
| 4   | server                  | executor 仅在非 ambient 来源写 `lastAgentActivityAt` 与配对的 `lastAgentActivitySessionId`；`agentActivity()` / `GET /api/browser-control/agent-activity` 增返回 `sessionId`（从未驱动为 null）                                                                                                                                                                                                                                                             |
| 5   | ui `App`                | AutoReveal 宿主改收 `activeTaskId`，`onReveal` 换成 `handleAutoRevealWebBrowserControl`；前端只在 `activity.sessionId === activeTaskId` 时 reveal                                                                                                                                                                                                                                                                                                           |
| 6   | ui `useAppPanels`       | 自动 reveal 只置当前折叠态（`setIsSidePaneCollapsed(false)`，写法同 `openFileUrlInBrowserSidePane`），不落盘对话级偏好                                                                                                                                                                                                                                                                                                                                      |

手动路径（头部直达按钮 toggle、launcher、quickpick）的打开/收起/偏好落盘逐字不变，仍走
`handleOpenWebBrowserControl` / `revealSidePaneForCurrentOwner`；唯一新增是「手动收起」
顺带消费自动展开额度——面板开着时 agent 的浏览器活动只推进边沿、不占用额度，不在收起
时消费的话，用户刚收起后 agent 再用浏览器又会把面板弹开。草稿态（无会话）没有可记录的
维度，不消费。

### 状态所有者与事件顺序

```mermaid
sequenceDiagram
  autonumber
  participant CLI as Agent CLI
  participant S as serverBrowserControl（闭包）
  participant W as WebBrowserControlAutoReveal
  participant P as useAppPanels + taskSidePaneMemory
  Note over CLI,S: 每条消息前 ambient 收集（source=ambient-context）→ 不点亮
  CLI->>S: interaction/browserList｜browserExecute（无 source）
  S->>S: lastAgentActivityAt = now，lastAgentActivitySessionId = sessionId
  W->>S: GET agent-activity（每 10s）
  S-->>W: {active, lastActivityAt, sessionId}
  W->>W: lastActivityAt > known 且 sessionId === activeTaskId 且面板未激活？
  W->>P: onReveal(sessionId)
  P->>P: claimWebBrowserControlAutoReveal(workspaceKey, sessionId)：已消费则返回
  P->>P: setIsSidePaneCollapsed(false) + 打开 web-browser-control tab（不落盘偏好）
```

| 状态                                                 | 所有者                                                       | 生命周期                                             |
| ---------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------- |
| `lastAgentActivityAt` / `lastAgentActivitySessionId` | server `serverBrowserControl` 闭包                           | server 进程内                                        |
| 已知活动时间戳 `knownActivityAt`                     | `WebBrowserControlAutoReveal` 的 ref                         | 页面进程内，跨面板激活态翻转保留；刷新后首帧重新对齐 |
| 自动展开已消费会话集合                               | `taskSidePaneMemory`（按 workspace 身份的内存态，LRU 50 条） | renderer 内存；随条目淘汰或页面刷新重置              |

设计取舍：活动边沿一经评估即消费（无论是否 reveal）。后台会话/非当前会话的活动不弹，
也不会在用户之后切到该会话时补弹；该会话之后 agent 再次真实使用浏览器（新时间戳）才评估。

### 验收场景

下表是可重复的运行时场景（浏览器验收用）。观察点统一为：右侧面板是否展开、激活 tab、
`GET /api/browser-control/agent-activity` 的返回、server 日志里有无
`attaching workspace bridge` 以外的异常。触发「agent 用浏览器」= 在该会话里发一条会让
agent 调浏览器工具的消息；触发「纯聊天」= 发一条不涉及浏览器的消息。

| #   | 步骤                                                                                      | 预期                                                                                                                        | 覆盖的判定                           |
| --- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| 1   | 冷启动 / 刷新页面 / 进入某个任务视图                                                      | 右侧面板保持收起，不出现 web-browser-control tab 被激活                                                                     | 首帧只对齐：窗口内有历史活动也不自开 |
| 2   | 在任务视图纯聊天数轮                                                                      | 面板不弹；此时请求 agent-activity 返回 `active:false`（或 `lastActivityAt` 不前进）                                         | 每条消息前的 ambient 收集不点亮      |
| 3   | 让 agent 调浏览器工具                                                                     | ≤10s（一个轮询周期）内面板自动展开并激活 web-browser-control；agent-activity 返回 `active:true` 且 `sessionId` 等于当前任务 | 新边沿 + 当前会话 → 展开一次         |
| 4   | 承接 3，立即点头部按钮收起；5 分钟内继续观察，并再让 agent 用一次浏览器                   | 不再弹回；纯聊天不弹；agent 再次用浏览器也不弹                                                                              | 同一活动不重复；会话内额度已消费     |
| 5   | 面板展开时切到 Git tab，等 ≥20s                                                           | 停留在 Git tab，不被抢回                                                                                                    | 面板激活期间边沿照常被消费           |
| 6   | 新建任务                                                                                  | 右侧面板收起且保持（对话级偏好按会话隔离，新会话回落默认收起）                                                              | 默认收起不变                         |
| 7   | 让后台另一个会话使用浏览器，当前会话保持前台                                              | 当前面板不弹；agent-activity 的 `sessionId` 是后台会话                                                                      | 活动会话 ≠ 当前会话 → 不展开         |
| 8   | 点头部直达按钮：未激活时点一次，再点一次                                                  | 第一次打开并激活；第二次收起；按钮高亮随激活态变化                                                                          | 手动 toggle 不变                     |
| 9   | 先手动打开面板（头部按钮），再用头部按钮或通用「收起右侧面板」收起；之后让 agent 用浏览器 | 收起后本会话不再自动弹开，想看再点头部按钮                                                                                  | 手动收起消费本会话额度               |

### 回归证据与未覆盖点

- 已登记的工程测试：`packages/server/test/browser-control/serverBrowserControlCommand.test.ts`
  的 `agentActivity` 组覆盖 ambient-context 来源不点亮、CLI 来源点亮、`sessionId` 与活动
  时间戳成对、HTTP 端点形状（含未注入 browserControl 的 disabled 契约）；
  `packages/web/test/browserControlClient.test.ts` 覆盖探测响应解析与旧 server 缺
  `sessionId` 时的 fail-closed 归一。
- 按 AGENTS.md「不新增 App 业务单测」，以下三处前端/服务层判定没有单测文件，由上表的
  浏览器验收覆盖：
  ① `packages/web/src/browser-control/webBrowserControlAutoRevealDecision.ts` 的各分支
  （无活动不动作、同一活动不重复、首帧只对齐、面板激活时跳过、非当前会话不展开、边沿
  经评估即消费）——场景 1/3/4/5/7；
  ② `packages/ui/src/lib/taskSidePaneMemory.ts` 的 `claimWebBrowserControlAutoReveal`
  （会话内至多放行一次，按 workspace 隔离）——场景 4/9；
  ③ `packages/services/src/zcode-agent/zcodeAgentBrowserAmbientContext.ts` 给 ambient 收集
  带上的来源标记在真实装配下生效——场景 2。

### 部署

server（executor 来源判定、agent-activity 契约）与 web（AutoReveal 判定、useAppPanels）
均有改动，需重新构建 `@zcode/server` 与 `@zcode/web` 后 `docker restart <容器名>`。
两端必须一起重建：只重建 web 时旧 server 不下发 `sessionId`，自动展开会整体 fail-closed
（不弹，但也不再自动展开）；只重建 server 时旧 web 仍按旧边沿逻辑触发。

## 2026-11-23 第八轮：agent 用过浏览器后会话释放失败 / 进入会话默认收起

来源：2026-11-23 验收第 4 项（「IAB 默认收起」）不通过的两组证据。

### 问题

1. **会话释放失败**（附带缺陷，严重）：agent 在会话里真实驱动过浏览器后，每个回合结束 CLI 日志出现
   `browser.turn_cleanup.failed`（`Browser lifecycle cleanup failed`）；会话被闲置停用（deactivate）时出现
   `browser.session_cleanup.failed` 与 `zcode_protocol.session.release_stage_failed`（`stage=runtime_close`：
   `Session resources could not be safely released: browser_session: Browser lifecycle cleanup failed`）。
   该会话再次打开整屏「Session runtime release failed」，只剩「重启 Agent 进程」。
   此前规格自述「active=true → 自动展开的完整边沿未端到端实测」，本轮是首次让 agent 真实驱动浏览器，因而首次暴露。
2. **进入会话即展开**（反例一）：同一工作区已有 `web-browser-control` tab 时，新建任务或进入任何没有
   对话级折叠偏好的会话，面板直接展开并激活该 tab，与第七轮验收场景 6 相反。

### 根因（读码 + 容器日志）

1. CLI 的 `ProtocolBrowserControlBroker` 在回合结束、会话关闭时经 `interaction/browserExecute` 向宿主
   下发生命周期命令 `{ method: "turnEnded", turnId }` / `{ method: "closeSession" }`
   （`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/browser-control-broker.ts` 的 `sendLifecycle`），
   并把 `ok:false` 视为失败抛 `AggregateError("Browser lifecycle cleanup failed")`。standalone 的 executor
   把它们当页面命令原样转给 `ManagedCdpBrowserControlPort.execute`；后者对这组方法固定返回
   `capability_unsupported`（`apps/zcode-cli/packages/adapters/src/browser/index.ts` 的
   `executeSessionCommand`），而且转发前已经 `ensureSession`。
   - 验收报告曾把根因推断为「带控制域的 closeSession 未通过 scope 校验」，**不成立**：ManagedCdp 的
     描述符不声明 `metadata.controlScopes`，broker 不会进入 `openScope` / `releaseScope` 分支
     （`browser-control-broker.ts` 的 `list` / `rememberConnection`）。
   - 日志证据：`docker exec <容器名> grep` 出
     `browser.turn_cleanup.failed` ×4（11:27:28、11:50:01、11:54:32、12:03:12Z）、
     `browser.session_cleanup.failed` ×3 与 `release_stage_failed` ×3（11:42:24、12:09:33、12:14:33Z）。
2. `ManagedCdpBrowserControlPort.closeSession` 把会话写进 `#closingSessionIds` 后不再移除，同一 runtime
   实例内该 sessionId 永久报 `Browser session '<id>' is closing`。上游用法（CLI headless：一个进程一个
   会话）不会重开；standalone 的 runtime 是 server 进程级长寿命实例，会话被停用后重新打开是常态——
   修复 1 让 `closeSession` 真正生效后，这一点会从隐患变成必现，必须一并处理。
3. `resolveSidePaneScopeState`（`packages/ui/src/lib/workspaceSidePane.ts`）对「有可见 tab 且无对话级偏好」
   沿用上游默认「展开」（`collapsedPreference ?? false`）；`web-browser-control` 是 workspace 级可见 tab，
   跨会话存活，于是进入新会话即展开。

### 修复设计（代码）

| #   | 层                              | 改动                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | server `serverBrowserControl`   | `executor.execute` 入口识别生命周期命令：`turnEnded` → `browserControlPort.turnEnded({sessionId, turnId})`；`closeSession` → `browserControlPort.closeSession({sessionId})`，成功后把会话移出 `observedSessions`、清掉指向它的 `lastSessionId`；两者返回 `{ok:true}`。`cancelRequest` / `openScope` / `releaseScope` 返回 `capability_unsupported` 且**不触达** ManagedCdp。生命周期命令不 `ensureRuntime`、不点亮 agent 活动、不登记白名单 |
| 2   | CLI adapters `browser/index.ts` | `execute`（agent 的页面命令入口）在 `ensureSession` 前解锁「已关闭完成」的会话：仅当该会话既不在途关闭（新增 `#closingInFlight`）也没有在途创建时，从 `#closingSessionIds` 移除。关闭进行中或创建在途时维持原拒绝                                                                                                                                                                                                                           |
| 3   | ui `workspaceSidePane`          | `resolveSidePaneScopeState` 的无偏好默认值：解析到的激活 tab 是 `web-browser-control` 时为「收起」，其余 tab 维持上游「有 tab 展开」。对话级偏好（手动展开/收起）照旧优先                                                                                                                                                                                                                                                                   |

设计取舍：

- 生命周期命令失败如实返回 `ok:false`（CLI 侧会话释放随之失败并保留重试责任），不伪造成功。
- 不在 standalone 接线 `cancelRequest`：ManagedCdp 的在途表以内部 requestId 为键，CLI 的取消经
  `turnEnded` 的整回合取消兜底；本次只去掉它「为已关闭会话重建 BrowserContext」的副作用。
- `closeSession` 成功后会话离开观察白名单：面板的 status/screenshot 不得为已释放的会话重建 context；
  会话重新激活后下一次 agent 驱动（或 ambient `list`）重新登记。

### 状态所有者与事件顺序

```mermaid
sequenceDiagram
  autonumber
  participant CLI as Agent CLI（browser-control-broker）
  participant S as serverBrowserControl.executor
  participant M as ManagedCdp port（server 进程级）
  Note over CLI: 回合结束 / 会话闲置停用（runtime_close）
  CLI->>S: interaction/browserExecute {method: turnEnded | closeSession}
  S->>M: turnEnded({sessionId, turnId})｜closeSession({sessionId})
  M-->>S: 取消该回合在途请求｜关闭该会话 BrowserContext（无其它会话时关 Chromium）
  S->>S: closeSession 成功 → observedSessions 删除、lastSessionId 清空
  S-->>CLI: {ok:true}
  CLI->>CLI: 删除 connection 记录，会话资源释放通过
  Note over CLI,M: 同一会话重新打开后再次驱动浏览器
  CLI->>S: interaction/browserExecute（页面命令）
  S->>M: execute → 已关闭完成且无在途关闭/创建 → 解锁 → 新建 BrowserContext
```

| 状态                          | 所有者                                | 生命周期                                                       |
| ----------------------------- | ------------------------------------- | -------------------------------------------------------------- |
| 会话 BrowserContext           | ManagedCdp port                       | agent 驱动时创建；`closeSession` 或闲置回收时关闭              |
| `#closingSessionIds`          | ManagedCdp port                       | 关闭时写入；下一次 agent 页面命令到达且无在途时解除            |
| 观察白名单 `observedSessions` | server `serverBrowserControl`         | agent 驱动登记；`closeSession` 成功或闲置 30 分钟移除          |
| 进入会话的默认折叠态          | `resolveSidePaneScopeState`（纯函数） | 每次对话 scope 切换重新解析；对话级偏好在 `taskSidePaneMemory` |

### 验收场景

| #   | 步骤                                                                       | 预期                                                                                    |
| --- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1   | 在会话里让 agent 用浏览器，等回合结束                                      | 回合正常给出最终文本；CLI 日志不再出现 `browser.turn_cleanup.failed`                    |
| 2   | 承接 1，等会话闲置停用（或以其它方式触发 deactivate）                      | 日志无 `browser.session_cleanup.failed` / `zcode_protocol.session.release_stage_failed` |
| 3   | 承接 2，再次打开该会话                                                     | 不出现「Session runtime release failed」，历史完整恢复                                  |
| 4   | 承接 3，在同一会话再次让 agent 用浏览器                                    | 浏览器命令成功（关闭后可重开）                                                          |
| 5   | agent 从未用过浏览器的会话：回合结束、闲置停用                             | 不为生命周期命令拉起 Chromium、不创建会话 context                                       |
| 6   | 同工作区已有 `web-browser-control` tab：新建任务，或切到未手动展开过的会话 | 面板保持收起（头部按钮高亮熄灭）；点头部直达按钮可展开到该 tab                          |
| 7   | 会话 A 手动展开过面板，切到 B 再切回 A                                     | A 恢复展开、B 保持收起（对话级偏好按会话隔离）                                          |

### 回归证据与未覆盖点

- `packages/server/test/browser-control/serverBrowserControlCommand.test.ts`：executor 把 `turnEnded` /
  `closeSession` 落到 port 同名方法（不触达页面命令路径、不拉起 runtime、不点亮活动）、`closeSession`
  后会话离开白名单、`cancelRequest` 等不触达后端。
- `apps/zcode-cli/packages/adapters/tests/browser.test.ts`：会话 `closeSession` 后新请求可重开；
  关闭进行中仍拒绝。
- 未新增 App 业务单测：`resolveSidePaneScopeState` 的新默认值由上表场景 6/7 的浏览器验收覆盖。

### 实测记录（2026-11-23 第八轮，`<容器名>` 容器重建并重启后）

- **构建**：容器内依次 `pnpm --filter @zcode/adapters build` → `pnpm --filter @zcode/server run build` →
  `ZCODE_ENV=production pnpm --filter @zcode/web run build` → `pnpm --filter @zcode/cli build`，`docker restart <容器名>`
  （13:49:02Z）。server bundle 内联 `@zcode/adapters` 的 dist，所以 adapters 必须先于 server 构建。
- **门禁**（均在容器内）：`pnpm typecheck` EXIT=0；`pnpm --filter @zcode/adapters typecheck` EXIT=0；`pnpm lint`
  78 warnings / 0 errors；`pnpm --dir apps/zcode-cli lint` 0 errors；`pnpm fmt:check` 8503 文件通过；
  `pnpm architecture:check --changed` violations 0。
- **工程测试**：`pnpm test:engineering` 的 `serverBrowserControlCommand.test.ts`（27）、
  `webRemoteControlDevice.e2e.test.ts`（9）、`webRemoteControlNavigation.e2e.test.ts`（10）、
  `browserControlClient.test.ts`（6）全部通过；`pnpm --filter @zcode/adapters exec vitest run tests/browser.test.ts`
  16 用例通过。变异对照：停用 executor 的生命周期分支后新增 4 用例全部失败；停用 ManagedCdp 的解锁逻辑后
  「关闭后可重开」用例失败；恢复后均通过。
- **场景 1（浏览器回合）**：在 `会话A` 发「请用浏览器工具打开 https://example.com…」，授权一次
  （允许·仅允许这一次，14:00:41Z）。回合 14:00:58Z `turn.completed`，最终文本「Example Domain」，
  UI 显示「已工作 55 秒」；重启后的 CLI 日志里 `browser.turn_cleanup.failed` 计数为 0（同一会话修复前的
  12:03:12Z 回合有该告警）。期间面板按第七轮规则自动展开（14:00:51Z 头部按钮 `aria-pressed=true`）。
- **场景 2（闲置停用）**：切到别的会话后，`会话A` 于 14:12:29Z `zcode_protocol.session.resident_deactivated`
  （`reason=idle_timeout`，`idleMs=609942`），生命周期 `stopping → unloaded`、`lastError=null`；该会话的 Chromium
  渲染进程随之退出，面板 `GET /status` 不再指向它（回到手动会话）。重启后（13:49Z 起，含上面两个浏览器回合
  与这次停用）CLI 日志 `browser.turn_cleanup.failed` / `browser.session_cleanup.failed` /
  `zcode_protocol.session.release_stage_failed` / `resident_deactivation_failed` / `session.resource_close.failed`
  计数均为 0；同日修复前（11–12 时）对照为 4 / 3 / 3。server 日志无 `[zcode-server:browser]` 告警。
- **场景 3（重新打开）**：14:15:22Z 打开 `会话A`：`resume_completed`、`generation=2`，UI 无
  「Session runtime release failed」，历史完整。
- **场景 4（关闭后重开浏览器）**：同一会话再发「请用浏览器工具打开 https://example.org…」，授权两次
  （14:16:58Z、14:18:31Z），回合 14:18:39Z `turn.completed`、最终文本「Example Domain」；`GET /status` 显示
  该会话新建了 BrowserContext 与 tab（`https://example.org/`，tabId 与停用前不同）。本页面生命周期内该会话
  已自动展开过一次，面板保持收起（第七轮场景 4 的会话内额度）。
- **场景 3 的直达按钮 toggle**：头部按钮点一次 `aria-pressed=true`、再点一次恢复 `false`。
- **场景 6/7（进入会话默认收起）**，同一工作区 `/data/projects` 已有 `web-browser-control` tab：
  手动展开 S1（`会话B`）→ 切到未展开过的 S3（`会话C`）面板收起（`aria-pressed=false`、
  开关「展开侧边面板」）→ 切回 S1 展开 → 切到 `/data/home` 的会话收起 → 再切到 S3 收起。
- **验收报告里「后两轮回合显示已停止」的归因更正**：该会话 12:03:12Z 的回合不是被 turn_cleanup 失败打断的。
  CLI 日志同一毫秒先有 `v4.stop.foreground_execution_inspected`（`runtimeStopKind: "stopped"`）、随后
  `model.sdk.stream.failed reason=cancelled`、`turn.failed status=cancelled`「Turn was cancelled.」；
  server 日志同一时刻（12:03:12.563）有一次 `sendConversationCommandV4`（此前 12:02:21 / 12:03:07 两次与
  权限放行时刻对应）。即回合由一条 stop 命令结束（发起方未核实），turn_cleanup.failed 只是回合收尾时的
  同刻告警。

### 方法与环境限制（第八轮实测，如实说明）

- Playwright MCP 后端不可用（`Chromium distribution 'chrome' is not found`），未安装软件或改配置，改用会话内置浏览器
  访问 `http://127.0.0.1:<宿主端口>`。该页面不出渲染帧（`requestAnimationFrame` 1 秒 0 帧）、定时器被节流到约 1 秒一拍：
  点击与输入用合成事件（`element.click()`、`ClipboardEvent paste`），面板结论以 React 状态属性为准
  （头部按钮 `aria-pressed`、通用开关 `aria-label`）；面板内容的 tab DOM 因不出帧未挂载，未做截图与宽度测量。
- 部署上另有客户端在轮询面板 `GET /status`（手动会话回退），Chromium 在容器重启后 2 秒即被拉起。因此场景 5
  （纯聊天会话的回合结束 / 停用不拉起 Chromium）**未做运行时实测**，只有工程测试覆盖。
- 第七轮场景 4/5/7/9（手动收起后同会话不再弹、面板展开时不抢 Git tab、后台会话活动不弹、手动收起消费额度）
  本轮未重测，相关代码未改动。
- 验证遗留：`会话A` 追加了两条浏览器回合（example.com / example.org）；`会话D`、`会话C`、
  `会话B`、`会话E` 被打开过。未清除浏览器站点存储。
- 观察（非本轮引入，登记）：节流环境下页面未能按期续订会话订阅，server 日志出现订阅后 30 秒的
  `unsubscribeConversationV4`，UI 随后显示「重新连接中… N/10」并自行恢复；回合执行与 CLI 日志不受影响。
  真实前台浏览器未复测。
