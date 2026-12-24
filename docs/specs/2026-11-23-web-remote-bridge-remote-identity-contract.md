# Web 远控 bridge 身份契约对齐上游 remote 分支（手机点任务 SPA 内切换）

状态：已实现，2026-11-23。修复手机远控页「同一项目内点击任务列表触发整页重载（闪『已配对，正在加载工作区』）」。本 spec 修订 `docs/specs/2026-11-23-workspace-identity-unification.md` 第 3 条中「手机 local bridge 契约新增可选 workspaceIdentity」的表述：bridge 输出形态改为上游 remote 分支，local 分支只保留无身份兜底。

## 1. Feature Summary

| 项目       | 内容                                                                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 已确认需求 | 手机路径点击任务列表为 SPA 内部切换；同一项目内连点两个任务不重建 bridge                                                                                                                               |
| 根因       | server 恒回 `kind:"local"` bridge；上游手机页面只在 `kind:"remote"` 时把 identity 交给 Root 并注册 remote session，Root tab 键（路径）≠ 任务列表键（投影 identity）→ cross-workspace → switchWorkspace |
| 修复层     | 被控端 server（`web-remote/index.ts`、`webRemoteControlDeviceManager.ts`）+ server 侧 services 的归一链（§3 第 6 点）；手机端判定代码与 CLI 均为上游原样，不动                                         |
| 生效范围   | 自托管 `/remote/v4` 与官方云手机页都只消费 bridge 契约，修复落在被控端 server，页面无需变更。官方云页面的行为依据是上游 v3.17.2 源码（`sync/v317`）与官方版本号一致这一推断，线上页面未单独核实        |
| 暂不扩展   | 跨项目点任务仍重建 bridge（上游设计，预期）；`useWorkspaceTaskNavigation` 的未读持久化跳过逻辑（上游原样，见 §5）                                                                                      |

## 2. 根因证据

1. 上游手机入口只在 remote 分支取身份：`git show sync/v317:packages/web/src/main.tsx` 为
   `initialWorkspaceIdentity={bridge.kind === "remote" ? bridge.workspaceIdentity : undefined}`；
   会话注册同样以 `bridge.kind !== "remote"` 直接返回（`packages/web/src/web-remote-control/app/webRemoteControlWorkspaceBridgeSession.ts:91`）。
2. server `toExternalBridge` 恒回 `kind:"local"`（修复前 `webRemoteControlDeviceManager.ts:475-494`）。
3. 提交 e6fb81ab 曾给 local bridge 附带 `workspaceIdentity` 并让自托管页面读取，但
   `packages/shared/src/validation.ts:135-144` 的 local 分支 schema 无该字段，手机侧入站校验
   `parseWebRemoteControlAppPayload`（`packages/web/src/web-remote-control/adapters/webRemoteControlTransport.ts:459`）
   会把它当未知键丢弃；上游手机入口（见第 1 条）更是不读 local 分支的 identity。
4. Root tab 无身份时 `activeWorkspaceIdentity` 为空，`openWebRemoteControlTask` 以路径为活动键
   （`packages/ui/src/hooks/useWebRemoteControlTaskOpen.ts:53-58`），与任务投影键
   `remote:server:<id>:<path>` 不等 → `isCrossWorkspace` → `switcher.switchWorkspace` 整页重建。
5. bootstrap 首开（手机打开 `/remote/v4`，open 请求不带 `taskHostId`）取 server 工作区列表，该列表原无 identity，
   因此即便任务导航已带身份，首开后的 Root tab 仍无身份。

## 3. 设计（代码）

1. **bridge 输出对齐上游 remote 契约**（`toExternalBridge`）：`workspaceIdentity` 非空时返回
   `kind:"remote"` + `workspaceIdentity` + `remoteSessionId = "web-remote:" + workspaceKey`；
   identity 为空（单测注入的无身份 workspace）保留 `kind:"local"` 兜底。
   - `remoteSessionId` 是 server 进程内按 workspaceKey 稳定派生的会话键，只用于手机端 remote session store 的注册与身份绑定，不持久化、不下发为连接凭据。
   - 手机端旧注册的 dispose 按 services 引用判等（`webRemoteControlWorkspaceBridgeSession.ts:104-114`），同一 workspaceKey 换代时不会误清新 services。
   - 校验走既有 remote 分支 schema（`validation.ts:145-158`：identity 与 remoteSessionId 必填，capabilities 可省略），不改 shared。
2. **server 工作区补 identity**（`resolveWebRemoteControlWorkspaces(env, serverId?)`）：
   `workspaceIdentity = buildServerRemoteWorkspaceIdentity({ serverId, workspacePath })`，serverId 与
   `http.ts resolveHttpServerId` 同源（`startWebRemoteControlDeviceRelay` 已解析的 `navigationServerId` 显式传入），
   与 `http.ts resolveServerWorkspaces` 下发的 identity 一致。`kind` 维持 `"local"`：手机端
   `isWebRemoteControlBridgeableWorkspaceTarget` 对列表项 `kind:"remote"` 要求 `remoteSessionId`。
3. **workspace 列表中的 currentBridge 补入项**维持 `kind:"local"` + identity，恢复链路按键匹配不变
   （`webRemoteControlBridgeRecovery.ts:23-60`）。
4. **导航 identity 回填**：project / draft 兜底 / 裸 workspaceKey 三分支已由 e6fb81ab 统一回填；任务分支保持
   「树上投影键优先、无 identity 回退路径键」。
5. **可诊断性**：`attaching workspace bridge` 与 bridge failed 日志补 `workspaceKey` / `hasTaskHostId`，
   真机连点任务时据此判断是否发生了任务导航重建。
6. **server→CLI 的 workspace 引用一致性不变量**（remote 分支的必要配套，落在
   `packages/services/src/zcode-agent/zcodeAgentService.ts` 与 `node.ts` 的 standalone 装配）：

   > 同一个任务，无论从主界面还是手机 remote bridge 进入，server 发给 CLI 的 workspace 引用必须一致，
   > CLI 的 lineage 校验必须通过。
   - **问题**：remote 分支让手机端把派生的 `remoteSessionId` 带进 workspace 级 RPC，主界面请求不带；
     `zcodeAgentService.buildWorkspaceRef` 原样写进发给 CLI 的 workspace 引用，而 CLI 对已激活会话与在途
     启动逐字段比较归属、含 `remoteSessionId`（`session-lifecycle/controller.ts:61` 每次都会调
     `validateSessionActivationWorkspace`，`server-operations.ts:1749-1756`；在途期 `controller.ts:221-237`）。
     同一会话被两个入口先后打开即报 `project.session-lineage-invalid`。上游桌面 remote bridge 不受影响：
     主界面与手机共用同一个远程连接 id，本就一致。
   - **机制**（选「剥离」而非「两端派生同一 id」：standalone server 没有远程 attachment，主界面不带该字段，
     派生同一 id 反而要给主界面凭空加值）：standalone 装配注入 `omitRemoteSessionIdForCli: true`，归一链
     `normalizeTarget` 统一去掉 `remoteSessionId`。归一链是发往 CLI 的 workspace 引用的**唯一**出口：
     - 删除了不经归一的模块级 `buildWorkspaceRef`；`buildSessionCreate/ResumeParams` 改为显式接收归一链
       产出的引用（首发与兼容重试共用同一个归一 target）；
     - `rememberClientTarget` 与活跃连接登记（`activeClientsByWorkspaceKey` 的 6 处写入）的 target 均登记
       归一后的值——后者是必要的：`topicResourceExecutor/Validator` 用活跃连接登记值组装入参，登记值若带
       `remoteSessionId`，server 会把该工作区当成远程 attachment 走 relay 分支，而手机通道不登记路由
       （`setupChannelServerOverSocket` 只对 `desktop-continuous` 通道 `attach`），最终报
       `Topic resource source peer unavailable`。
   - CLI 侧 lineage 校验不放宽；桌面装配不注入该开关，行为逐字不变。

## 4. 状态所有者与事件顺序

```mermaid
sequenceDiagram
  autonumber
  participant M as 手机页面(上游原样)
  participant S as server DeviceManager
  participant R as Root(tabStore + remote session store)
  M->>S: bootstrap-request
  S-->>M: workspaces[0]{workspacePath, workspaceIdentity, kind:"local"}
  M->>S: workspace-bridge-open(workspaceKey = identity)
  S-->>M: bridge{kind:"remote", workspaceIdentity, remoteSessionId}
  M->>R: registerRemoteWorkspaceSession + bindRemoteWorkspaceIdentity
  M->>R: Root(initialWorkspaceIdentity = identity) → tab 键 = identity
  M->>R: 点击任务(键 = 树上投影 identity)
  R->>R: isCrossWorkspace = false → ensureTaskNavigationWorkspace 命中身份 tab
  R->>R: setActiveTaskId → mobile.navigateToChat()
  Note over M,S: 不发 workspace-bridge-open，bridge 不重建
```

| 状态                       | 所有者                                                          | 生命周期                                             |
| -------------------------- | --------------------------------------------------------------- | ---------------------------------------------------- |
| workspaceIdentity          | 持库 server（任务库 host）                                      | 持久、跨重启稳定                                     |
| remoteSessionId            | server 派生、手机端注册                                         | 手机页面进程内，不持久化                             |
| bridge services            | 手机端 remote session store                                     | 随 bridge 换代，按引用判等                           |
| 发往 CLI 的 workspace 引用 | agent service 归一链（`normalizeTarget` / `buildWorkspaceRef`） | server 进程内；standalone 下恒不带 `remoteSessionId` |

跨入口（主界面 ↔ 手机 remote bridge）打开同一任务时的顺序：

```mermaid
sequenceDiagram
  autonumber
  participant D as 主界面请求（不带 remoteSessionId）
  participant M as 手机请求（带 remoteSessionId）
  participant A as agent service 归一链
  participant C as CLI（lineage 校验，上游原样）
  D->>A: ensureSessionReady {workspacePath, workspaceIdentity}
  A->>C: workspace{workspacePath, workspaceIdentity, workspaceKey}
  C->>C: 激活会话，登记归属
  M->>A: ensureSessionReady {同上, remoteSessionId: "web-remote:…"}
  A->>A: normalizeTarget 去掉 remoteSessionId
  A->>C: workspace{与前一次逐字段相同}
  C->>C: validateSessionActivationWorkspace 通过
  Note over A,C: 反向顺序（手机先、主界面后）同理；同形态重复打开同理
```

## 5. 已知副作用（读码推断，未运行验证）

tab 带身份后 `handleSelectTask` 的 `isRemoteWorkspace` 为真而 tab 自身 `remoteSessionId` 可能未回填，会跳过其中的
未读持久化并打一条 warn（`packages/ui/src/app-shell/useWorkspaceTaskNavigation.ts:146-174`）。远控未读本就由
`switcher.markTaskRead` 负责（`useWebRemoteControlTaskOpen.ts:62-79`），功能不受影响；该文件为上游原样代码，不改。

路径形态的 `workspace-bridge-open`（`workspaceKey` 是路径且不带 `taskHostId`）不再直接命中 server 工作区：
server 工作区列表项的键已是 identity，`buildWorkspaceBridge` 的键匹配保持原样未放宽，路径键落入「仅
workspaceKey」分支——命中本 Host 项目 primary root 时按项目导航成功，否则回 `project.not-found`。核对过的真实
手机路径都用列表项键或任务投影键（identity）：首页工作区行、恢复链路、文件面板的项目目录切换、任务导航
（带 `taskHostId`），均不受影响；受影响的只有手工 e2e 脚本 `apps/zcode-cli/web-remote-e2e.mjs` 的 R7，
已同步为按列表项键 open 并断言 remote 分支（该脚本需先构建 server dist，本次未运行，仅 `node --check`）。

**未验证项（如实登记，勿当作已修）**：

- **remote-ready 路径下的 UI 行为**：remote 分支使手机页面 Root 的 tab 解析为 `remote-ready`
  （`isRemoteTarget=true`，`remoteSessionId` 为派生值），这是上游桌面+手机 remote bridge 的既有路径，但
  派生值不是真实远程连接。未做浏览器验收（需重建 web 与 server、接 relay、在手机页面操作）。读码可给出的
  范围：`git/project/file/setting` 等 service 的实现不读取 `remoteSessionId`（仅 agent service 与
  conversation-share 读取）；`conversationShareService.ts:236` 的发布幂等 key 含 `remoteSessionId`，
  主界面与手机对同一会话发布分享时 key 不同，其影响未验证。
- `zcodeTaskServiceAdapter.ts:254` 含 `remoteSessionId` 的缓存 key：读码结论为仅 Bot 接入的连接 scope
  （`botAgent`，调用点全在 bot 方法）使用，主界面与手机的 UI 请求不经过；未运行验证。
- 真机回归（见 §6）未在本次运行；探针用的 CLI 是真实协议 server + 测试 fake runtime app，不是打包 CLI。

## 6. 回归测试

- `packages/server/test/web-remote/webRemoteControlNavigation.e2e.test.ts`：任务/项目/裸键/draft/恢复形态键/
  fileTreeTaskId 导航断言 remote 分支；同一 workspaceKey 连续两次 open（一次带 taskId+taskHostId）均成功且
  `workspaceKey` 等于任务投影键；bootstrap `workspaces[0].workspaceIdentity` 与任务投影键同 host。
- `packages/server/test/web-remote/webRemoteControlDevice.e2e.test.ts`：带身份的注入 workspace → bootstrap 列表带
  identity、bridge 为 remote 分支；无身份 workspace 保留 local 兜底；`resolveWebRemoteControlWorkspaces` 的
  identity 派生。
- `apps/zcode-cli/web-remote-e2e.mjs`（手工，未在本次运行）：R6/R7 对齐新契约。
- 真机（未在本次运行）：同一项目内连点两个任务，容器日志不应新增 `attaching workspace bridge`（该日志已带
  `workspaceKey` / `hasTaskHostId` 便于判读）；另覆盖跨项目点任务（预期重建）、新建任务、返回/前进、切后台
  恢复、断线重连。

### 跨入口不变量的运行验证（2026-11-23，容器内临时探针，未入库）

按 AGENTS.md 不新增 App 业务单测，探针以临时文件运行后删除；被测代码均为真实实现：真实 `createZCodeAgentService`
/ `createServerHostServices`（standalone 装配）、真实 `ZCodeAgentProcessManager`、真实 stdio 传输，子进程为
「真实 CLI 协议 server（`ZCodeProtocolAgentServer`，lineage 校验为真实代码）+ 测试 fake runtime app」，并记录
CLI 收到的每个请求。

| 探针                                                                                                             | 结果                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A：手工装配（归一选项与 standalone 注入一致），同一会话先主界面后手机；另一会话先手机后主界面；同形态重复        | 6 次 `session/lifecycle/ensureReady` 全部 `ok`；CLI 收到的 workspace 引用只有 1 种形态、不含 `remoteSessionId`；无 lineage 错误                                  |
| A 的变异对照：关闭 `omitRemoteSessionIdForCli`                                                                   | 先主界面后手机、先手机后主界面均报 `project.session-lineage-invalid`（`validateSessionActivationWorkspace`，`server-operations.ts:1756`）；CLI 收到 2 种引用形态 |
| B：真实 `createServerHostServices` 装配（含与 `entry-http.ts:88` 一致的 topic resource relay channel），只读路径 | desktop / mobile / desktop 三次请求到 CLI 的引用完全相同；每次之后由 CLI 发起 `topic/resource/read`，三次均走本地分支                                            |
| B 的变异对照：活跃连接登记回退为原始 `params`                                                                    | 手机入口之后那次 `topic/resource/read` 报 `Topic resource source peer unavailable`（relay 分支）                                                                 |
| B 的变异对照：`node.ts` 注入改为 `false`                                                                         | mobile 请求到 CLI 时带 `remoteSessionId:"web-remote:…"`                                                                                                          |

即：remote 分支若不带 §3 第 6 点的归一，跨入口打开同一任务必坏；带归一后两端对 CLI 同形，CLI 校验在两种
顺序与重复打开下都通过。
