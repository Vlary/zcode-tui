# Web standalone workspace 归属统一（server identity 单一 key 形态）

状态：已实现，2026-11-23。修复 Web（standalone server）「新建任务与打开历史会话报 Request workspace is not owned by this CLI / project.session-lineage-invalid」；方向 B：全链路统一为当前 server identity（remote:server:&lt;serverId&gt;:&lt;path&gt;）。前置语义（ownerScope 判定、prepareSession identity 投影）见 `docs/specs/web-standalone-local-host-semantics.md`。

## 1. Feature Summary

| 项目       | 内容                                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 已确认需求 | 新建任务与打开任务（含旧会话恢复）不再报 not owned；历史 serverId 数据迁移到当前 key；防再发断言                                   |
| 根因       | 多入口落出三种 key 形态（path / 旧 serverId identity / 当前 identity），同一路径拉起多个聊天 CLI runtime，CLI 按 identity 校验归属 |
| 修复层     | ①入口补 identity（web-remote 导航、手机 bridge、ACP）②agent service/processManager 归一钩子 ③serverId 稳定守卫 ④一次性数据迁移     |
| 一次性 SQL | `scripts/migrate-workspace-identity.mjs`（node:sqlite；VACUUM INTO 备份 + 单事务迁移 + 断言全部为 0 才算成功）                     |
| 暂不扩展   | SSH/WSL/Docker desktop-attached-remote 的隔离语义（钩子不注入，行为逐字不变）                                                      |

## 2. 根因与形态清单

CLI 持久会话归属按 `session.workspace_id`（= identity）校验（`server-operations.ts` resolvePersistedDirectorySession / validateSessionActivationWorkspace）。standalone server 上曾同时落出：

| 形态                                  | 来源入口                                                                                                                                |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace_key = 路径`，identity NULL | 手机 bridge 导航三分支只回 workspacePath；ACP `session/create` 的 workspaceKey 用 basename；Web 初始 tab readPresentation 不带 identity |
| `remote:server:<旧id>:<path>`         | serverId 曾由 hostname 兜底推导（容器重建漂移：旧id-1、旧id-2、旧id-3、旧id-4 …）                                                       |
| `remote:server:<当前id>:<path>`       | 当前 ZCODE_SERVER_ID 派生（目标形态）                                                                                                   |

同一路径两种 key → `activeClientsByWorkspaceKey` 分裂出第二个 runtime → CLI 回发请求经 routeClientMessage 找不到注册 key → -32602 not owned。

## 3. 修复设计（代码）

1. **入口全部携带 identity**（`buildServerRemoteWorkspaceIdentity({serverId, workspacePath})`，同 node.ts projectWorkspaceIdentity 派生）：
   - `web-remote/index.ts prepareServerProjectWorkspaceNavigation`：draft 兜底 / project 导航（透传 prepareSession 投影）/ 裸 workspaceKey 导航三分支统一返回 identity；serverId 由 entry-http 显式传入（`startWebRemoteControlDeviceRelay({serverId})`），缺省回落 resolveHttpServerId()。
   - `webRemoteControlDeviceManager.toExternalBridge`：local bridge 契约（shared `WebRemoteControlExternalLocalWorkspaceBridge`）新增可选 `workspaceIdentity` 并输出。
     （2026-11-23 修订：bridge 输出改为上游 remote 分支——identity 非空时回 `kind:"remote"` + `remoteSessionId`，local 分支只留无身份兜底；原因见 `docs/specs/2026-11-23-web-remote-bridge-remote-identity-contract.md`。）
   - Web 手机端 `main.tsx initialWorkspaceIdentity` 与 `webRemoteControlTaskRead.ts` 放开 `kind==="remote"` 限制（local bridge 也透传）。
     （2026-11-23 备注：该 local 分支的 `workspaceIdentity` 会被手机侧入站校验 `validation.ts` 的 local schema 当未知键丢弃，实际经 remote 分支生效；类型字段保留未动。）
   - ACP：`serverAcp.ts` 注入 `buildWorkspaceIdentity(cwd)`；`adapters/acp session/create` 的 workspace 带 identity 且 workspaceKey 按「identity 优先、本地回落 basename」。
2. **结构性归一钩子**（防再发 + 兜底）：`createZCodeAgentService` / `ZCodeAgentProcessManager` 新增 `normalizeWorkspaceTarget` options；`createServerHostServices` 在 standalone 装配注入——无 identity 的路径形态一律派生当前 server identity；`remote:server:<旧id>` 且内嵌路径与请求路径一致时改写为当前 serverId；其余 remote 形态（ssh/wsl/docker、路径不自洽）原样透传保持上游隔离不变式。service 内以局部函数 shadow `resolveWorkspaceKey` / `buildWorkspaceRef` / `sessionEventKey`，全部 key 计算、CLI 请求边界与 CLI 回发路由（routeClientMessage）基于归一 target；未注入钩子（desktop）时逐字等价。
   （2026-11-23 修订：① 归一链现为发往 CLI 的 workspace 引用的唯一出口——删除了不经归一的模块级 `buildWorkspaceRef`，`buildSessionCreate/ResumeParams` 显式接收归一链产出的引用；`rememberClientTarget` 与活跃连接登记的 target 也登记归一后的值。② standalone 装配同时注入 `omitRemoteSessionIdForCli: true`，归一链统一去掉 `remoteSessionId`——同一任务从主界面与手机 remote bridge 进入时对 CLI 同形，CLI 的 lineage 校验才会通过；详见 `docs/specs/2026-11-23-web-remote-bridge-remote-identity-contract.md` §3 第 6 点。）
3. **serverId 稳定守卫**（`http.ts assertStableHttpServerIdentity` + `resolveHttpServerIdWithSource`）：hostname 兜底且数据目录已有任务库 → 拒绝启动；数据卷 `<appConfigDir>/server-id` 固化首见值，与当前解析不一致 → 拒绝启动；库内 `remote:server:<旧id>` 残留 → 告警提示迁移。entry-http 启动时调用，拒绝即 exit 1。
4. **可诊断性**：not owned 的 respondError 前打 warn（method、请求 key、该 client 已注册 keys、活跃 runtime keys），docker logs 可直接看到哪两种 key 在打架。

## 4. 一次性数据迁移（scripts/migrate-workspace-identity.mjs）

- 运行前提：**停 server 容器**（运行中 server 持有 WAL、聊天 CLI 内存里是旧 key）；对数据卷执行，绝不碰宿主 ~/.zcode。
- 备份：两库 `VACUUM INTO` 一致性快照到 `<data-dir>/.zcode/backup/`（等价 sqlite3 .backup；容器内无 sqlite3 CLI）。
- tasks-index.sqlite（单事务，PRAGMA foreign_keys=ON）：
  1. `tasks`：identity NULL 的行 `workspace_identity=workspace_key='remote:server:<id>:'||root_path`；
  2. `tasks.meta_json` 补 `$.workspaceIdentity`（摄入链读 meta，缺则回写 NULL 的旧形态）；
  3. `session_creation_commands` / `task_group_admissions` 按 session_id/task_id 关联改成 tasks 新 key；
  4. `task_group_view_node_orders.node_key` 重写为 `[tasks 新 key, taskId]`；
  5. `projects` / `tasks` 的 `host_id` 归一为 `remote:server:<id>`（预检同名校验：未删除项目重名数必须为 0，否则 UNIQUE(host_id,name) 冲突，脚本拒绝迁移）；
  6. `hosts` 删除失引用的旧 remote:server:\* 行（保留 local 与当前 host）。
- cli/db/db.sqlite：`session.workspace_id` NULL → `'remote:server:<id>:'||path`。
- 迁移后断言（任一非 0 即 exit 1）：tasks key 形态 / meta 身份 / admissions / scc / node_orders[0] / 两表 host_id / hosts 残留 / CLI workspace_id NULL 全部为 0；两库 `integrity_check=ok`、`foreign_key_check` 空。
- 实测（<容器名>，2026-11-23）：12 任务全部归一（含旧 id 旧id-1 / 旧id-2 两行）、admissions 9、node_orders 9、scc 8、CLI 8 行回填、断言全 0 PASS。

## 5. 浏览器端残留（部署注意）

迁移后浏览器/手机缓存的旧 key（含旧 serverId 或 path 形态）会被守卫判为异 host；验收前清站点 localStorage，或依赖第 3 条归一钩子对「路径一致」形态的运行时容错。

## 6. 回归测试

- `packages/server/test/httpServerIdentityGuard.test.ts`（新增，engineering 名单）：守卫三分支。
- `packages/server/test/web-remote/webRemoteControlNavigation.e2e.test.ts`：project / draft 兜底 / 裸 workspaceKey 导航断言 bridge 回 server identity（与树上投影同构）。
- `packages/server/test/standaloneServerPrepareSession.test.ts`：语义不变（identity 投影）。

## 7. 迁移回填后暴露的任务导航 fail-closed（2026-11-23 验收第 2 项）

状态：已实现，2026-11-23。

### 问题

刷新 / 首次打开后，在首页任务列表直接点击初始工作区（`/workspace`）以外的工作区的任务，toast
「目标项目当前未连接，无法打开该会话」，会话不打开；绕行方式是先经「选择项目」进入目标项目。

### 根因

- UI 任务导航 `ensureTaskNavigationWorkspace`（`packages/ui/src/app-shell/taskNavigationWorkspace.ts`，
  上游原样）：`activateTabByPath(path, { workspaceIdentity })` 未命中且任务带 identity 时直接
  fail-closed（`remote_attachment_missing`）。上游语义是「远程 workspace 的 identity 不能据此重建
  SSH/WSL/Docker attachment」，对桌面远程仍然正确。
- 迁移把全部任务 identity 回填为 `remote:server:<id>:<path>`（此前 10/12 条为 NULL，走
  `addLocalWorkspaceTab(path)` 分支）；而标签页只有 `/api/server-info` 下发的初始工作区带同构 identity，
  其余工作区没有 tab，于是全部落入 fail-closed。
- 实测补充（内置浏览器，修复前）：同路径已存在**无 identity** 的 tab 时同样不命中——
  `activateTabByPath` 做 identity 精确比较。「选择项目」建立的 tab（`handleSelectProject` →
  `addTab(path)`，无 identity）承接不了带 identity 的任务，与第 3 条 `node.ts` 注释里「tab 以纯路径
  建立，之后点击该任务会被 identity 匹配拒绝」是同一分支；当时只修了 `prepareSession` 返回 identity 的
  新建任务路径。

### 规则（沿用 `docs/specs/web-standalone-local-host-semantics.md` Q5）

identity 的 host 命中 `baseWorkspaceHostIds` ⇒ 属于 base 直连宿主 ⇒ 是 server 的本机身份键，按本地处理。
任务导航据此分级：

| 情形                                                                 | 行为                                                                      |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `activateTabByPath` 精确命中                                         | 原样激活（上游不变）                                                      |
| 未命中，identity 属于 base 直连宿主且内嵌路径 = 任务 `workspacePath` | 补开**带该 identity** 的本地 tab（`addTab(path, { workspaceIdentity })`） |
| 未命中，identity 属于其它 host 或路径不自洽                          | 维持上游 fail-closed（桌面远程 / 异 host）                                |
| 无 identity                                                          | 维持上游 `addLocalWorkspaceTab(path)`                                     |

补开的 tab 必须带 identity：会话视图、任务归属与未读持久化都按 identity scope 解析
（`setActiveTaskId(path, taskId, identity)`、`buildTaskWorkspaceKey`），tab 不带 identity 时即使导航放行，
会话也落在另一个 scope。桌面端不注册 `baseWorkspaceHostIds`，判定恒为 false，行为逐字不变。

实现落点：`ensureTaskNavigationWorkspace` 新增可选入参 `baseWorkspaceHostIds` 与
`addLocalWorkspaceTab(path, workspaceIdentity?)`；两个调用方（`useWorkspaceTaskNavigation.handleSelectTask`、
`WorkspaceShellLayout.handleSelectTaskInChat`）传入 `useRemoteWorkspaceSessionStore` 的
`baseWorkspaceHostIds`。路径自洽比较与 server 归一钩子同一写法（`parseRemoteWorkspaceIdentity` 的
`workspacePath` 直接比较），不手写 identity 格式。

### 已知残留（登记，另行立项）

- 恢复的标签页（`lastWorkspaceSession` 的 `kind:"local"` 条目）与「选择项目」建立的 tab（`handleSelectProject`
  → `addTab(path)`）仍是不带 identity 的路径形态 tab；带 identity 的 tab 在侧栏与移动壳头部沿用 UI 对
  「identity 非空」的既有展示规则（标签「远程项目」）。两者都是身份分裂的展示面，本次不动。
- 同一路径可能并存「无 identity」与「带 identity」两个 tab：`addTab` 按 identity 精确匹配，不会复用无
  identity 的 tab（现状 `/workspace` 即如此——初始 tab 带 identity、恢复的 tab 不带）。给无 identity 的
  tab rekey 需要改上游 `tabStore` 的匹配语义，本次不做。
- 补开 tab 后 `handleSelectTask` 的未读持久化仍按远程分支跳过并打 warn
  （`docs/specs/2026-11-23-web-remote-bridge-remote-identity-contract.md` §5 已登记的上游原样行为）。

### 验收场景

1. 刷新后在首页直接点击其他工作区的任务：无 toast，SPA 内切换（`performance.timeOrigin` 不变），会话历史恢复。
2. 同工作区已开带 identity 的 tab 时点击其任务：精确命中，不新增 tab。
3. 身份不在 `baseWorkspaceHostIds`（桌面远程）或路径不自洽：fail-closed 行为不变。

### 实测记录（2026-11-23，`<容器名>` 重建 server / web / cli 并重启后，内置浏览器 1280×720）

| 步骤                                                               | 结果                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 刷新后在首页直接点 一个旧项目的某条旧任务（`会话D`，`/data/home`） | 无 toast；`performance.timeOrigin` 不变（SPA 内切换）；tabStore 新增并激活 `/data/home#remote:server:<当前id>:/data/home`；会话历史完整恢复（修复前同一点击 toast「目标项目当前未连接」） |
| 首页点 `/data/projects` 的 `会话C`、`会话B`                        | 同上，补开 `/data/projects#remote:server:<当前id>:/data/projects`；`会话B` 是验收遗留的「释放失败错误态」会话，重启后正常打开、无「Session runtime release failed」                       |
| 窄视口 390×844 首页点上述三个工作区的任务                          | 均进入 chat 页并恢复历史                                                                                                                                                                  |
