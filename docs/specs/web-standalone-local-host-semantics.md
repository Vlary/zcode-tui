# Web 直连独立 Server 的本地宿主语义

状态：已实现，2026-11-22。修复 Web（standalone server）直连下新建任务发送提问被拒、会话无法进入的问题；判定收口到装配级 ownerScope，上游「控制端连被控 Host」的远端限制语义保持不变。

## 1. Feature Summary

| 项目          | 内容                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------- |
| 已确认需求    | Web 直连独立 Server：新建任务发送提问必须能进入会话；点击会话必须是 SPA 内部导航                   |
| 能力 / 变更层 | project 服务本地/远端判定；project-storage 断言；server-info 身份下发；UI services 解析            |
| 工作模式      | implemented；先复现（server RPC 日志 + 浏览器实测），再收口判定                                    |
| 主要入口      | `createProjectService.route/prepareSession`、`assertRemoteTaskDirectories`、`useWorkspaceServices` |
| 实施范围      | standalone server（浏览器直连）装配；stdio 桌面/远程 Host、远程路由转发路径不变                    |
| 暂不扩展      | botsService 的 owner 语义、`setWorkspaceProjection` 投影                                           |

## 2. 根因与边界决策

| ID  | 决策                                       | 结论 / 依据                                                                                                                                               |
| --- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | owner 非 `local` 何时套远端限制            | 仅「控制端连被控 Host」装配。生产装配矩阵中 owner≠local 的唯一入口是 `createServerHostServices`（Web 直连）                                               |
| Q2  | `hostId === ownerHostId` 的双重解释        | 需装配背书：`ownerScope.standaloneServer` 为 true 才放行。桌面 source-server 走 stdio Host（owner 恒 local），不会进入 owner≠local 装配，不存在伪装绕过面 |
| Q3  | 判定是否依赖请求 hostId                    | 否。`{缺省, "local"}` 是客户端本机语义；其余 hostId 相等也必须有 ownerScope 背书（`isLocalHostRequest` 单点判定）                                         |
| Q4  | prepareSession 是否返回 workspaceIdentity  | 是。与树上任务投影（`backfillRemoteHostIdentity`）同构，UI 新建 tab 与会话点击的 identity 匹配才成立                                                      |
| Q5  | UI 如何识别「identity 属于 base 直连宿主」 | server-info 下发 `workspaces[0].workspaceIdentity`；UI 提取 hostId 注册为 `baseWorkspaceHostIds`，命中即按本地 base services 解析                         |

## 3. 判定规则（服务端）

`isLocalHostRequest(ownerHostId, requestHostId, ownerScope)`（`project-storage/remote-policy.ts`）为唯一判定点，`route()`、`prepareSession` 的 `remoteOwner`、`assertRemoteProjectRoots` / `assertRemoteTaskDirectories` 三处共用：

1. `requestHostId` 缺省或 `"local"` → 本地（任何装配）。
2. owner 为 `local`/缺省 → 其余 hostId 一律路由远程（保持上游语义）。
3. owner 非 `local` 且 `requestHostId === ownerHostId` → 仅当 `ownerScope.standaloneServer` 为 true 视为本地；否则仍是远程。

装配注入：

- `createServerHostServices` 传 `projectOwnerScope: { standaloneServer: true }` 与 `projectWorkspaceIdentity`（`buildServerRemoteWorkspaceIdentity`）。
- `TaskIndexRepo` / `ProjectRepository` 透传 ownerScope，首发落库（`reserveCreatedTask`）不再被 `remote-project-required` 误拒。

## 4. 判定规则（UI）

- `resolveWorkspaceServiceIsRemoteTarget`：identity 的 hostId 命中 `baseWorkspaceHostIds` 时按本地执行（显式 `remoteSessionId` 优先保持远程）。
- `remoteWorkspaceSessionStore.baseWorkspaceHostIds` 由 `Root.baseWorkspaceHostId` 注册；`packages/web` 入口从 `/api/server-info` 的 `workspaces[0].workspaceIdentity` 提取（`remoteHostIdFromWorkspaceIdentity`）。
- 桌面端不注册 base host：SSH/WSL/Source 远程 workspace 维持 remote-waiting fail-closed。

## 5. 验收场景

1. Web 直连新建任务（无 projectId 草稿）：`prepareSession` 放行并返回 workspacePath + workspaceIdentity；composer 可用（无「设备未连接」横幅）。
2. 点击树上会话：`activateTabByPath` 按 identity 命中 tab，SPA 内部切换，无 document 重建、无 `automations.runs.openSessionFailed` toast。
   - 前提（2026-11-23 补注）：本条只在「目标工作区已有带同构 identity 的 tab」时成立；刷新后直接点击其他工作区
     的任务此前会被 fail-closed 拒绝，修复见 `docs/specs/2026-11-23-workspace-identity-unification.md` §7。
3. 上游语义保留：owner≠local 且无 ownerScope 的服务，无 projectId 的 prepareSession 仍抛 `project.remote-project-required`；远端断言（单 root、root 不可变）不变。
4. route 转发远程 host（`resolveHost`）路径行为不变。
5. 本机 server host 下新建任务（2026-11-28 补注，`startNewTaskFromActiveWorkspace`）。共用判据
   `isLocalServerHostTarget`：hostId 非 local 且命中 `baseWorkspaceHostIds`。分两种活动 tab：
   - **活动 tab 带 server 身份**（workspaceIdentity 为 `remote:server:<id>:<path>`）：
     - 项目任务：软删除复验与当前本地 host（server 自己的 `remote:server:<id>`——项目记录的
       hostId 由仓储按 owner 盖章为同一值，非 `"local"`）比较后继承 projectId；
       `prepareSession({projectId, hostId})` 放行并返回 workspaceIdentity，走本地 `addTab`，
       不再被当成远程主机去 `connectHost`（原报 `remote-project.controller-only`）。
     - 未归类任务 / 草稿态（无活动任务）：放行，不报 `project.remote-project-required`。
     - 项目已软删除：projectId 被清空，回落为未归类草稿，不报 `project.remote-project-required`。
     - base host 未注册：判据退化为 false，保持原有远程路径（退化行为）。
   - **活动 tab 不带身份**（来源：页面刷新后恢复的标签页——恢复路径对 `kind:"local"` 条目只还原
     `workspacePath`，见 `packages/ui/src/root/remoteWorkspaceSessionPersistence.ts`；以及经
     `handleSelectProject` 建立的 tab。初始 tab 在 `/api/server-info` 成功时带身份，不属于此类）：
     hostId 为空，不会报错；Web 直连下 `prepareSession` 仍会给目标投影 server 身份
     （`standaloneServerPrepareSession.test.ts`），新开的 tab 带身份。此时**待发送草稿**的存储键
     取 `baseWorkspaceHostIds` 里唯一的主机（`resolvePendingDraftScopeHostId`），与会话页一致。
   - **待发送草稿语义**（两种 tab 相同，与桌面本地一致）：每个待发送草稿对应一个独立草稿目录——
     首次新建 `reuseDraft: false`；上一条草稿尚未发送时再次新建复用同一条（`reuseDraft: true`）；
     发送后待发送记录被清除，下一次新建拿到新草稿。草稿的分配、绑定、提交、清除必须使用同一个
     存储键（scope 的 hostId 带 server 主机名 `remote:server:<id>`，与会话页按完整
     workspaceIdentity 算出的键一致；分配端写成 `"local"` 会导致记录永不释放、`reuseDraft`
     恒为 false）。
   - **未归类草稿可发送、可预热**（2026-11-28 补注，`SessionPane` 的 `draftProjectReady`）：上游以
     `isRemoteWorkspaceIdentity(workspaceIdentity)` 判定「远程 workspace 的草稿必须先选项目才允许发送
     与预热」，否则冷恢复期间会反复发出缺 projectId 的创建。Web 直连下未归类草稿的 workspaceIdentity
     同样是 `remote:server:<id>:<path>`，会被这条前置一直挡住，表现为键入后发送按钮始终禁用（带项目
     的草稿与已有任务不受影响）。判定追加 `isBaseWorkspaceHostIdentity` 豁免：命中 base host 即等同
     于本地未归类。base host 未注册（真·远程 workspace、`/api/server-info` 失败的降级会话）时语义
     不变。服务端对无 projectId 的首发本就放行（`standaloneServerPrepareSession.test.ts`）。
   - **缺模型横幅用本地措辞**（2026-11-28 补注，`SessionPane` 的 `modelConfigTarget`）：同一判据，命中
     base host 时不再写成「远程设备」。仅文案，配置/升级按钮不变。其余「身份即远程」判定（插件 UI、
     扩展槽位、预装工具、电脑使用等）在 Web 直连下经逐点评估为空操作或不可达（另受 `pluginSandbox`
     等条件约束），豁免反而会放出点进去只会报「不支持」的入口，保持不动。
   - **已知残留（2026-11-28 登记）**：
     1. `/api/server-info` 失败时 `baseWorkspaceHostIds` 为空，待发送草稿分配端取不到唯一
        base 主机，存储键退化为 `"local"`，与投影出 server 身份的会话页键不一致。远控路由在
        进入这段代码之前已 return，不属于此情形；桌面本地不受影响（本就应为 `"local"`）。
     2. **不带身份的活动 tab 上项目归属不继承**：活动任务属于某个项目（或草稿已选项目）时点
        新建任务，继承判定拿任务的完整身份与目标（裸路径）比较不命中，`projectId` 为空，新任务
        落到未归类草稿目录而不是项目里。不报错、不丢数据；带身份的 tab 不受影响。
     3. 修复前写在 `"local"` 键下的旧待发送记录不再被新建路径读取（仅 `/api/server-info`
        失败的降级会话会读），成为无害残留；此前每次新建在服务端留下的空 `draft-<uuid>`
        目录没有任何代码枚举或索引，同为无害残留。
     4. **草稿预热进程不回收**（既有缺口，非豁免引入）：进入草稿页即触发 agent 预热；Web 直连下
        standalone 装配恒不共享 runtime，带身份的工作区各有独立 agent 进程（含 MCP 子进程），chat
        泳道没有空闲回收，`deleteSession` 只释放会话运行时、不退出进程。待发送草稿按浏览器本地存储
        复用同一目录，通常每个浏览器一个；清存储或换浏览器后旧进程成为孤儿，直到 server 重启。带项目
        的草稿同样如此，未归类草稿的豁免只是把触发面扩大到它。

回归测试：`packages/server/test/standaloneServerPrepareSession.test.ts`（engineering 名单）；
浏览器实测记录见修复提交说明。

第 5 节的验证方式（2026-11-28）：仓库内没有针对 `startNewTaskFromActiveWorkspace` 的自动化
测试（UI 单测已退役）。修复时用一次性最小 harness（jsdom 渲染该 hook、mock `projectService`）
跑过项目任务 / 未归类任务 / 草稿态 / base host 未注册退化 / 项目 hostId 等于 server host
且未删除时保留 projectId / 项目已软删除时清空 / 连续两次新建的草稿复用与发送后清除 / 不带身份
的活动 tab（含预置旧 `"local"` 记录、base 主机多于一个）/ 桌面本地对照，共 16 个场景；该
harness 不在仓库内，不是可重复的回归资产。浏览器端到端验收（部署后执行，结果见修复提交说明）：
Web 直连下点顶部「新建任务」（带身份与不带身份的 tab、桌面与手机视口）不再报错并进入新任务；
首次新建未归类任务发送 → 再次新建，确认 `reuseDraft` 先 false 后 true、服务端草稿目录不再
逐次累积、会话页发送后待发送记录被清除。
