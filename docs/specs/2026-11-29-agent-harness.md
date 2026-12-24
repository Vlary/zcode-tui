# Agent Harness：在 Web 端把任务交给外部 agent 执行

状态：已实现，2026-11-29（阶段 0–4）。同一项目里的每个任务可以各自选择由 ZCode 本体执行，或交给一个外部 agent harness（Claude Code / Gemini CLI / Codex / OpenCode 等实现了 ACP 的程序）。本 spec 记录落地的架构、契约与已知限制。四个目标 harness 都做过协议握手探测（见 §7），其中无需登录的 OpenCode 经完整运行时验证了对话、权限与停止；需要各工具账号登录的完整联调不在本次范围内。

## 1. Feature Summary

| 项目       | 内容                                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 已确认需求 | (1) 完善 ZCode 作为 agent 被别的 ACP 客户端接入；(2) 让 ZCode 去连接别的 agent harness。范围：会话级混用、四个目标 harness、**只做 Web**、**本期不联调真实 harness**（协议映射用仓库内的回声 agent 验证） |
| 落地形态   | host 进程内的 Harness 运行时 + 服务层路由层（会话属于 harness 时交给运行时，否则原样透传）；界面只讲 ZCode Protocol v4，对外协议不变                                                                      |
| 命名约定   | 代码与界面统一叫 **Agent Harness**。不叫「ACP」（已指 agent 侧端点）或「external agent」（已指导入功能）                                                                                                  |
| 何时固定   | 草稿阶段可选，会话创建后固定（中途换后端要迁移历史与运行态，不做）                                                                                                                                        |
| 暂不扩展   | 登录后的完整对话联调（需要各工具的账号）、认证交互流程（ACP `authenticate`）、stdio 宿主（`zcode acp` 命令）下在有凭据的环境验证模型绑定、分享链路对 harness 会话的适配                                   |

## 2. 架构

```
Web UI ──(ZCode Protocol v4，不变)──> 连接作用域(上游) ──> 任务索引同步(外层，透传) ──> Harness 路由层(Proxy)
                                                                                        ├─ 非 harness 会话 → 原 ZCode agent 服务
                                                                                        └─ harness 会话    → Harness 运行时 ──(ACP/NDJSON)──> 外部 harness 子进程
```

| 层                             | 位置                                                                            | 要点                                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| agent 侧桥（ZCode 作为 agent） | `apps/zcode-cli/packages/adapters/src/acp/`、`packages/server/src/acp/`         | `/ws/acp` 端点；桥自己拉起的 app-server 需要三样东西才能对话：账户模型配置同步、凭据头解析、host 的 agent spawn 环境（三个方法都列在 `http.ts` 的 host-only 清单里，不暴露给 RPC 客户端）      |
| 运行时核心                     | `packages/server/src/agent-harness/`                                            | `acpConnection`（spawn、进程组、补杀）、`sessionProjection*`（ACP 事件 → V4 增量）、`commandHandler`（V4 命令 → ACP）、`sessionStore`（JSONL 持久化，目录 0700 / 文件 0600）、`harnessRuntime` |
| 路由层                         | `harnessRoutingFacade.ts`、`harnessRoutingMethods.ts`、`harnessFrameEmitter.ts` | Proxy 包装 `IZCodeAgentService`，接口方法穷举分类（route/pass）；订阅帧并入连接作用域；快照帧裁成尾窗并按 1 MiB 上限分片；对账时剔除 harness 会话                                              |
| 生产装配                       | `harnessConfig.ts`、`harnessRuntimePool.ts`、`harnessHostAssembly.ts`           | 配置文件存在才装配路由层；按工作区懒建运行时实例（上限 64）；增删改热生效                                                                                                                      |
| 任务索引                       | `harnessTaskIndex.ts`、`harnessTaskRow.ts`                                      | 会话创建/标题/状态/删除同步进任务索引并广播；标题回退取首条用户输入                                                                                                                            |
| 管理接口                       | `harnessAdmin*.ts`                                                              | 查看（脱敏）、增改、删除、测试连接；空闲回收 `harnessIdleReclaimer.ts`                                                                                                                         |
| Web 界面                       | `packages/ui/src/v4/composer/`、`packages/ui/src/settings/`                     | 「智能体」切换器、harness 草稿独立首发、会话页入口降级、设置页分区                                                                                                                             |

## 3. 会话生命周期与协议映射

- **对外会话 ID 由 ZCode 生成**（`sess_<uuid>`）；harness 返回的 ACP sessionId 只作内部字段（不同 harness 进程可能返回相同 ID）。
- **创建**：`createSession` 的 `config.harness = { id }`（additive 字段）表示交给 harness；可带 `firstInput.text`，此时创建后立即发起 `session/prompt`，应答 `result.input.inputId` 等于信封的 `commandId`。未装配路由层时该字段被 schema 剥离、会话静默改由 ZCode 执行——界面在服务端未配置任何 harness 时不提供切换器。
- **权威状态**：每个会话持有一份 V4 `ConversationSnapshot`，ACP 的 `session/update` 归约成 `ConversationDelta` 后提交，与界面共用同一个 reducer（`applyConversationDelta`）。
- **权限与提问**：`session/request_permission` → `pendingInteractions` 的权限卡片；`elicitation/create` → 提问卡片；应答经 `resolveInteraction` 回到 harness。
- **停止**：`stop` → `session/cancel`，回合以 `cancelled` 收尾。
- **失败**：harness 进程退出或 prompt 报错 → 回合进入 `error`，`control.lastError` 带原因。
- **可用性**：harness 会话的 `availability` 在任何相位都声明不支持 fork、压缩、模型切换、队列编辑、目标暂停/恢复与文件撤销（`HARNESS_UNSUPPORTED_AVAILABILITY`）；未实现的命令回 `fault.command.notImplemented`。
- **工具显示名**：以 harness 给的最新 `title` 为准（真实 harness 首次 `tool_call` 的 title 常是工具类别如 `bash`，随后的 `tool_call_update` 会改成命令文本）；更新不带 `title` 时保留原显示名，不回落成调用 ID。
- **会话选项**：`config_option_update`（全量目录）→ 归一化（type 限 select/boolean、字段截断、选项封顶 64/值封顶 200、currentValue 限标量）后写入快照 `config.harness.options`；category=model 的当前值同步 `config.model`。`current_mode_update` → `config.mode`，并同步 `modes.currentModeId` 与 category=mode 选项的 currentValue（内容未变不提交）。新增命令 `setHarnessConfigOption { configId, value }`（CAS）→ `session/set_config_option`：configId 不在快照目录 → harnessUnsupported；值不合法 → executionFailed；成功以响应的全量目录为准（不依赖 harness 通知），category=mode 时本地 `setMode` 兜底。目录与模式的写入路径与「斜杠命令目录」一致（建会话 / load / 通知 / 设置响应）。
- **斜杠命令目录**：`available_commands_update` → 归一化（name 去前导 `/`、字段截断 name 128 / description 512 / inputHint 256、同名去重保留首个、条数封顶 200；name 含控制字符（`\p{Cc}`）、格式字符（`\p{Cf}`：软连字符/零宽空格/词连接符等）、双向控制（U+202E）或任何空白即整条丢弃，description 与 inputHint 里的这类字符替换为空格）后写入快照 `config.harness.commands`，随 delta 持久化与回放；内容不变的重发不提交（Claude Code 在每条消息开始时重发同一目录，OpenCode 只在建会话后推一次）。建会话响应后、元数据落盘完成前到达的 `session/update` 会在会话记录里排队（上限 200 条），落盘后按序回放——否则只推一次的 harness 的命令目录会丢。UI 的 `/` 面板据此展示（同名 `plan` 不过滤——它是外部 agent 自己的命令），选中插入 `/名字`，发送时以文本原样交给 harness 解释。
- **模型名**：会话创建、恢复会话以及 harness 发来模型类配置变更（`config_option_update`）时，把 configOptions 里 `category=model` 的当前值写进快照 `config.model`（回复行上也带）；`provider` 保持占位 `"harness"`。ACP 的 `usage_update` 只带已用/窗口大小，映射到 `usage.contextWindow`，`cumulative` 恒为 0。
- **认证与未登录**：不凭握手里列出的认证方式判定「需要认证」——真实的 Gemini CLI、Codex、OpenCode 不论是否登录都会列出。是否可用以真实请求为准：未登录时 Gemini CLI 与 Codex 在 `session/new` 就以 JSON-RPC 错误拒绝（创建会话失败，原因码 `fault.harness.sessionNewFailed`，message 取 harness 原话）；Claude Code 是创建成功、首次 `session/prompt` 才拒绝（回合进入 `error`，`lastError` 为 harness 原话）。登录需在 server 所在环境完成（各工具把凭据存在自己的 HOME 下）。
- **握手超时**：`initialize` 给 2 分钟——`command` 可以是 `npx -y <包名>`，首次启动要联网下载（实测 20–46 秒）；进程自己退出时在途请求立即失败，不受这个超时影响。
- **关闭连接**：配置变更（`reload`）与停机都会连「正在初始化」的连接一起关；关闭按 harness 记代次，只作废该 harness 在初始化期间被关闭的连接（并发等待同一初始化的命令拿到同样的失败）。只改展示名不关进程。初始化期间被关闭的创建请求以 `fault.command.harnessSessionGone` 失败，文案是「配置在连接期间发生了变更，请重试」。
- **删除任务时对 harness 的通知**（ACP 1.9，2026-11-29 第四批）：握手后记录 `agentCapabilities.sessionCapabilities` 是否声明了 `delete`（值为对象才算声明；响应缺少、`null` 或形状不对一律视为未声明——真实 harness 里 OpenCode 就不声明 `delete`），**未声明的方法绝不调用**。删除任务：取消在途回合之后、删本地文件之前发 `session/delete`（5 秒超时，best effort——任何失败只记日志，本地删除照常完成、ACK 照常 accepted）；连接已亡或未声明时跳过，**绝不为了发通知而重连**——重连要拉起 harness 进程，比通知本身更重且违背删除的即时性，会话文件反正马上被本地删除。界面上的触发入口：任务行菜单没有单任务删除，删除走「归档 → 删除所有归档任务」（批量，经任务索引发 `deleteSession`）；该路径由单元与端到端用例覆盖，现网未做实证（批量删除会动到真实归档任务）。关闭路径「不发 close」已在现网实证（删除 harness 配置后 harness 侧记录里没有关闭行）。
- **关闭连接前不发 `session/close`**（2026-11-29 第四批修订）：曾实现「关闭连接前对活跃会话发 close」，实测后撤下。Claude Code 适配器在 `session/close` 之后再 `session/load`（同一 sessionId）报 `Resource not found`（JSON-RPC `-32002`），协议对 close 的描述也不保证之后可加载（OpenCode 则可以）。本项目所有关闭连接的路径——空闲回收、harness 配置变更/删除、server 退出——都是「会话保留、之后靠重连 + `session/load` 恢复」的场景，close 会把 Claude Code 的全部会话变成「无法恢复，请新建任务」；当前产品也没有「显式结束会话且不保留」的操作，close 没有安全的调用点（探测脚本 `.cache/deploy/verify/close-load-probe.mjs`；守护测试在 `commandHandler.test.ts` 断言关闭路径不发 close）。
- **冷加载**：从 JSONL 重放后内存里的模型名取自快照 `config.model`；只有旧文件（快照里仍是占位值）才用 meta 里的创建时模型补写一次，之后不再写盘。
- **重启后**：会话从 JSONL 回放；继续发送时经 `session/load` 让 harness 恢复（harness 需声明 `loadSession`，恢复不了时以 `fault.command.sessionRestoreFailed` 提示「会话无法恢复，请新建任务」——这类失败重试无用）。harness 侧的失败原因（未登录、拒绝执行等）在界面上以「<智能体>：<原话>」展示，不再只给通用的「发送失败」。

## 4. 配置、管理与安全

- **配置文件**：`<数据目录>/agent-harness.json`（0600，原子写）——`{ version: 1, harnesses: [{ id, name?, command, args?, env?, enabled? }] }`。`command` 只接受绝对路径或纯命令名；`id` 须匹配 `^[a-z0-9][a-z0-9-]{0,63}$`。配置文件等同于任意命令执行凭据。
- **管理接口**（`/api/agent-harness`，写接口要求 JSON、拒绝跨站）：

  | 接口           | 入参                                                                      | 说明                                                                                                                         |
  | -------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
  | `GET`          | —                                                                         | 脱敏列表 + `manage`（`allowed`/`needs-token`）+ `sourceKind`                                                                 |
  | `POST /upsert` | `{ id, command?, name?, args?, env?, envAdd?, envRemoveKeys?, enabled? }` | 缺省字段保留原值；`env` 整体替换，`envAdd`/`envRemoveKeys` 增量（与 `env` 互斥）——env 值任何读接口都不出，界面只能用增量字段 |
  | `POST /delete` | `{ id }`                                                                  | 幂等                                                                                                                         |
  | `POST /test`   | `{ command, args?, env? }` 或 `{ id }`                                    | 后者用已保存配置（含 env 值）测；并发上限 2                                                                                  |
  | `POST /reveal` | `{ id }`                                                                  | args 原文回填；env 只给键名                                                                                                  |

- **访问判定**：有访问令牌（`ZCODE_SERVER_AUTH_TOKEN`）→ 允许；来源是 loopback → 允许且要求 `Host` 头指向本机（防 DNS 重绑定）；否则需要令牌，除非显式设置 `ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN=1`。**容器端口映射的部署下 server 看到的来源永远是非本机地址**（从宿主访问也一样）——要让浏览器能写配置，二选一：配令牌，或显式允许局域网。界面在非 `allowed` 下一律只读并说明原因。
- **脱敏**：列表只给 `argCount` 与 `envKeys`，不给 args 原文与 env 值；日志、埋点、测试结果里不出现二者。
- **服务对象解包约定**：以 `IZCodeAgentService` 对象身份为键的进程内登记表（敏感设置读取、ZCode agent 空闲回收、连接关闭后的订阅路由清理）在查询前逐层读取 `ZCODE_AGENT_SERVICE_UNWRAP` 取内层对象；路由层对该 symbol 返回内层。纯透传的包装层不需要改动（读取沿链转发），但夹在两个声明层之间会挡住。RPC 暴露面按字符串方法名枚举，symbol 到不了客户端。

## 5. 空闲回收

- **harness 实例**：`ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS`（默认 15 分钟）/ `_INTERVAL_MS`（默认 60 秒）；只统计路由层的下行订阅，任务索引同步器的内部监听不计入；关连接不关实例，空实例回收，回收前重判。
- **ZCode agent**：沿用既有的 `ZCODE_SERVER_IDLE_RECLAIM_*`，与是否配置 harness 无关（见上一条的解包约定）。

## 6. Web 界面行为

- **草稿**：输入区的「智能体」切换器（没有任何已启用的 harness 时不显示）。选了 harness 后：不预热 ZCode 会话，首发直接发带 `config.harness` 与 `firstInput` 的 `createSession`；隐藏 ZCode 的模型/档位/模式/压缩、附件与 `@`、`/` 补全（`enableSlashPanel`）与场景快捷入口；占位文案带所选名称。与 worktree 草稿互斥（worktree 已开启时拒绝选 harness；已选 harness 再开 worktree 时发送被拦下并提示）。
- **会话**：创建后 harness 固定（徽标显示名称）。可继续对话、停止、应答权限与提问；行内只保留「复制」；不提供分享、选区旁聊、电脑控制、插件 UI、动态工作流与「重启运行时」。任务行以机器人图标标出身份。
- **harness 会话的选项菜单**：工具栏 harness 徽标后显示「选项」菜单（按钮优先显示当前模型名），按 category 分组（模型 / 推理档位 / 速度 / 模型配置 / 模式，未知 category 归「其他」）；select 项每值一行、boolean 项渲染为开关，切换发 `setHarnessConfigOption`（提交中该项禁用），失败 toast「<智能体>：<原因>」。草稿期或无可渲染选项（select 无值列表且无 boolean）不显示；目录来自快照，落盘期间到达的通知经会话记录排队回放。
- **harness 会话的 `/` 面板**：只显示该 agent 推送的命令目录（`config.harness.commands`，含技能/子智能体分组的完整面板被替换）；agent 推送前（含草稿期）面板不出现，ZCode 既有 `/` 面板（CLI 命令/技能/子智能体）与 `+` 菜单在 harness 会话仍不提供。
- **认证指引**（2026-11-29 第四批）：「界面一键登录」做不成（实测）——ACP 的 `authenticate` 响应是空对象；Codex 适配器选 API Key 报「`CODEX_API_KEY or OPENAI_API_KEY is not set`」、选 ChatGPT 在无头环境直接内部错误；OpenCode 唯一的登录方式调用后什么都不做。登录只能在**运行 ZCode 服务端的机器上**完成，界面做的是三处指引：① 设置页列表行显示最近握手的「登录方式：<name> — <description>」（数据来自握手登记处，见 §4 的 test 连接写入与运行时握手登记；testid `agent-harness-auth-<id>`）；② 「测试连接」结果区同样列出登录方式；③ harness 被拒的失败横幅（草稿态 `harnessRejectedError`、会话态 `isHarnessTurnFailureCode`）下方追加该 harness 的登录方式行 + 通用短提示「登录需在运行 ZCode 服务端的机器上完成」（**只按结构化 authMethods 判定，不匹配 harness 原话**；authMethods 为空——如未登录的 Claude Code 适配器——时只显示通用短提示，testid `harness-auth-hint`）。另外新建/编辑对话框应用四个预设之一后，表单下方显示该工具的登录提示（`packages/ui/src/settings/harnessLoginHints.ts` 按完整命令行匹配，文案保守措辞「通常」，zh-CN/en-US）。
- **所选 harness 不可用**（被删除/停用，或列表取不到）：发送键禁用并提示「所选智能体不可用，请重新选择」，提示条上有「重试」（列表加载中不显示提示）。
- **harness 列表的刷新时机**：管理接口的保存/删除成功后广播配置变更（`BroadcastChannel`，同页与同源其它标签页都会收到）；页面重新可见时；下拉打开时；列表为空或不可用期间每 30 秒重试一次（覆盖不经界面改配置的情况）。多个订阅者（hook 实例）共用同一次列表请求——模块级复用进行中的请求与 1 秒内的成功结果。**约束**：只有 harness 会话与草稿会订阅列表（合成器与 `SessionPane` 两处 hook 的 `enabled` 都以「是 harness 会话 / 草稿」为条件）——没用到 harness 的会话（含选区旁聊、子智能体、工作流侧栏）不得发起列表请求，否则「列表不可用时每 30 秒重试」会被每个挂载点各放大一份。
- **路由层未生效时不提供切换器**：首次配置后、服务端重启之前，管理接口返回 `active: false`——此时 `createSession` 的 `config.harness` 会被 ZCode agent 侧剥离、会话静默改由 ZCode 执行，所以界面在 `active !== true` 时不显示切换器；设置页提示「已保存，需要重启服务后才会生效；重启后请刷新页面」。
- **设置页**：「Agent Harness」分区（仅 Web）——列表、新建/编辑（含四个预设命令，启动命令已逐一核对，见 §7）、启用开关、按已保存配置测试连接、删除；编辑时清空名称即恢复显示 ID，参数按原样保存（不裁剪首尾空白）；只有「已启用的配置尚未在本进程生效」才提示重启。
- **ZCode 路径**：未配置 harness 时界面零变化；所有降级都是给既有启用条件追加 `!isHarnessSession`/`!harnessActive`。

## 7. 已核对的真实 harness（2026-11-29）

在不带任何账号凭据的一次性容器里做了两类验证，用的是与运行时相同的调用方式：握手探测（四个 harness）与经完整运行时的集成验证（OpenCode）。

| harness     | 启动命令（设置页预设）                         | 握手 | 未登录时的表现                                                                |
| ----------- | ---------------------------------------------- | ---- | ----------------------------------------------------------------------------- |
| Claude Code | `npx -y @agentclientprotocol/claude-agent-acp` | 通过 | 创建会话成功；发消息时 `-32000 Authentication required`（回合失败并显示原话） |
| Gemini CLI  | `npx -y @google/gemini-cli --experimental-acp` | 通过 | 创建会话即被拒：`Gemini API key is missing or not configured.`                |
| Codex       | `npx -y @agentclientprotocol/codex-acp`        | 通过 | 创建会话即被拒：`Authentication required`                                     |
| OpenCode    | `npx -y opencode-ai acp`                       | 通过 | 内置无需登录的模型，完整对话可用                                              |

- 四个都声明 `loadSession`、协议版本 1；握手响应里除 Claude Code 外都恒带认证方式列表。
- `session/close` 与可加载性（2026-11-29 实测，探测脚本 `.cache/deploy/verify/close-load-probe.mjs`）：Claude Code 适配器在 close 后 `session/load` 同一 sessionId 报 `Resource not found`（-32002）；OpenCode close 后 load 与后续 prompt 都正常。因此本项目不在关闭连接路径上发 close（见 §3）。
- 新建会话的响应不一定有 `modes`（OpenCode 没有）；配置项的分类除 `model`、`mode` 外还有 `thought_level`、`speed`、`model_config`（Claude Code），本阶段只读取 `model`。
- OpenCode 经运行时验证通过：创建并首发、第二条消息、思考行与回复行、上下文用量、停止（进入「已中断」）、关闭后从存储回放与关闭前一致；对工作区外的操作会发权限请求，映射成「允许一次 / 总是允许 / 拒绝」三个选项，应答后工具真的执行。
- 两个容易写错的启动方式：`@zed-industries/claude-code-acp` 已弃用改名；Codex CLI 自身没有 `acp` 子命令（`codex acp` 会被当成无子命令转发给交互界面并报「stdin is not a terminal」）。

验证脚本在部署仓库的 `.cache/deploy/verify/`（`real-harness-probe.mjs` 握手探测、`real-harness-runtime.test.ts` 经运行时的集成验证，需临时复制进测试目录并登记名单）。

## 8. 运维速查

| 环境变量                                               | 默认            | 说明                                          |
| ------------------------------------------------------ | --------------- | --------------------------------------------- |
| `ZCODE_SERVER_AUTH_TOKEN`                              | 未设            | standalone 访问令牌；配置后管理接口凭令牌放行 |
| `ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN`                 | 未设            | 显式允许局域网内任何人管理 harness            |
| `ZCODE_AGENT_HARNESS_IDLE_RECLAIM_MS` / `_INTERVAL_MS` | 15 分钟 / 60 秒 | harness 实例空闲回收                          |
| `ZCODE_SERVER_IDLE_RECLAIM_MS` / `_INTERVAL_MS`        | 15 分钟 / 60 秒 | ZCode agent 进程空闲回收                      |

「测试连接」与握手超时都是 2 分钟，中间若有反向代理，需确认代理的读超时不短于它。

## 9. 已知限制与后续

- 登录后的完整对话未联调（需要各工具的账号）：Claude Code、Gemini CLI、Codex 的权限请求形状、长任务取消、会话恢复都只在 OpenCode 与回声 agent 上验证过。
- 认证指引已做（见 §6「认证指引」）：登录只能在运行 ZCode 服务端的机器上完成（「界面一键登录」实测不可行），界面展示登录方式与命令提示；登录动作本身仍要用户在服务端终端里完成，authenticate 流程未接。
- 客户端协议 SDK 保持 `@agentclientprotocol/sdk` 1.9.0，**不升级**（2026-11-29 比对 1.9.0 与 2.12.0 的结论见 §10）：2.x 的默认入口仍是协议 v1，稳定方法集与 19 种 `session/update` 都没有变化，升级只带来目录重排的迁移成本。握手响应里的 `promptCapabilities`、`mcpCapabilities`、`auth`、`providers` 等扩展字段本阶段未消费。
- harness 发来的 `available_commands_update` 已接入（见 §3「斜杠命令目录」）：harness 会话的 `/` 面板只显示该 agent 推送的命令目录，命令以文本原样发送。
- worktree 与 harness 草稿的互斥只在代码层面确认（部署镜像不含 git，worktree 功能本身不可用）。
- 分享入口对 harness 会话是保守隐藏：预检的行读取已能读到 harness 快照，但发布链路其余环节未适配验证。
- harness 草稿首发的传输错误重发已做幂等：界面复用同一 commandId 重发（`packages/ui/src/v4/composer/harnessDraftFirstSend.ts`，同文本复用、文本变化换新、成功结算），命中服务端按 (sessionId, commandId) 的去重缓存——duplicate 与 accepted 走同一成功路径，不会创建第二个任务。压缩入口：harness 会话下回调传 undefined（`HARNESS_UNSUPPORTED_AVAILABILITY.compact`；且压缩按钮的回调链在 contextUsage 内已无点击消费，属防御性收口）。队列入口（编辑/删除/立即发送/重排/自动排空）不可达：面板按 `queue.items.length > 0` 渲染而 harness 快照队列恒空，行内编辑按 `actions.canEdit` 判定而 harness 投影不写该标记。
- 界面侧只有纯函数级的单元测试（`packages/ui/test/harnessSlashCommandHelpers.test.ts`、`harnessOptionGroups.test.ts`、`harnessDraftFirstSend.test.ts`，已登记工程测试名单；仓库没有 Lexical 渲染测试基建），面板与选中行为的回归依赖现网浏览器脚本与端到端用例。
- **ZCode 作为 ACP agent 的桥接增强已接入**（2026-11-30，`apps/zcode-cli/packages/adapters/src/acp/`；stdio 宿主 `zcode acp` 与 Web `/ws/acp` 共用同一工厂，新增对两者同时生效）：在既有 9 种上报（消息/思考增量、tool_call 全生命周期、notice、session_info_update、usage_update、current_mode_update、config_option_update）之上补齐四类——`available_commands_update`（会话激活时发一次，setImmediate 推迟到响应写出之后，避免被响应后才登记会话的客户端路由层丢弃）；TodoWrite result → `session/read` 拉权威 todos → `plan_update` / `plan_removed`（300ms 尾沿去抖、同会话单在途读取、turn 终态前 flush 且封顶 2s，超时 forget 该会话条目后由下一次 TodoWrite 重建）；`subagent_update`（判别锚点 `agentId`+`childSessionId`+`status`，上报 `state`：running / idle + stopReason，failed 带/code -32000 的 error 对象）；`compaction_update`（六状态映射 in_progress/cancelled/completed/failed，**需客户端声明 `session.compaction` 能力**，未声明不发）。已知限制：
  - 斜杠命令目录只在会话激活（create / resume-load）时发一次——协议侧没有目录变更事件，运行期新增/删除自定义命令不会推送，重新 load 会话后刷新。
  - load 一个活跃会话时，app-server 在订阅完成到客户端处理响应之间推送的 live 事件仍可能早于响应到达，被「响应后才登记会话」的客户端（如 SDK `SessionUpdateRouter`）丢弃——桥的 app-server 随连接创建销毁、自家 Harness 的 load 走已登记会话，实际很难触发；修它需要推迟全部事件转发，未做。
- 记录在案、尚未处理：
  - 「测试连接」与握手超时都是 2 分钟，中间若有反向代理，需确认代理的读超时不短于它。
  - `harnessRuntime.ts` 已接近单文件行数上限（架构门禁 800 行），再加逻辑要先把纯函数拆出去。

## 10. ACP 能力缺口与路线（2026-11-29 下午调研结论）

### 10.1 SDK 版本

在一次性容器里 `npm pack` 了 `@agentclientprotocol/sdk` 1.9.0 与 2.12.0 做结构化比对：

- 2.12.0 的默认入口仍是 **ACP v1 稳定协议**；v2 是 Preview（SDK 与线上格式都未冻结），四个目标 harness 握手都报协议版本 1。
- v1 稳定方法集 1.9.0 → 2.12.0 **零新增**；`session/fork`、`providers/*`、`mcp/message` 被划到 unstable；`session/update` 稳定种类仍是 19 种。
- 新能力都在 unstable 区（`prompt_suggestions_update`、`cursor_update`、`session/options|set_title|status|archive|unarchive`、`auth/status|status_update`、`proxy/*`），其中多数在 1.9.0 里本来就有类型。
- 目录重排为 `dist/v1|v2/{stable,unstable}`、`transports/`、`core/`、`mcp/`，升级是纯迁移成本。

结论：不升级；缺口功能用 1.9.0 已有的类型实现。

### 10.2 参照物：`@agentclientprotocol/codex-acp`

「Codex 开源代码里的 ACP」不在 openai/codex 仓库，而是 `github.com/agentclientprotocol/codex-acp`（Apache-2.0，npm 包 2.12.1）：一个 JS 适配器，把 Codex app-server 适配成 ACP **agent 侧**——与本项目 agent 侧桥同角色。能力面（读它自带的 README 与打包产物统计）：三种认证与认证状态查询；会话选项（模型、推理档位、快速模式、审批、沙箱、权限 profile）；计划、子智能体子会话（v1 客户端需 `clientCapabilities.subagents: {}`）、终端输出、压缩、类型化警告与错误；会话游标与 `session/fork`、轮中追加输入、异步提问、后台终端任务、MCP-over-ACP、斜杠命令目录。

### 10.3 真实 harness 的事件时间线（一次性容器里直接跑适配器，2026-11-29）

|                    | Claude Code 适配器                                                   | OpenCode                                       | Codex 适配器       |
| ------------------ | -------------------------------------------------------------------- | ---------------------------------------------- | ------------------ |
| `session/new` 返回 | 四种模式 + 五个下拉选项（模型、推理档位、快速模式、Ultracode、模式） | 无模式；两个下拉选项（模型 12 个、build/plan） | 未登录即拒         |
| 命令目录           | 响应后 11ms 到达，每条消息开始时重发                                 | 响应后 6ms 到达，只推一次                      | —                  |
| 配置变更通知       | 切换模式后推送                                                       | 设置模型后推送                                 | —                  |
| 一轮对话的事件     | 认证失败前只有命令目录与标题                                         | 思考、工具调用、回复、用量（含费用）           | —                  |
| 握手声明           | 支持图片与嵌入上下文；会话能力十项                                   | 同左，会话能力四项                             | 同左；登录方式两种 |

OpenCode 的事件已全部投影。计划、子智能体、终端、警告这些种类来自 Claude Code 与 Codex，真实样本只有登录后才能抓到。

### 10.4 缺口清单与批次（按价值排序）

1. **会话选项选择**：快照 `config.harness` 携带完整的选项目录与模式列表；新增会话命令 `setHarnessConfigOption { configId, value }`（带版本比对）→ `session/set_config_option`；工具栏 harness 徽标后加选项菜单。既有的 `switchCollaborationMode` 载荷是闭集枚举、`switchModelConfig` 载荷是「服务商 + 模型 + 档位」，都装不下 harness 的任意选项，所以需要新命令。**已完成（2026-11-29 第三批）**：命令、快照投影与工具栏选项菜单见 §3「斜杠命令目录」与 §6「harness 会话的选项菜单」。
2. **补投影**：`plan` / `plan_update` / `plan_removed` → 快照 `plan`；`subagent_update` → 快照 `subagents`；`notice`、`compaction_update`、`session_message` 另定映射（`terminal_*` 在 1.9.0 里没有类型，继续忽略）。
3. **会话管理**：**删除通知已完成（2026-11-29 第四批，见 §3「删除任务时对 harness 的通知」）**——删除任务时发 `session/delete`（只在 harness 握手声明了 `delete` 时；不为了发通知而重连）。`session/close` **不做**：关闭连接的路径都是会话保留场景，实测 Claude Code close 后不可加载（见 §3「关闭连接前不发 session/close」）。空闲回收（§5）关连接复用同一 `closeHarnessConnections` 路径。握手 `clientCapabilities` 未变：已保守声明不提供文件系统与终端（`fs: { readTextFile: false, writeTextFile: false }`、`terminal: false`），其余能力后续按需补声明。
4. **agent 侧桥**（对照 §10.2）：**已完成（2026-11-30，见 §9「ZCode 作为 ACP agent 的桥接增强」）**——`available_commands_update`（ZCode 的斜杠命令目录）、`plan*`、`subagent_update`（含 `state`）、`session_info_update`、`notice`、`compaction_update`（需客户端声明 `compaction` 能力）、`session/close`（既有转发）；`session/set_title` 仍未做。
5. **认证交互**：**按「指引」口径已完成（2026-11-29 第四批，见 §6「认证指引」）**——界面展示登录方式（握手 authMethods 登记处）与预设登录提示；界面一键登录不做（authenticate 实测不可用，见 §6）。
6. **导入 harness 已有会话**（`session/list`，改动面大，后排）。
