// 假 zcode app-server：集成测试用（tests/acp-bridge-flow.test.ts 等）。
// 协议形状与真实 app-server 一致：NDJSON over stdio、JSON-RPC 风格但无 jsonrpc
// 字段（ZCodeAppServerClient.consume 的解析约定）；事件通知为
// { method: "session/event", params: { eventId, sessionId, seq, timestamp, type, payload } }
// （bootstrap server-operations.ts sendProtocolSessionEvent 的 envelope）。
// 用法：node fake-app-server.mjs --scenario <name> [--settings <name>]
// 场景：text | thought+tool | permission | fail | cancel-on-stop | ask | exit-mid-turn
//       | usage-detail | session-mgmt（session/list + session/fork）
//       | session-mgmt-worktree（会话快照 cwd ≠ 请求 cwd）
//       | session-mgmt-no-assistant（快照只有 user 消息）
//       | session-mgmt-read-fail（session/read 报错）
//       | session-fork-busy（session/fork 报 -32010）
//       | session-fork-unloaded（session/fork 报 -32004）
//       | session-delete-ack-failed / -ack-query-unavailable / -ack-rejected
//         （v4/command 删除命令的三种 ACK 终态；其余场景一律回 accepted）
//       | session-delete-ack-query-unavailable-still-exists
//         （兜底 ACK 后复查 list 仍有该会话：桥必须 -32603）
//       | session-delete-ack-query-unavailable-malformed
//         （兜底 ACK 后复查 list 响应畸形：桥必须 fail-closed -32603）
// settings：default（thoughtLevel.enabled=true）| no-thought（enabled=false）|
//           none（快照不带 settings，桥回落 build、不返回 configOptions）
//
// 「app-server 实际收到了什么」的回传通道：所有桥发起的请求都会记录到
// receivedRequests，并在处理后经 model.streaming text_delta 回传
// JSON.stringify({ tag: "requests", requests })（session/create 的 echo 延迟到
// session/subscribe——桥在 create 响应前不会把事件转发给客户端，此时事件会被丢）。

const scenarioName = (() => {
  const index = process.argv.indexOf("--scenario");
  return index >= 0 ? (process.argv[index + 1] ?? "") : "";
})();

// exit-during-prepare：宿主 prepareAppServer 期间的退出竞态（R1）。退出必须在进程
// 启动时就排定——runScenario 只在 session/send 时执行，而该场景的测试只发
// session/new，永远等不到 send。启动后约 80ms 直接退出（code 7）、不回应任何请求：
// 注入耗时 > 80ms 的 prepare 时，桥在 prepare 完成后不得把会话请求写入已销毁的
// stdin（静默丢弃 → pending 永不结算 → 客户端永久挂起）。
if (scenarioName === "exit-during-prepare") {
  setTimeout(() => process.exit(7), 80);
}

const settingsName = (() => {
  const index = process.argv.indexOf("--settings");
  return index >= 0 ? (process.argv[index + 1] ?? "default") : "default";
})();

// 请求记录 echo 开关：echo 会经 text_delta 混入 chunk 流，只有需要断言
// 「app-server 实际收到什么」的测试开启（acp-bridge-config.test.ts）。
const echoEnabled = process.argv.includes("--echo");

// --probe-env <NAME>：echo 时把 process.env[NAME] 一并带回（spawn env 注入链路的
// 观察口）。只回传测试显式指定的这一个变量（值是测试自设的占位值），绝不 dump 全量 env。
const probeEnvName = (() => {
  const index = process.argv.indexOf("--probe-env");
  return index >= 0 ? (process.argv[index + 1] ?? "") : "";
})();

// --pending-turn：session/send 后不立即完成回合，turnStarted + 400ms 后发正文与
// turn.completed（覆盖「回合运行中 load」的 prompt 句柄迁移用例）。
const pendingTurn = process.argv.includes("--pending-turn");
// --slow-bind：session/setModel 延迟 80ms 应答（覆盖「模型绑定慢于回放窗口 flush」
// 的 available_commands_update 重排用例）。
const slowBind = process.argv.includes("--slow-bind");

function echoRequests() {
  if (!echoEnabled) return;
  sendEvent("model.streaming", {
    kind: "text_delta",
    delta: JSON.stringify({
      tag: "requests",
      requests: receivedRequests,
      ...(probeEnvName
        ? { probeEnv: { name: probeEnvName, value: process.env[probeEnvName] } }
        : {}),
    }),
  });
}

const session = {
  id: "sess_fake_1",
  seq: 0,
};

// 事件路由：桥按 envelope.sessionId 分发事件，session/load 会恢复其它 id 的会话
// （session/resume / session/send 的 params.sessionId），事件要跟随最近活跃会话，
// 否则 load 出的会话的 prompt 终态会路由不到。
let activeSessionId = session.id;

// 形状对齐 zcodeSessionStateSnapshotSchema（桥宽松读取，只消费 settings 键）。
const BASE_SETTINGS = {
  model: {
    current: { providerId: "prov", modelId: "m1", options: { reasoningLevel: "medium" } },
    available: [
      {
        ref: { providerId: "prov", modelId: "m1", options: { reasoningLevel: "medium" } },
        label: "M1",
      },
      { ref: { providerId: "prov", modelId: "m2" }, label: "M2" },
    ],
  },
  thoughtLevel: {
    enabled: true,
    current: "medium",
    defaultLevel: "low",
    available: [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
    ],
  },
  mode: { current: "build" },
};

// settings: default（全量）| no-thought（thoughtLevel.enabled=false）|
//           unbound（available 2 项但 current/lastUsed 缺失，验证桥的模型绑定）|
//           no-model（available 空且 current 缺失，验证「无候选不绑定」）。
// 真实 wire 上 settings 必填（zcodeSessionStateSnapshotSchema，zcode-protocol/
// index.ts:1473），不再提供「无 settings」形态。
const settingsState =
  settingsName === "no-thought"
    ? {
        model: BASE_SETTINGS.model,
        thoughtLevel: { enabled: false, available: [] },
        mode: { current: "build" },
      }
    : settingsName === "unbound"
      ? {
          model: {
            available: [
              {
                ref: { providerId: "prov", modelId: "m1", options: { reasoningLevel: "medium" } },
                label: "M1",
                contextWindow: 100000,
              },
              { ref: { providerId: "prov", modelId: "m2" }, label: "M2", contextWindow: 200000 },
            ],
          },
          thoughtLevel: BASE_SETTINGS.thoughtLevel,
          mode: { current: "build" },
        }
      : settingsName === "no-model"
        ? {
            model: { available: [] },
            thoughtLevel: BASE_SETTINGS.thoughtLevel,
            mode: { current: "build" },
          }
        : JSON.parse(JSON.stringify(BASE_SETTINGS));

// 真实 create/resume 响应是完整 zcodeSessionStateSnapshot（settings 必填）。
// commands/plan-* 场景按 zcodeSessionStateSnapshotSchema 的可选键追加
// slashCommands / todos（形状对齐 zcodeSlashCommandSchema / zcodeSessionTodoItemSchema，
// 均 strict）。
const SLASH_COMMANDS_FIXTURE = [
  {
    name: "goal",
    description: "Set a session goal",
    inputHint: "/goal <目标>",
    source: "builtin",
  },
  { name: "compact", description: "Compress the conversation context", source: "builtin" },
  { name: "review", description: "Review recent changes", inputHint: "/review branch" },
  { name: "\u0007  ", description: "控制字符与空白命令名（净化后为空，过滤）" },
  { name: "verbose", description: "d".repeat(600) },
];

const TODOS_FIXTURE = [
  { content: "Inspect the bridge", status: "completed", priority: "high" },
  { content: "Wire the plan sync", status: "in_progress", priority: "medium" },
  { content: "Report results", status: "pending", priority: "low" },
];

// replay 场景的历史消息（形状对齐 zcodeMessageWithPartsSchema，strict：info 与
// part 的 messageId/sessionId/partId/agent/path/cost/tokens 均按 schema 必填项给全）。
// 覆盖：用户文本、用户图片附件（snapshot 已回填的 data URL）、助手 reasoning+text、
// completed 与 error 两种终态工具、空 parts 消息、step-start（回放忽略）。
function replayMessages(sessionId) {
  const user = (messageId, created) => ({
    messageId,
    sessionId,
    role: "user",
    time: { created },
    agent: "main",
  });
  const assistant = (messageId, created, parentMessageId) => ({
    messageId,
    sessionId,
    role: "assistant",
    time: { created, completed: created + 1 },
    parentMessageId,
    agent: "main",
    path: { cwd: "/tmp/fake", root: "/tmp/fake" },
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  const part = (partId, messageId, extra) => ({
    partId,
    messageId,
    sessionId,
    ...extra,
  });
  return [
    {
      info: user("mu1", 1),
      parts: [
        part("p1", "mu1", { type: "text", text: "load me" }),
        part("p2", "mu1", {
          type: "file",
          mime: "image/png",
          filename: "shot.png",
          url: "data:image/png;base64,AAAA",
        }),
      ],
    },
    {
      info: assistant("ma1", 2, "mu1"),
      parts: [
        part("p3", "ma1", { type: "reasoning", text: "thinking" }),
        part("p4", "ma1", { type: "text", text: "answer one" }),
      ],
    },
    {
      info: assistant("ma2", 3, "mu1"),
      parts: [
        part("p5", "ma2", {
          type: "tool",
          callId: "tc-r1",
          tool: "Bash",
          state: {
            status: "completed",
            input: { command: "ls" },
            output: "a.txt",
            title: "List files",
            metadata: {},
            startedAt: 3,
            completedAt: 4,
          },
        }),
      ],
    },
    {
      info: assistant("ma-empty", 4, "mu1"),
      parts: [part("p-empty", "ma-empty", { type: "step-start" })],
    },
    { info: user("mu2", 5), parts: [part("p6", "mu2", { type: "text", text: "second question" })] },
    {
      info: assistant("ma3", 6, "mu2"),
      parts: [
        part("p7", "ma3", {
          type: "tool",
          callId: "tc-r2",
          tool: "Bash",
          state: {
            status: "error",
            input: { command: "exit 1" },
            error: "boom",
            metadata: {},
            startedAt: 6,
            completedAt: 7,
          },
        }),
        part("p8", "ma3", { type: "text", text: "failed to run" }),
      ],
    },
  ];
}

// replay-tools 场景的历史消息：只覆盖 tool part 的信息量（name / locations / diff）。
// 形状与 replayMessages 同源（zcodeMessageWithPartsSchema，strict），工具名在
// part.tool、输入在 part.state.input——与 live wire 的字段名不同，桥要显式取出再交给
// tool-call-enrichment 的纯函数。路径是相对路径（回放要按会话 cwd 转绝对路径）。
function replayToolMessages(sessionId) {
  // parentMessageId 是 zcodeAssistantMessageInfoSchema 的必填项（照 replayMessages 给全）。
  const assistant = (messageId, created) => ({
    messageId,
    sessionId,
    role: "assistant",
    time: { created, completed: created + 1 },
    parentMessageId: "hdr-tu1",
    agent: "main",
    path: { cwd: "/tmp/fake", root: "/tmp/fake" },
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  const toolPart = (partId, messageId, callId, tool, state) => ({
    partId,
    messageId,
    sessionId,
    type: "tool",
    callId,
    tool,
    state,
  });
  return [
    {
      info: { ...assistant("tu1", 1), role: "user" },
      parts: [{ partId: "tp1", messageId: "tu1", sessionId, type: "text", text: "do things" }],
    },
    {
      // 这条 assistant 消息的 cwd 与会话级 cwd（/tmp/fake）不同：Bash cd 之后的历史
      // 工具调用必须按**所属消息**的 cwd 解析（core 的 Bash 成功后会改会话 cwd）。
      info: { ...assistant("ta1", 2), path: { cwd: "/tmp/fake/sub", root: "/tmp/fake" } },
      parts: [
        toolPart("tp2", "ta1", "tc-h-edit", "Edit", {
          status: "completed",
          input: { file_path: "src/a.ts", old_string: "before", new_string: "after" },
          output: "edited",
          title: "Edit a.ts",
          metadata: {},
          startedAt: 2,
          completedAt: 3,
        }),
        toolPart("tp3", "ta1", "tc-h-write", "Write", {
          status: "completed",
          input: { file_path: "src/b.ts", content: "fresh\n" },
          output: "wrote",
          title: "Write b.ts",
          metadata: {},
          startedAt: 4,
          completedAt: 5,
        }),
        toolPart("tp4", "ta1", "tc-h-patch", "ApplyPatch", {
          status: "completed",
          input: {
            patch_text: [
              "*** Begin Patch",
              "*** Update File: src/a.ts",
              "*** Move to: src/moved.ts",
              "@@",
              " keep",
              "-old",
              "+new",
              "*** End Patch",
            ].join("\n"),
          },
          output: "patched",
          title: "Patch files",
          metadata: {},
          startedAt: 6,
          completedAt: 7,
        }),
        toolPart("tp5", "ta1", "tc-h-read", "Read", {
          status: "completed",
          input: { file_path: "src/a.ts", offset: 3 },
          output: "line 3",
          title: "Read a.ts",
          metadata: {},
          startedAt: 8,
          completedAt: 9,
        }),
      ],
    },
  ];
}

// 会话执行 cwd（真实 schema 的 session.workspace.workspacePath，zcodeSessionInfoSchema）。
// 桥以它为相对路径基准、请求 cwd 只兜底；只有 tool-snapshot-cwd 场景带一个与请求 cwd
// 不同的路径，用来锁定「快照优先」——其余场景保持缺省，行为与既有用例一致。
const SNAPSHOT_SESSION_CWD = "/tmp/fake-session-cwd";

// replay-oversize 场景：历史里一次 Write 200KB + 一次三文件 ApplyPatch。
// 桥的回放 diff 必须按回放上限（REPLAY_TEXT_MAX_CHARS 字节口径）截断，单条
// session/update 不得因此膨胀到 64KiB 之上。
function replayOversizeMessages(sessionId) {
  const big = "x".repeat(200 * 1024);
  const assistant = (messageId, created) => ({
    messageId,
    sessionId,
    role: "assistant",
    time: { created, completed: created + 1 },
    parentMessageId: "odr-u1",
    agent: "main",
    path: { cwd: "/tmp/fake", root: "/tmp/fake" },
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  const toolPart = (partId, messageId, callId, tool, state) => ({
    partId,
    messageId,
    sessionId,
    type: "tool",
    callId,
    tool,
    state,
  });
  const patch = [
    "*** Begin Patch",
    "*** Add File: big-1.txt",
    `+${big}`,
    "*** Add File: big-2.txt",
    `+${big}`,
    "*** Add File: big-3.txt",
    `+${big}`,
    "*** End Patch",
  ].join("\n");
  return [
    {
      info: {
        messageId: "odr-u1",
        sessionId,
        role: "user",
        time: { created: 1 },
        agent: "main",
      },
      parts: [{ partId: "odp1", messageId: "odr-u1", sessionId, type: "text", text: "write big" }],
    },
    {
      info: assistant("oda1", 2),
      parts: [
        toolPart("odp2", "oda1", "tc-big-write", "Write", {
          status: "completed",
          input: { file_path: "big.txt", content: big },
          output: "wrote",
          title: "Write big",
          metadata: {},
          startedAt: 2,
          completedAt: 3,
        }),
      ],
    },
    {
      info: assistant("oda2", 4),
      parts: [
        toolPart("odp3", "oda2", "tc-big-patch", "ApplyPatch", {
          status: "completed",
          input: { patch_text: patch },
          output: "patched",
          title: "Patch big",
          metadata: {},
          startedAt: 4,
          completedAt: 5,
        }),
      ],
    },
  ];
}

// session-mgmt 场景的 session/list 应答：形状对齐 zcodeSessionInfoSchema（strict 的
// 子集也够——桥只宽松读取 sessionId/workspace.workspacePath/title/updatedAt）。覆盖
// 映射分支：完整项（含 ACP 不该透传的 status/model/createdAt）、缺 workspace（桥
// 必须整项跳过）、空标题、非数字 updatedAt、以及只有必填项的最小项。
const LIST_SESSIONS_FIXTURE = [
  {
    sessionId: "sess_list_full",
    workspace: { workspacePath: "/tmp/list-ws", workspaceKey: "list-ws" },
    sessionKind: "main",
    title: "Full session",
    mode: "build",
    status: "idle",
    model: { providerId: "prov", modelId: "m1" },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_120_000,
  },
  {
    // 缺 workspace：ACP SessionInfo.cwd 必填 → 桥整项跳过（Zed 整批反序列化）。
    sessionId: "sess_list_no_workspace",
    sessionKind: "main",
    title: "No workspace",
    mode: "build",
    status: "idle",
    createdAt: 1,
    updatedAt: 2,
  },
  {
    sessionId: "sess_list_empty_title",
    workspace: { workspacePath: "/tmp/list-ws", workspaceKey: "list-ws" },
    sessionKind: "main",
    title: "",
    mode: "build",
    status: "idle",
    createdAt: 3,
    updatedAt: "not-a-number", // 非数字：桥不带 updatedAt
  },
  {
    // 最小项：无 title、无 updatedAt（SDK schema 校验必须通过）。
    sessionId: "sess_list_minimal",
    workspace: { workspacePath: "/tmp/list-ws", workspaceKey: "list-ws" },
    sessionKind: "main",
    mode: "build",
    status: "idle",
    createdAt: 4,
  },
];

// session/fork 的响应：形状对齐 zcodeSessionForkResultSchema（packages/shared
// zcode-protocol/index.ts:2334-2347）。snapshot 与 session/resume 同 schema；带
// slashCommands 让桥的激活后置能发 available_commands_update（fork 的发送时机与
// load 路径一致：响应之后）。新会话的事件由 activeSessionId 跟随 session/send。
const FORKED_SESSION_ID = "sess_forked_1";

function forkSnapshotFixture() {
  return {
    ...snapshotFixture(),
    session: { id: FORKED_SESSION_ID },
    slashCommands: SLASH_COMMANDS_FIXTURE,
  };
}

// session/fork 的分叉点 = 源会话最后一条 assistant 消息：session-mgmt 系列的
// session/read 快照要给出真实的消息序列。形状对齐 zcodeMessageWithPartsSchema
// （packages/shared/src/zcode-protocol-legacy-types.ts:479-486，strict），role 在
// info.role、消息 id 在 info.messageId（wire 字段名，message-mapper.ts:20/43）。
// 故意让最后一条 assistant 不是第一条（中间夹 user），锁定「取最后一条」：
//   fm-a1(assistant) → fm-u2(user) → fm-a2(assistant，分叉点) → fm-u3(user)
function forkSourceMessages(sessionId) {
  const user = (messageId, created) => ({
    messageId,
    sessionId,
    role: "user",
    time: { created },
    agent: "main",
  });
  const assistant = (messageId, created, parentMessageId) => ({
    messageId,
    sessionId,
    role: "assistant",
    time: { created, completed: created + 1 },
    parentMessageId,
    agent: "main",
    path: { cwd: "/tmp/fake", root: "/tmp/fake" },
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  const part = (partId, messageId, text) => ({ partId, messageId, sessionId, type: "text", text });
  return [
    {
      info: assistant("fm-a1", 1, "fm-u1"),
      parts: [part("fp1", "fm-a1", "first answer")],
    },
    {
      info: user("fm-u2", 2),
      parts: [part("fp2", "fm-u2", "second question")],
    },
    {
      info: assistant("fm-a2", 3, "fm-u2"),
      parts: [part("fp3", "fm-a2", "second answer")],
    },
    // 最后一条是 user：分叉点必须仍取 fm-a2（不是最后一条消息，也不是第一条）。
    {
      info: user("fm-u3", 4),
      parts: [part("fp4", "fm-u3", "third question, not yet answered")],
    },
  ];
}

// session-mgmt-no-assistant：快照里有 user 但没有 assistant（纯空会话形态）→
// 桥必须以 -32602 拒绝「没有可分叉的消息」。
function userOnlyMessages(sessionId) {
  return [
    {
      info: {
        messageId: "fm-u-only",
        sessionId,
        role: "user",
        time: { created: 1 },
        agent: "main",
      },
      parts: [{ partId: "fp-only", messageId: "fm-u-only", sessionId, type: "text", text: "hi" }],
    },
  ];
}

function snapshotFixture() {
  return {
    protocol: { name: "zcode-protocol", version: "4" },
    session: {
      id: session.id,
      ...(scenarioName === "tool-snapshot-cwd" || scenarioName === "session-mgmt-worktree"
        ? {
            workspace: {
              workspacePath: SNAPSHOT_SESSION_CWD,
              workspaceKey: "fake",
            },
          }
        : {}),
    },
    settings: settingsState,
    projection: {},
    runtime: {},
    messages:
      scenarioName === "replay"
        ? replayMessages(activeSessionId)
        : scenarioName === "replay-tools"
          ? replayToolMessages(activeSessionId)
          : scenarioName === "replay-oversize"
            ? replayOversizeMessages(activeSessionId)
            : scenarioName === "session-mgmt-no-assistant"
              ? userOnlyMessages(activeSessionId)
              : // 其余 session-mgmt* / session-fork-* 场景也要有可分叉的助手消息：桥在
                // 发 session/fork 之前会先 session/read 取分叉点，快照为空会先被 -32602
                // 拦住，测不到场景本身要覆盖的服务端拒绝。
                scenarioName.startsWith("session-mgmt") || scenarioName.startsWith("session-fork")
                ? forkSourceMessages(activeSessionId)
                : [],
    // replay 场景同样下发命令目录：resume 用例断言「响应之后有
    // available_commands_update」需要快照带 slashCommands（激活后置的发送条件）。
    ...(scenarioName === "commands" || scenarioName === "replay"
      ? { slashCommands: SLASH_COMMANDS_FIXTURE }
      : {}),
    // replay 场景下发 todos：load 回放在末尾补一条 plan_update（计划补回用例）。
    ...(scenarioName === "plan-sync" || scenarioName === "replay" ? { todos: TODOS_FIXTURE } : {}),
    ...(scenarioName === "plan-cleared" ? { todos: [] } : {}),
    ...(scenarioName === "plan-close-race" ||
    scenarioName === "plan-read-hang" ||
    scenarioName === "plan-read-hang-once"
      ? { todos: TODOS_FIXTURE }
      : {}),
  };
}

// 真实链路 afterStateMutation（server-operations.ts:4471-4486）先 emit
// state.updated（patch = 完整 settings）再返回响应；桥据此单源发通知。
function sendStateUpdated(reason) {
  sendMessage({
    method: "state.updated",
    params: {
      patch: settingsState,
      reason,
      revision: 1,
      scope: "session",
      sessionId: activeSessionId,
      type: "state.updated",
      workspace: { workspacePath: "/tmp/fake", workspaceKey: "fake" },
    },
  });
}

// 桥发起的请求记录（按序，含 id/method/params）。
const receivedRequests = [];
// plan-read-hang-once：已收到的 session/read 次数（首次挂起的判定依据）。
let planReadHangOnceCount = 0;
// sess_both_fail 已收到的 session/resume 次数（首次成功、之后报错的判定依据）。
let bothFailResumeCount = 0;
// 宿主 prepareAppServer 探针已应答次数（session/create 记录携带，见 create 分支）。
let probeAnsweredCount = 0;

function sendMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendEvent(type, payload) {
  session.seq += 1;
  sendMessage({
    method: "session/event",
    params: {
      eventId: `ev-${session.seq}`,
      sessionId: activeSessionId,
      seq: session.seq,
      timestamp: Date.now(),
      type,
      payload,
    },
  });
}

function sendResult(id, result) {
  sendMessage({ id, result });
}

function sendError(id, message, code = -32000) {
  sendMessage({ id, error: { code, message } });
}

function turnStarted() {
  sendEvent("turn.started", { turnId: "t1" });
}

function turnCompleted(overrides = {}) {
  sendEvent("turn.completed", {
    response: "ok",
    tokenCount: 15,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    toolCallCount: 0,
    duration: 100,
    resultType: "success",
    ...overrides,
  });
}

/** 反向请求的应答缓存（permission/ask 场景把它带进 turn.completed 验证回传链路）。 */
const answers = {};

function runScenario(name) {
  if (
    name === "text" ||
    name === "session-mgmt" ||
    name === "session-mgmt-worktree" ||
    name === "session-mgmt-no-assistant" ||
    name === "session-mgmt-read-fail" ||
    // session-delete-ack-*：ACK 失败后会话仍在会话表，用例用一次回合证明它没被误清。
    name.startsWith("session-delete-ack-")
  ) {
    // session-mgmt* 与 text 同一回合流：fork 出的新会话要能在 fork 之后正常 prompt
    // （证明桥对新会话的激活与 subscribe 生效），事件按 activeSessionId 路由到它。
    turnStarted();
    sendEvent("model.streaming", { kind: "text_delta", delta: "Hello ", assistantMessageId: "m1" });
    sendEvent("model.streaming", { kind: "text_delta", delta: "world", assistantMessageId: "m1" });
    turnCompleted();
    return;
  }
  if (name === "thought+tool") {
    turnStarted();
    sendEvent("model.streaming", {
      kind: "reasoning_delta",
      delta: "thinking…",
      assistantMessageId: "m1",
    });
    // 真实 live wire：完整 input 只在 model.streaming(tool_call) 交付
    // （core/runtime/methods/model.ts:502-510），随后的 tool.updated(scheduled)
    // 已被 omitDuplicateScheduledToolInput 剥掉 input（server-operations.ts:522-552）。
    sendEvent("model.streaming", {
      kind: "tool_call",
      toolCallId: "tc1",
      toolName: "Bash",
      input: { command: "ls" },
      assistantMessageId: "m1",
    });
    sendEvent("tool.updated", {
      kind: "scheduled",
      toolCallId: "tc1",
      toolName: "Bash",
      description: "List files",
      assistantMessageId: "m1",
    });
    sendEvent("tool.updated", {
      kind: "started",
      toolCallId: "tc1",
      toolName: "Bash",
      startedAt: new Date().toISOString(),
    });
    sendEvent("tool.updated", {
      kind: "progress",
      toolCallId: "tc1",
      stdoutTail: "a.txt\n",
      elapsedMs: 5,
    });
    sendEvent("tool.updated", {
      kind: "result",
      toolCallId: "tc1",
      toolName: "Bash",
      result: { output: "ok" },
      duration: 12,
    });
    sendEvent("model.streaming", { kind: "text_delta", delta: "done", assistantMessageId: "m1" });
    turnCompleted({ toolCallCount: 1 });
    return;
  }
  if (name === "tool-enrichment") {
    // 真实 live 序列（tool_call 信息量补全用例）：model.streaming(tool_call) 交付完整
    // input → tool.updated(scheduled)（不带 input，见 omitDuplicateScheduledToolInput）
    // → started → result（**不带 toolName**，桥必须按 toolCallId 回查工具名）。
    // 五个工具各跑一遍，覆盖 locations / diff 的每个分支；路径用相对路径（桥要按
    // 会话 cwd 转绝对路径）。
    turnStarted();
    const runTool = (toolCallId, toolName, input, result) => {
      sendEvent("model.streaming", {
        kind: "tool_call",
        toolCallId,
        toolName,
        input,
        assistantMessageId: "m1",
      });
      sendEvent("tool.updated", {
        kind: "scheduled",
        toolCallId,
        toolName,
        description: `${toolName} call`,
        assistantMessageId: "m1",
        inputOmitted: true,
        inputRef: "model_stream",
      });
      sendEvent("tool.updated", {
        kind: "started",
        toolCallId,
        toolName,
        startedAt: new Date().toISOString(),
      });
      sendEvent("tool.updated", { kind: "result", toolCallId, result, duration: 5 });
    };
    runTool(
      "tc-edit",
      "Edit",
      { file_path: "src/a.ts", old_string: "before", new_string: "after" },
      { output: "edited" },
    );
    runTool(
      "tc-write",
      "Write",
      { file_path: "src/b.ts", content: "fresh\n" },
      { output: "wrote" },
    );
    runTool(
      "tc-patch",
      "ApplyPatch",
      {
        patch_text: [
          "*** Begin Patch",
          "*** Update File: src/a.ts",
          "*** Move to: src/moved.ts",
          "@@",
          " keep",
          "-old",
          "+new",
          "*** Add File: src/new.ts",
          "+hello",
          "*** Delete File: src/gone.ts",
          "*** End Patch",
        ].join("\n"),
      },
      { output: "patched" },
    );
    runTool("tc-read", "Read", { file_path: "src/a.ts", offset: 7 }, { output: "line 7" });
    runTool("tc-bash", "Bash", { command: "ls" }, { output: "a.ts" });
    turnCompleted({ toolCallCount: 5 });
    return;
  }
  if (name === "tool-progress-diff") {
    // progress 的 content 是替换语义：Edit 首条带 diff、随后一条 progress，
    // 桥必须把 diff 保留在进度文本之前（否则客户端整体替换后看不到改动）。
    turnStarted();
    sendEvent("model.streaming", {
      kind: "tool_call",
      toolCallId: "tc-prog",
      toolName: "Edit",
      input: { file_path: "src/a.ts", old_string: "before", new_string: "after" },
      assistantMessageId: "m1",
    });
    sendEvent("tool.updated", {
      kind: "scheduled",
      toolCallId: "tc-prog",
      toolName: "Edit",
      description: "Edit a.ts",
      assistantMessageId: "m1",
      inputOmitted: true,
      inputRef: "model_stream",
    });
    sendEvent("tool.updated", {
      kind: "started",
      toolCallId: "tc-prog",
      toolName: "Edit",
      startedAt: new Date().toISOString(),
    });
    sendEvent("tool.updated", {
      kind: "progress",
      toolCallId: "tc-prog",
      stdoutTail: "half way\n",
      elapsedMs: 2,
    });
    sendEvent("tool.updated", {
      kind: "result",
      toolCallId: "tc-prog",
      result: { output: "done" },
      duration: 4,
    });
    turnCompleted({ toolCallCount: 1 });
    return;
  }
  if (name === "tool-snapshot-cwd") {
    // 与 tool-enrichment 同序（Edit 一次），但快照的 session.workspace.workspacePath
    // 与请求 cwd 不同：桥的 locations / diff 路径必须以**快照会话 cwd** 为基准。
    turnStarted();
    sendEvent("model.streaming", {
      kind: "tool_call",
      toolCallId: "tc-cwd",
      toolName: "Edit",
      input: { file_path: "src/a.ts", old_string: "before", new_string: "after" },
      assistantMessageId: "m1",
    });
    sendEvent("tool.updated", {
      kind: "scheduled",
      toolCallId: "tc-cwd",
      toolName: "Edit",
      description: "Edit a.ts",
      assistantMessageId: "m1",
      inputOmitted: true,
      inputRef: "model_stream",
    });
    sendEvent("tool.updated", {
      kind: "result",
      toolCallId: "tc-cwd",
      result: { output: "ok" },
      duration: 3,
    });
    turnCompleted({ toolCallCount: 1 });
    return;
  }
  if (name === "tool-out-of-order") {
    // 乱序：result 先到（终态时还不知道工具名），scheduled 后到。桥不得在终态分支
    // 写工具名缓存（否则残留一条无人清理的条目），后到的 scheduled 仍要正常建实体。
    turnStarted();
    sendEvent("tool.updated", {
      kind: "result",
      toolCallId: "tc-ooo",
      result: { output: "early" },
      duration: 1,
    });
    sendEvent("model.streaming", {
      kind: "tool_call",
      toolCallId: "tc-ooo",
      toolName: "Edit",
      input: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
      assistantMessageId: "m1",
    });
    sendEvent("tool.updated", {
      kind: "scheduled",
      toolCallId: "tc-ooo",
      toolName: "Edit",
      description: "Late schedule",
      assistantMessageId: "m1",
    });
    turnCompleted({ toolCallCount: 1 });
    return;
  }
  if (name === "permission-edit") {
    // 权限请求的 toolCall 信息量用例：Edit 的 input 带 file_path/old_string/new_string，
    // 桥要在 session/request_permission 的 toolCall 里带 name / locations / diff
    // （客户端的授权弹窗据此显示改动）。
    turnStarted();
    sendMessage({
      id: "req-edit",
      method: "interaction/requestPermission",
      params: {
        requestId: "req-edit",
        sessionId: session.id,
        turnId: "t1",
        toolCallId: "tc-edit-perm",
        toolName: "Edit",
        reason: "edit a file",
        riskLevel: "medium",
        input: { file_path: "src/a.ts", old_string: "before", new_string: "after" },
        options: [
          {
            optionId: "allow_once",
            kind: "allow_once",
            name: "Allow once",
            response: { decision: "allow" },
          },
          {
            optionId: "deny",
            kind: "deny",
            name: "Deny",
            response: { decision: "deny", reason: "rejected" },
          },
        ],
      },
    });
    return; // 收到 req-edit 的应答后在 onRequest 里续跑
  }
  if (name === "permission") {
    turnStarted();
    sendMessage({
      id: "req-1",
      method: "interaction/requestPermission",
      params: {
        requestId: "req-1",
        sessionId: session.id,
        turnId: "t1",
        toolCallId: "tc9",
        toolName: "Bash",
        reason: "run a shell command",
        riskLevel: "medium",
        input: { command: "rm -rf /tmp/x" },
        options: [
          {
            optionId: "allow_once",
            kind: "allow_once",
            name: "Allow once",
            response: { decision: "allow" },
          },
          {
            optionId: "allow_project",
            kind: "allow_project",
            name: "Always allow",
            response: {
              decision: "allow",
              permissionUpdates: [{ behavior: "allow", rule: { toolName: "Bash" } }],
            },
          },
          {
            optionId: "deny",
            kind: "deny",
            name: "Deny",
            response: { decision: "deny", reason: "rejected" },
          },
        ],
      },
    });
    return; // 收到 req-1 的应答后在 onRequest 里续跑
  }
  if (name === "permission-reannounce") {
    // M1：等待应答期间按同一业务 requestId、新协议 id 重发（bootstrap server.ts
    // 1188-1226，interaction-broker 对 permission 是 1s 起）。桥必须只转发一次。
    turnStarted();
    const requestPayload = {
      requestId: "req-reannounce",
      sessionId: activeSessionId,
      turnId: "t1",
      toolCallId: "tc9",
      toolName: "Bash",
      reason: "reannounce check",
      riskLevel: "low",
      input: { command: "ls" },
      options: [
        {
          optionId: "allow_once",
          kind: "allow_once",
          name: "Allow once",
          response: { decision: "allow" },
        },
        {
          optionId: "deny",
          kind: "deny",
          name: "Deny",
          response: { decision: "deny", reason: "rejected" },
        },
      ],
    };
    sendMessage({ id: "ra-1", method: "interaction/requestPermission", params: requestPayload });
    setTimeout(() => {
      sendMessage({ id: "ra-2", method: "interaction/requestPermission", params: requestPayload });
    }, 1000);
    return; // 收到首个 id 的应答后 continueScenarioAfterRequest 续跑
  }
  if (name === "fail") {
    turnStarted();
    sendEvent("turn.failed", {
      error: { type: "model", code: "E_MODEL", message: "model unavailable" },
      turnPhase: "model",
    });
    // 真实序列（对真实 app-server 探针实测）：turn 失败后还会发一条
    // state.updated（reason=prompt_failed，patch=完整 settings）。配置值并没有变，
    // 桥不得据此向客户端重复下发同一份 configOptions。
    sendStateUpdated("prompt_failed");
    return;
  }
  if (name === "cancel-on-stop") {
    turnStarted();
    return; // 等待 session/stop 通知
  }
  if (name === "usage-detail") {
    // 只服务 ZCODE_ACP_USAGE_LOG 旁路用例：turn.completed 的 usage 按真实 wire
    // 形状 ModelUsageSummary 构造（packages/contracts model/index.ts:575-586，
    // 生产处 core/runtime/methods/turn.ts 由 createModelUsageSummaryFromEvents
    // 生成——本回合 events 的 turn 内累计，可为 undefined）。缓存字段是
    // cacheReadTokens / cacheWriteTokens，不是 ZCodeUsage 的 cachedInput* 命名。
    turnStarted();
    sendEvent("model.streaming", { kind: "text_delta", delta: "usage turn" });
    turnCompleted({
      usage: {
        source: "provider",
        modelRequestCount: 1,
        inputTokens: 120,
        outputTokens: 34,
        totalTokens: 154,
        cacheReadTokens: 56,
        cacheWriteTokens: 7,
        reasoningTokens: 12,
        webSearchRequests: 0,
        webFetchRequests: 0,
      },
    });
    return;
  }
  if (name === "ask") {
    turnStarted();
    sendMessage({
      id: "req-2",
      method: "interaction/requestUserInput",
      params: {
        requestId: "req-2",
        sessionId: session.id,
        toolName: "AskUserQuestion",
        questions: [
          {
            question: "Which color?",
            header: "Color",
            multiSelect: false,
            options: [
              { value: "Red", label: "Red", description: "warm" },
              { value: "Blue", label: "Blue", description: "cool" },
            ],
          },
        ],
      },
    });
    return; // 收到 req-2 的应答后在 onRequest 里续跑
  }
  if (name === "exit-mid-turn") {
    turnStarted();
    // stdout flush 完成再退出，避免 turn.started 被截断。
    process.stdout.write("", () => process.exit(3));
    return;
  }
  if (name === "plan-sync") {
    turnStarted();
    // 连续三次 TodoWrite result：桥应合并为一次 session/read + 一条 plan_update。
    for (let index = 1; index <= 3; index += 1) {
      sendEvent("tool.updated", {
        kind: "result",
        toolCallId: `tc-todo-${index}`,
        toolName: "TodoWrite",
        result: {
          oldTodos: [],
          todos: TODOS_FIXTURE,
          summary: { total: 3, pending: 1, inProgress: 1, completed: 1 },
        },
        duration: 1,
      });
    }
    turnCompleted({ toolCallCount: 3 });
    return;
  }
  if (name === "plan-cleared") {
    turnStarted();
    sendEvent("tool.updated", {
      kind: "result",
      toolCallId: "tc-todo-1",
      toolName: "TodoWrite",
      result: {
        oldTodos: TODOS_FIXTURE,
        todos: [],
        summary: { total: 0, pending: 0, inProgress: 0, completed: 0 },
      },
      duration: 1,
    });
    turnCompleted();
    return;
  }
  if (name === "plan-close-race" || name === "plan-read-hang" || name === "plan-read-hang-once") {
    // 与 plan-sync 相同的触发序列；session/read 的应答行为由上面 read 分支按场景区分。
    turnStarted();
    sendEvent("tool.updated", {
      kind: "result",
      toolCallId: "tc-todo-1",
      toolName: "TodoWrite",
      result: {
        oldTodos: [],
        todos: TODOS_FIXTURE,
        summary: { total: 3, pending: 1, inProgress: 1, completed: 1 },
      },
      duration: 1,
    });
    turnCompleted({ toolCallCount: 1 });
    return;
  }
  if (name === "replay") {
    // 回放场景的回合流程（prompt 句柄迁移 / 失败窗口清理用例用）：
    // --pending-turn：回合挂起 400ms 再完成（「回合运行中 load」）；
    // 缺省：立即走一遍 text 流（验证 load 失败后该会话的实时事件恢复直发）。
    turnStarted();
    const finish = () => {
      sendEvent("model.streaming", {
        kind: "text_delta",
        delta: pendingTurn ? "late answer" : "live answer",
      });
      turnCompleted();
    };
    if (pendingTurn) {
      setTimeout(finish, 400);
      return;
    }
    finish();
    return;
  }
  if (name === "subagent") {
    turnStarted();
    // 形状对齐 core/subagent/runner.ts emitSubagentEvent 的 SubagentSpawned /
    // SubagentStopped payload（透传为 session.updated，事件名丢失）。
    sendEvent("session.updated", {
      agentId: "agent-1",
      taskId: "agent-1",
      executionId: "exec-1",
      agentType: "explore",
      childSessionId: "sess_child_1",
      description: "Explore the repo",
      prompt: "find entrypoints",
      parentToolCallId: "tc-agent-1",
      status: "running",
      allowedTools: ["Read", "Grep"],
      model: "prov/m1",
    });
    sendEvent("session.updated", {
      agentId: "agent-1",
      executionId: "exec-1",
      agentType: "explore",
      childSessionId: "sess_child_1",
      parentToolCallId: "tc-agent-1",
      status: "completed",
      totalDurationMs: 1200,
      totalToolUseCount: 3,
      totalTokens: 400,
    });
    turnCompleted();
    return;
  }
  if (name === "compact") {
    turnStarted();
    // 形状对齐 contracts/compact compactTimelinePayloadInputSchema（strict）。
    sendEvent("session.updated", {
      operationId: "op-1",
      messageId: "m-1",
      status: "started",
      trigger: "manual",
      phase: "standalone_turn",
      display: "separator",
      preCompactTokenCount: 90000,
      startedAt: Date.now(),
    });
    sendEvent("session.updated", {
      operationId: "op-1",
      messageId: "m-2",
      status: "completed",
      trigger: "manual",
      display: "separator",
      boundaryId: "b1",
      replace: true,
      postCompactTokenCount: 42000,
      summaryMessageId: "m-2",
      endedAt: Date.now(),
    });
    turnCompleted();
    return;
  }
  if (name === "background-task") {
    turnStarted();
    // 形状对齐 contracts/events/session.events.ts BackgroundTaskStartedPayload：
    // 同形反例——带 taskId/status/childSessionId/description 但不带 agentId /
    // operationId，桥不得判成子智能体或压缩。
    sendEvent("session.updated", {
      taskId: "bt-1",
      toolCallId: "tc-bt",
      toolName: "Bash",
      taskKind: "bash",
      childSessionId: "sess_bg_child",
      description: "long running",
      status: "running",
      command: "sleep 100",
    });
    turnCompleted();
    return;
  }
  if (name === "runtime-headers") {
    turnStarted();
    sendRuntimeHeadersRequest("rh-1");
    // 防御性覆盖（S4）：真实 app-server 发该请求时不传 reannounceIntervalMs
    // （bootstrap provider-runtime-headers.ts:34-58），当前不会重发；这里仍按 1s
    // 重发（bootstrap server.ts 1188-1226 的重发机制形状），锁定桥「复用同一 requestId
    // 去重机制、重发也不重复调通道」的防线，防线上 id 对不上时行为退化。
    setTimeout(() => sendRuntimeHeadersRequest("rh-2"), 1000);
    return; // 收到首个 id 的应答后 continueScenarioAfterRequest 结算
  }
  // 未知场景：保持安静，让测试超时显式失败。
}

// interaction/requestProviderRuntimeHeaders 的 params 形状照
// zcodeProviderRuntimeHeadersRequestParamsSchema（strict）构造：requestId/sessionId/
// turnId?/workspace(zcodeWorkspaceRefSchema)/modelSelection(providerId+modelId 必填)/
// providerId/accountAccess?/reason(model-request 枚举)。
function runtimeHeadersParams() {
  return {
    requestId: "rh-1",
    sessionId: activeSessionId,
    turnId: "t1",
    workspace: { workspacePath: "/tmp/fake", workspaceKey: "fake" },
    modelSelection: { providerId: "prov", modelId: "m1" },
    providerId: "prov",
    accountAccess: {
      type: "zhipu-account",
      accountType: "zai",
      mode: "start-plan",
      entitled: true,
    },
    reason: "model-request",
  };
}

function sendRuntimeHeadersRequest(id) {
  sendMessage({
    id,
    method: "interaction/requestProviderRuntimeHeaders",
    params: runtimeHeadersParams(),
  });
}

function continueScenarioAfterRequest(name) {
  if (name === "permission-edit") {
    // 与 permission 同路的结算：把应答序列化进 text_delta 便于客户端断言。
    sendEvent("model.streaming", {
      kind: "text_delta",
      delta: JSON.stringify(answers["req-edit"]),
    });
    turnCompleted({ toolCallCount: 1 });
  } else if (name === "permission") {
    // 把桥回传的应答序列化进 text_delta，让集成测试能从 ACP 客户端侧观察到
    // 「假 app-server 实际收到的应答」（turn.completed payload 不会被桥透传）。
    sendEvent("model.streaming", { kind: "text_delta", delta: JSON.stringify(answers["req-1"]) });
    turnCompleted({ toolCallCount: 1 });
  } else if (name === "permission-reannounce") {
    // 应答到达后延迟到重发窗口之后（1s 重发 + 余量）再结算，保证测试观察到
    // 「重发已被桥处理（去重或转发）」之后的最终状态。
    setTimeout(() => {
      sendEvent("model.streaming", {
        kind: "text_delta",
        delta: JSON.stringify(answers["ra-1"]),
      });
      turnCompleted({ toolCallCount: 1 });
    }, 1300);
  } else if (name === "ask") {
    sendEvent("model.streaming", { kind: "text_delta", delta: JSON.stringify(answers["req-2"]) });
    turnCompleted();
  } else if (name === "runtime-headers") {
    // 应答到达后延迟到重发窗口（1s）之后结算，保证测试观察到「重发已被桥处理
    // （去重）」之后的最终状态，与 permission-reannounce 的时序约定一致。
    setTimeout(() => {
      sendEvent("model.streaming", {
        kind: "text_delta",
        delta: JSON.stringify(answers["rh-1"]),
      });
      turnCompleted();
    }, 1300);
  }
}

const { createInterface } = await import("node:readline");

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined || id === null) {
    // 通知：session/stop（取消）等。
    if (method === "session/stop" && scenarioName === "cancel-on-stop") {
      // 先发一条可观察的 chunk，确证 session/stop 到达（否则只有 10s 兜底能解释
      // cancelled，测试会因超时失败）。
      sendEvent("model.streaming", { kind: "text_delta", delta: "stopping" });
      turnCompleted({
        resultType: "cancelled",
        response: "",
        tokenCount: 0,
        usage: undefined,
        toolCallCount: 0,
        duration: 0,
      });
    }
    return;
  }
  // 桥对反向请求的应答：{ id, result } / { id, error }（ZCodeAppServerClient.respond）。
  if (message.result !== undefined || message.error !== undefined) {
    answers[id] = message.error !== undefined ? { error: message.error } : message.result;
    continueScenarioAfterRequest(scenarioName);
    return;
  }
  if (method === "session/create") {
    // probeAnswered：宿主 prepareAppServer 探针已应答的次数。桥必须等 prepare
    // 完成再放行 create；探针延迟 200ms 应答，不等待的实现在 create 到达时
    // 该标志仍为 0，顺序用例据此区分「await prepare」与「fire-and-forget」。
    receivedRequests.push({ id, method, params, probeAnswered: probeAnsweredCount });
    // 不 echo：桥收到 create 响应后才把会话入表，此时发的事件会被丢弃。
    // 真实 create 响应是全量 snapshot（settings 必填，server-operations.ts:1277-1283）。
    sendResult(id, { ...snapshotFixture(), sessionId: session.id });
    return;
  }
  if (method === "session/subscribe") {
    receivedRequests.push({ id, method, params });
    echoRequests(); // 此刻会话已入表，create 的记录随之带回。
    sendResult(id, { sessionId: session.id, eventSeq: 0, events: [] });
    return;
  }
  if (method === "session/read") {
    receivedRequests.push({ id, method, params });
    echoRequests();
    // session-mgmt-read-fail：read 报错（fork 前置读取失败 → 桥包 -32603 的用例）。
    if (scenarioName === "session-mgmt-read-fail") {
      sendError(id, "session unavailable: read failed", -32004);
      return;
    }
    // replay 场景：模拟 read 的 await 期间到达的实时增量（回放缓冲窗口用例断言
    // 「历史在前、实时在后」——无缓冲的实现在这里直发，会排到历史之前）。
    if (scenarioName === "replay") {
      sendEvent("model.streaming", { kind: "text_delta", delta: "live during read" });
    }
    // sess_read_fail：read 报错（load 回退冷路径用例；resume 对该 id 正常）。
    // sess_both_fail：read 与 resume 都报错（回退也失败的 load 失败用例；resume 对
    // 该 id 第一次成功——冷 load 进表，之后报错）。
    if (scenarioName === "replay" && params && params.sessionId === "sess_read_fail") {
      sendError(id, "session unavailable: sess_read_fail", -32004);
      return;
    }
    if (scenarioName === "replay" && params && params.sessionId === "sess_both_fail") {
      sendError(id, "session unavailable: sess_both_fail", -32004);
      return;
    }
    // plan-close-race：延迟 400ms 应答（桥的 flush 会在途等待；测试在 150ms 时
    // close 会话，覆盖「read 在途时 close」的竞态）。
    // plan-read-hang：永不应答（prompt 结算只能靠 PLAN_SYNC_FLUSH_TIMEOUT_MS 上限）。
    // plan-read-hang-once：仅首次永不应答，之后正常（覆盖「flush 超时 forget 条目
    // 后，下一次 TodoWrite 能重建条目并恢复同步」）。
    if (scenarioName === "plan-close-race") {
      setTimeout(() => sendResult(id, snapshotFixture()), 400);
      return;
    }
    if (scenarioName === "plan-read-hang") {
      return;
    }
    if (scenarioName === "plan-read-hang-once") {
      planReadHangOnceCount += 1;
      if (planReadHangOnceCount === 1) return;
      sendResult(id, snapshotFixture());
      return;
    }
    sendResult(id, snapshotFixture());
    return;
  }
  if (method === "session/resume") {
    receivedRequests.push({ id, method, params });
    // 特定 sessionId 模拟「会话不存在」，供 load 失败路径断言。
    echoRequests();
    if (params && params.sessionId === "sess_resume_fail") {
      sendError(id, "session not found: sess_resume_fail");
    } else if (scenarioName === "replay" && params && params.sessionId === "sess_both_fail") {
      // 冷 load（第一次 resume）成功、之后的 resume（read 失败后的回退）报错。
      bothFailResumeCount += 1;
      if (bothFailResumeCount > 1) {
        sendError(id, "session not found: sess_both_fail");
        return;
      }
      activeSessionId = params.sessionId;
      sendResult(id, snapshotFixture());
    } else {
      if (params && typeof params.sessionId === "string") {
        activeSessionId = params.sessionId;
      }
      sendResult(id, snapshotFixture());
    }
    return;
  }
  if (method === "session/list") {
    receivedRequests.push({ id, method, params });
    // 只有带 workspace 的查询按 workspacePath 过滤（真实 SQL 层精确相等）；无
    // workspace 列出全部。echo 让用例断言桥实际发来的 workspace 与 limit。
    echoRequests();
    // sessionIds 查询（session/delete 的「无法确认」复查走这条）：按 id 逐个取
    // 持久化行（server-operations.ts listSessions 的 params.sessionIds 分支），
    // 与 workspace 过滤互斥、不掺内存里已加载的会话，且**过滤已软删除的行**。
    if (params && Array.isArray(params.sessionIds)) {
      const wanted = new Set(params.sessionIds);
      // -malformed：复查响应形状畸形（sessions 不是数组）——桥必须 fail-closed 回
      // -32603，不能当成「查不到 → 已删除」。只对该场景生效。
      if (scenarioName === "session-delete-ack-query-unavailable-malformed") {
        sendResult(id, { sessions: "nope" });
        return;
      }
      // -still-exists：模拟「冷恢复失败但会话仍在」——把请求的 id 合成一条持久行
      // 返回（该 id 本不在 LIST_SESSIONS_FIXTURE 里），桥据此必须 -32603。
      const synthesized =
        scenarioName === "session-delete-ack-query-unavailable-still-exists"
          ? [...wanted].map((id) => ({
              sessionId: id,
              workspace: { workspacePath: "/tmp/list-ws", workspaceKey: "list-ws" },
            }))
          : [];
      sendResult(id, {
        sessions: [
          ...LIST_SESSIONS_FIXTURE.filter((entry) => wanted.has(entry.sessionId)),
          ...synthesized,
        ],
      });
      return;
    }
    const workspacePath = params && params.workspace ? params.workspace.workspacePath : undefined;
    sendResult(id, {
      sessions: workspacePath
        ? LIST_SESSIONS_FIXTURE.filter(
            (entry) => entry.workspace && entry.workspace.workspacePath === workspacePath,
          )
        : LIST_SESSIONS_FIXTURE,
    });
    return;
  }
  if (method === "v4/command") {
    receivedRequests.push({ id, method, params });
    echoRequests();
    // session/delete 的 ACK 分支（形状对齐 commandAckSchema，command.ts:567-580）。
    // 成功时 handler 返回 undefined → ACK 没有 result 字段（v4-gateway.ts:2658-2667
    // 注释「同步等待终态」）；失败分支的 reasonCode 取自 command-inbox 的映射。
    const commandId = params && params.commandId;
    if (scenarioName === "session-delete-ack-failed") {
      sendResult(id, {
        commandId,
        status: "failed",
        reasonCode: "fault.command.executionFailed",
        message: "deleteSession failed in fixture",
        revisionAtDecision: 1,
      });
      return;
    }
    if (
      scenarioName === "session-delete-ack-query-unavailable" ||
      scenarioName === "session-delete-ack-query-unavailable-still-exists" ||
      scenarioName === "session-delete-ack-query-unavailable-malformed"
    ) {
      // command-inbox.ts 的 queryUnavailableAck：没有 message，只有 reasonCode。
      // 它会由 prepareDecision 的**任何**异常兜底产生（notFound / resumeFailed /
      // stopping / 账本读错），因此桥必须再查一次持久化事实才能收口。
      // - -query-unavailable：会话确实已不在 → 复查 list 返回空 → 桥成功；
      // - -still-exists：会话仍在（模拟冷恢复失败）→ 复查 list 仍有 → 桥必须 -32603。
      // 复查的实现是 session/list { sessionIds }，由下面的 list 分支按场景过滤。
      sendResult(id, {
        commandId,
        status: "failed",
        reasonCode: "fault.command.queryUnavailable",
        revisionAtDecision: 1,
      });
      return;
    }
    if (scenarioName === "session-delete-ack-rejected") {
      sendResult(id, {
        commandId,
        status: "rejected",
        reasonCode: "proto.invalidPayload",
        message: "invalid deleteSession envelope",
        revisionAtDecision: 0,
      });
      return;
    }
    sendResult(id, { commandId, status: "accepted", revisionAtDecision: 1 });
    return;
  }
  if (method === "session/fork") {
    receivedRequests.push({ id, method, params });
    echoRequests();
    // session-fork-busy：模拟 app-server 的 turn 进行中拒绝（bootstrap
    // ensureNoActiveTurn → -32010 "Cannot fork while a prompt is running"）。
    if (scenarioName === "session-fork-busy") {
      sendError(id, "Cannot fork while a prompt is running", -32010);
      return;
    }
    // session-fork-unloaded：模拟 app-server 侧会话未激活（forkSession 的
    // requireSession → -32004 "Session is not active: <id>"）。桥把 code 丢掉后
    // 统一包 -32603，必须补一句「先 session/load」的恢复提示。
    if (scenarioName === "session-fork-unloaded") {
      sendError(id, `Session is not active: ${params && params.sessionId}`, -32004);
      return;
    }
    // 真实响应：{ forkedSessionId, snapshot }（zcodeSessionForkResultSchema）。
    // 新会话已在 app-server 侧加载，后续事件经 activeSessionId 跟随 session/send。
    activeSessionId = FORKED_SESSION_ID;
    sendResult(id, {
      forkedSessionId: FORKED_SESSION_ID,
      parentSessionId: session.id,
      response: "forked",
      snapshot: forkSnapshotFixture(),
    });
    return;
  }
  if (method === "session/setMode") {
    receivedRequests.push({ id, method, params });
    echoRequests();
    // mode=guarded 模拟 app-server 拒绝，供 set_mode 失败路径断言。
    if (params && params.mode === "guarded") {
      sendError(id, "mode rejected by fixture");
      return;
    }
    if (settingsState) {
      settingsState.mode = { ...settingsState.mode, current: params.mode };
    }
    // 真实序列：afterStateMutation 先 emit state.updated 再返回响应。
    sendStateUpdated("mode_changed");
    sendResult(id, snapshotFixture());
    return;
  }
  if (method === "session/setModel") {
    receivedRequests.push({ id, method, params });
    echoRequests();
    // --slow-bind 时不记住绑定：settingsState 恒缺 current，后续每次 new/load 都会
    // 重新触发 bindSessionModelIfUnbound → setModel（延迟应答用例依赖这一点；否则
    // session/new 的绑定污染共享 settingsState，load 快照带 current 就不再绑定）。
    if (settingsState && !slowBind) {
      settingsState.model = { ...settingsState.model, current: params.model };
    }
    const respond = () => {
      sendStateUpdated("model_changed");
      sendResult(id, snapshotFixture());
    };
    // --slow-bind：延迟应答，让 bindSessionModelIfUnbound 的 await 跨过回放窗口的
    // flush 时刻（available_commands_update 重排用例）。
    if (slowBind) {
      setTimeout(respond, 80);
      return;
    }
    respond();
    return;
  }
  if (method === "session/setThoughtLevel") {
    receivedRequests.push({ id, method, params });
    echoRequests();
    if (settingsState) {
      settingsState.thoughtLevel = {
        ...settingsState.thoughtLevel,
        current: params.thoughtLevel,
      };
    }
    sendStateUpdated("thought_level_changed");
    sendResult(id, snapshotFixture());
    return;
  }
  if (method === "session/close") {
    receivedRequests.push({ id, method, params });
    echoRequests();
    sendResult(id, { closed: true });
    return;
  }
  if (method === "session/send") {
    receivedRequests.push({ id, method, params });
    echoRequests();
    if (params && typeof params.sessionId === "string") {
      activeSessionId = params.sessionId;
    }
    sendResult(id, { sessionId: activeSessionId, accepted: true, stateRevision: 1 });
    runScenario(scenarioName);
    return;
  }
  // 宿主 prepareAppServer 探针等自定义方法：记录进 receivedRequests（subscribe 时
  // 经 echo 通道带回，桥在 create 之前发的 echo 事件会被丢弃）并成功应答。
  // 探针延迟 200ms 应答，让「等 prepare 完成」在 create 的 probeAnswered 标志上可观察。
  if (method === "host/probe") {
    receivedRequests.push({ id, method, params });
    setTimeout(() => {
      probeAnsweredCount += 1;
      sendResult(id, { probed: true });
    }, 200);
    return;
  }
  // 其它请求一律 method not found（-32601），桥侧按 pending reject。
  sendError(id, `not handled: ${String(method)}`, -32601);
});
rl.on("close", () => {
  process.stdout.write("", () => process.exit(0));
});
