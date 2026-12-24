// 假 zcode app-server：集成测试用（tests/acp-bridge-flow.test.ts 等）。
// 协议形状与真实 app-server 一致：NDJSON over stdio、JSON-RPC 风格但无 jsonrpc
// 字段（ZCodeAppServerClient.consume 的解析约定）；事件通知为
// { method: "session/event", params: { eventId, sessionId, seq, timestamp, type, payload } }
// （bootstrap server-operations.ts sendProtocolSessionEvent 的 envelope）。
// 用法：node fake-app-server.mjs --scenario <name> [--settings <name>]
// 场景：text | thought+tool | permission | fail | cancel-on-stop | ask | exit-mid-turn
//       | usage-detail | title-updated（session.titleUpdated → session_info_update）
//       | late-terminal-after-timeout / late-terminal-before-retry-start
//         （R3：兜底超时后迟到的旧回合 cancelled 终态；后者让新回合的 turn.started
//         晚于旧终态到达，覆盖「占位未绑定即收到旧终态」的窗口）
//       | delayed-turn-start（P5：回合延迟 800ms 才启动，启动后直到 session/stop 才
//         结束；回合未启动时到达的 stop 只回 {}，覆盖「取消早于回合启动」的窗口）
//       | session-mgmt（session/list + session/fork）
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
//       | malformed-event（session/event 的 params 为 null / {}：桥的回调总闸与
//         对象守卫都必须吞掉，随后的正常回合照常结算）
//       | ignore-sigterm（忽略 SIGTERM 并挂住：验证 kill() 的 SIGKILL 升级）
//       | send-rejected（session/send 回 -32010：桥必须把原因带给客户端）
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

// --pid-file <绝对路径>（F1/F8d）：启动时同步写入自身 pid——用例据此证明
// 「子进程到底有没有被构造」（spawn 窗口内 dispose）与「SIGTERM 被忽略后是否
// 被 SIGKILL 回收」。同步写避免用例读到空文件；写失败不影响回放行为。
const pidFileName = (() => {
  const index = process.argv.indexOf("--pid-file");
  return index >= 0 ? (process.argv[index + 1] ?? "") : "";
})();
if (pidFileName) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(pidFileName, String(process.pid));
}

// ignore-sigterm（F8d）：忽略 SIGTERM 并挂住，直到被 SIGKILL——验证 kill() 的
// SIGKILL 升级（只发 SIGTERM 的实现永远回收不掉）。stdin 的 close 处理器（文件末尾
// 的 rl.on("close") → exit(0)）也必须挡住：桥的 kill() 先 stdin.end()，不挡的话
// 子进程会因为 EOF 自己正常退出，SIGTERM 被忽略也照样"消失"，用例变成假绿。
const ignoreSigterm = scenarioName === "ignore-sigterm";
if (ignoreSigterm) {
  process.on("SIGTERM", () => {});
  // 挂住事件循环：stdin EOF 之后如果没有任何活跃句柄，node 会自然退出（不是显式
  // exit），SIGKILL 升级就永远观察不到。ref 的 interval 是这里唯一的目的。
  setInterval(() => {}, 60_000);
}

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
    scenarioName === "plan-close-reopen" ||
    scenarioName === "plan-read-hang" ||
    scenarioName === "plan-read-hang-once" ||
    scenarioName === "plan-reload-race"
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
// plan-reload-race：session/read 次数（首次是 plan 同步的读取、之后是 load 的回退探测）。
let planReloadRaceReadCount = 0;
// sess_both_fail 已收到的 session/resume 次数（首次成功、之后报错的判定依据）。
let bothFailResumeCount = 0;
// 宿主 prepareAppServer 探针已应答次数（session/create 记录携带，见 create 分支）。
let probeAnsweredCount = 0;
// send-rejected：首次 session/send 以 -32010 拒绝，之后正常（F2 用例第二次 prompt）。
let sendRejectedOnce = true;
// hang-then-retry：已收到的 session/send 次数（首次挂起、第二次正常结算）。
let sendCount = 0;
// replay-subscribe-window：下一次 session/subscribe 应答前先发终态与工具结果。
let subscribeWindowArmed = false;
// 已收到的 session/subscribe 次数（replay-subscribe-window 判定第二次 = 回退激活）。
let subscribeCount = 0;
// rollback-with-pending-prompt：回退激活的 subscribe 只报错一次（避免重试路径重复命中）。
let rollbackSubscribeRejected = false;

function sendMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * 回合 id 计数（R3）：turnStarted / turnCompleted / turnFailed 统一带信封顶层的
 * turnId——同一回合同一个 id、不同回合互不相同（真实 wire 实测：信封键集含
 * turnId，started 与终态的 turnId 相同；payload.turnNumber 被取消的回合不计数，
 * 不可靠）。turnStarted 开新回合并记下当前 id，终态沿用当前 id。
 * 直接 sendEvent("turn.completed", …) 的场景不带 turnId，走「无归属信息」的旧路径。
 */
let currentTurnId = "";
let turnSeq = 0;

function sendEvent(type, payload, turnId) {
  session.seq += 1;
  sendMessage({
    method: "session/event",
    params: {
      eventId: `ev-${session.seq}`,
      sessionId: activeSessionId,
      seq: session.seq,
      timestamp: Date.now(),
      ...(turnId ? { turnId } : {}),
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
  turnSeq += 1;
  currentTurnId = `turn-${turnSeq}`;
  sendEvent("turn.started", { turnId: currentTurnId }, currentTurnId);
}

function turnCompleted(overrides = {}) {
  sendEvent(
    "turn.completed",
    {
      response: "ok",
      tokenCount: 15,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      toolCallCount: 0,
      duration: 100,
      resultType: "success",
      ...overrides,
    },
    currentTurnId || undefined,
  );
}

/** 终态失败（R3 同样的归属口径：沿用当前回合 id）。 */
function turnFailed(payload) {
  sendEvent("turn.failed", payload, currentTurnId || undefined);
}

/** 反向请求的应答缓存（permission/ask 场景把它带进 turn.completed 验证回传链路）。 */
const answers = {};

/**
 * late-terminal-after-timeout / late-terminal-before-retry-start（R3）：首个回合被桥
 * session/stop 掉之后，延迟 100ms 补发该回合的 cancelled 终态（带旧 turnId）。
 * 旧回合 id 在这里暂存，通知分支用它。
 */
let pendingStaleTurnId = "";

/**
 * delayed-turn-start（P5）：回合收到 session/send 后延迟 800ms 才启动。turn.started
 * 发出后置位；stop 分支据此区分「回合未启动时到达的 stop」（与真实 stopSession 一致：
 * 没有 activeAbortController 就只回 {}、不发终态，也不记住这次停止）与「回合已启动
 * 后到达的 stop」（回本回合的 cancelled 终态）。
 */
const DELAYED_TURN_START_MS = 800;
let delayedTurnRunning = false;

function runScenario(name) {
  if (
    name === "text" ||
    name === "send-rejected" ||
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
  if (name === "title-updated") {
    // 会话标题生成（bootstrap session-mapper.ts:1514 把 titleUpdated 映射为
    // session.titleUpdated 事件）→ 桥折叠成 session_info_update。标题在回合
    // 进行中到达，随后正常走正文与终态。
    turnStarted();
    sendEvent("session.titleUpdated", {
      title: "Renamed conversation",
      previousTitle: "",
      source: "generated",
    });
    sendEvent("model.streaming", {
      kind: "text_delta",
      delta: "renamed",
      assistantMessageId: "m1",
    });
    turnCompleted();
    return;
  }
  if (name === "fail") {
    turnStarted();
    turnFailed({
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
  if (name === "replay-timeout-no-terminal") {
    // R1：load 回退成功后终态**永不到来**（收到 session/stop 也不回终态）——复现
    // 「继承后由兜底计时器结算 → 会话被永久锁死」：兜底 reject 后同会话再 prompt
    // 必须能正常进行（旧实现回 "a prompt is already running"）。第二次 send 200ms
    // 后正常完成，让用例能断言「新回合真的跑完了」。
    if (sendCount === 1) {
      turnStarted();
      return;
    }
    turnStarted();
    setTimeout(() => {
      sendEvent("model.streaming", { kind: "text_delta", delta: "second turn ok" });
      turnCompleted();
    }, 200);
    return;
  }
  if (name === "rollback-with-pending-prompt") {
    // R1 回滚变体：load 回退的 subscribe 在 500ms 后才报错（兜底 300ms 先触发），
    // 回滚把新条目恢复为继承源。旧实现在兜底回调里只清闭包中的旧 state，新条目
    // 的占位被回滚搬回继承源 → 该会话此后每个 prompt 都回 already running。
    // 重新激活失败后会话仍是原来的（承自 session/new 的）条目，第二次 send 正常完成。
    if (sendCount === 1) {
      turnStarted();
      return;
    }
    turnStarted();
    setTimeout(() => {
      sendEvent("model.streaming", { kind: "text_delta", delta: "second turn ok" });
      turnCompleted();
    }, 200);
    return;
  }
  if (name === "late-terminal-after-timeout") {
    // R3：F3 兜底超时转发 session/stop 后，app-server **延迟 100ms** 才补发旧回合的
    // cancelled 终态（带旧回合的 turnId，见通知分支的 pendingStaleTurnId）；客户端
    // 在超时后立刻重试，第二次 send 走新回合（新 turnId）并在 120ms 后正常完成。
    // 旧实现里迟到的旧终态会把新占位结算成 cancelled。
    if (sendCount === 1) {
      turnStarted();
      pendingStaleTurnId = currentTurnId;
      return;
    }
    turnStarted();
    setTimeout(() => {
      sendEvent("model.streaming", { kind: "text_delta", delta: "retry ok" });
      turnCompleted();
    }, 120);
    return;
  }
  if (name === "late-terminal-before-retry-start") {
    // R3 第二形态：与 late-terminal-after-timeout 相同的旧终态迟到，但第二次 send 时
    // 新回合的 turn.started **推迟 150ms**（旧终态在 100ms 到达）——即「新占位已落下、
    // 尚未绑定回合」的窗口。修复前的占位未绑定分支直接维持旧行为，会把新 prompt
    // 结算成旧回合的 cancelled；修复后按 state.turnId 判为陈旧终态整条忽略。
    if (sendCount === 1) {
      turnStarted();
      pendingStaleTurnId = currentTurnId;
      return;
    }
    setTimeout(() => {
      turnStarted();
      // 60ms 后完成：turn.started（150ms）+ 60ms = 210ms，早于测试缩短后的新 prompt
      // 兜底 300ms，留出足够的余量。
      setTimeout(() => {
        sendEvent("model.streaming", { kind: "text_delta", delta: "retry ok" });
        turnCompleted();
      }, 60);
    }, 150);
    return;
  }
  if (name === "delayed-turn-start") {
    // P5：回合延迟 800ms 才启动，启动后一直运行、直到收到 session/stop 才结束
    // （终态在 stop 分支发出）。客户端在延迟窗口内取消时，桥立刻发出的 stop 是
    // 空操作——桥必须在本回合的 turn.started 到达时补发一次，否则只能等取消兜底。
    setTimeout(() => {
      turnStarted();
      delayedTurnRunning = true;
      sendEvent("model.streaming", {
        kind: "text_delta",
        delta: "working",
        assistantMessageId: "m1",
      });
    }, DELAYED_TURN_START_MS);
    return;
  }
  if (name === "replay-subscribe-window") {
    // F4：load 回退冷路径的「入表之后、activate 返回之前」窗口。回合挂起（不自己
    // 结算），终态与工具结果由第二次 session/subscribe 的应答前一刻发出（见
    // subscribe 分支的 subscribeWindowArmed）——旧实现的运行态迁移在 activate
    // 返回之后才做，这窗口内的终态落在空 state 上被丢弃（prompt 只能等兜底超时、
    // 工具结果丢工具名）。
    turnStarted();
    sendEvent("model.streaming", {
      kind: "tool_call",
      toolCallId: "tc-window",
      toolName: "Bash",
      input: { command: "ls" },
      assistantMessageId: "m1",
    });
    sendEvent("tool.updated", {
      kind: "scheduled",
      toolCallId: "tc-window",
      toolName: "Bash",
      description: "List files",
      assistantMessageId: "m1",
    });
    return; // 终态由 subscribe 窗口发出
  }
  if (name === "hang-then-retry") {
    // F3：首次回合永不结算（收到 session/stop 也不回终态——模拟 app-server 不理会
    // 取消）；第二次 send 200ms 后正常完成（早于测试缩短后的新 prompt 兜底 300ms，
    // 晚于 cancel 请求——残留的取消计时器若还在就会把这一轮结算成 cancelled）。
    if (sendCount === 1) {
      turnStarted();
      return;
    }
    turnStarted();
    setTimeout(() => {
      sendEvent("model.streaming", { kind: "text_delta", delta: "retry done" });
      turnCompleted();
    }, 200);
    return;
  }
  if (name === "malformed-event") {
    // F6 第一层（通知）：session/event 的 params 为 null / 空对象。旧实现直接读
    // envelope.sessionId，对 null 抛 TypeError；调用点在子进程 stdout 的 data
    // 回调里，异常直穿宿主进程（stdio 宿主下桥进程死、WS 宿主下整个 Web server
    // 崩溃）。修复后：null 被入口对象守卫丢弃、空对象走不进会话表，两条都只是
    // 静默跳过。
    sendMessage({ method: "session/event", params: null });
    sendMessage({ method: "session/event", params: {} });
    // F6 第二层（反向请求）：interaction/requestPermission 的 params 为 null 会在
    // 处理器内部抛 TypeError（读 record.options）。这是 consume 里 request 回调
    // 总闸的验证点——异常必须被吞掉并记日志，而不是变成 uncaught exception。
    sendMessage({ id: "req-malformed", method: "interaction/requestPermission", params: null });
    // 回合完成之后再等一拍，让桥的 -32603 错误应答先落到 answers（R4c 用例据此
    // 断言 app-server 真的收到了应答，而不只是桥吞掉了异常）。
    setTimeout(() => {
      turnStarted();
      sendEvent("model.streaming", {
        kind: "text_delta",
        delta: JSON.stringify({ tag: "malformed-reply", reply: answers["req-malformed"] }),
      });
      turnCompleted();
    }, 50);
    return;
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
  if (name === "plan-close-reopen" && sendCount > 1) {
    // P2：close → 冷 load 之后的回合只 started、不结算。上一回合的终态正卡在 plan
    // 同步的 flush 等待里（read 延迟 400ms）；迟到的 finalizeTurn 若拿旧终态结算
    // 当前条目，这个新 prompt 会在 flush 完成时被错误地 end_turn。
    turnStarted();
    return;
  }
  if (
    name === "plan-close-race" ||
    name === "plan-close-reopen" ||
    name === "plan-read-hang" ||
    name === "plan-read-hang-once" ||
    name === "plan-reload-race"
  ) {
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
  // session/stop 的分发与真实 app-server 一致：只有**带 id 的请求**才被处理——回 {}
  // （bootstrap server-operations.ts stopSession）并按场景发终态；带 id 的控制请求还
  // 旁路串行队列（transport.ts shouldBypassProcessingQueue），回合正在跑也能立即进入。
  // 通知形式的 stop（「有 method 无 id」的帧）被真实 app-server 直接忽略（server.ts
  // handleMessage，日志 zcode_protocol.notification.ignored），这里同样不处理——但
  // 仍记进 receivedRequests 并 echo（id: null），让用例能断言「桥没有再发通知形式的
  // stop」（旧实现正是发通知，app-server 上的回合从没真正停过）。
  const isStopRequest = id !== undefined && id !== null && method === "session/stop";
  if (id === undefined || id === null || isStopRequest) {
    if (method === "session/stop") {
      receivedRequests.push({
        id: id ?? null,
        method,
        params,
        // delayed-turn-start：记下 stop 到达时回合是否已启动（用例据此断言第二次
        // stop 晚于 turn.started）。其它场景不带该字段，记录形状不变。
        ...(scenarioName === "delayed-turn-start" ? { turnRunning: delayedTurnRunning } : {}),
      });
      echoRequests();
      if (isStopRequest) sendResult(id, {});
    }
    if (
      isStopRequest &&
      (scenarioName === "late-terminal-after-timeout" ||
        scenarioName === "late-terminal-before-retry-start")
    ) {
      // R3：兜底超时转发 session/stop 之后，延迟 100ms 才补发旧回合的 cancelled
      // 终态（旧 turnId）——客户端此刻已经重试。after-timeout 变体里新占位已绑定
      // 新 turnId；before-retry-start 变体里新回合的 turn.started 还没到，占位未绑定。
      const staleTurnId = pendingStaleTurnId;
      pendingStaleTurnId = "";
      setTimeout(() => {
        sendEvent(
          "turn.completed",
          {
            response: "",
            tokenCount: 0,
            usage: undefined,
            toolCallCount: 0,
            duration: 0,
            resultType: "cancelled",
          },
          staleTurnId || undefined,
        );
      }, 100);
    }
    if (isStopRequest && scenarioName === "cancel-on-stop") {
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
    if (isStopRequest && scenarioName === "delayed-turn-start" && delayedTurnRunning) {
      // 回合已启动：回本回合的 cancelled 终态。回合尚未启动时不到这里——只回了上面
      // 的 {}（真实 stopSession 在 activeAbortController 建立之前是空操作）。
      delayedTurnRunning = false;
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
    subscribeCount += 1;
    // replay-subscribe-window：**回合已开始**之后的第一次 subscribe 就是 load 回退
    // 冷路径的重新激活（session/new 与首次冷 load 的 subscribe 都在 send 之前）。
    if (scenarioName === "replay-subscribe-window" && sendCount > 0 && !subscribeWindowArmed) {
      subscribeWindowArmed = true;
    }
    echoRequests(); // 此刻会话已入表，create 的记录随之带回。
    // subscribe-rejected（F5）：session/subscribe 报错——activate 在入表之后失败，
    // 桥必须回滚会话表（否则留下一个没有 settings、未绑定模型的半激活条目）。
    if (scenarioName === "subscribe-rejected") {
      sendError(id, "subscribe rejected by fixture", -32000);
      return;
    }
    // rollback-with-pending-prompt（R1 回滚变体）：回合已开始之后的 subscribe 延迟
    // 500ms 再报错——测试缩短后的 prompt 兜底 300ms 先触发，覆盖「兜底结算发生在
    // 回滚之前」的窗口。判定：会话上已有 send（回合在跑），且只触发一次（回退激活
    // 的那次 subscribe；冷 load 的 subscribe 在 send 之前，不会命中）。
    if (
      scenarioName === "rollback-with-pending-prompt" &&
      sendCount > 0 &&
      !rollbackSubscribeRejected
    ) {
      rollbackSubscribeRejected = true;
      setTimeout(() => sendError(id, "subscribe rejected by fixture", -32000), 500);
      return;
    }
    // replay-subscribe-window（F4）：回退冷路径的 activate 在应答 subscribe 之前就
    // 把新 state 入表；这里**先发回合终态与工具结果、再应答 subscribe**，把终态
    // 精确落在「入表之后、activate 返回之前」的窗口内（旧实现的迁移在 activate
    // 返回之后才做，这窗口内的终态与工具结果会落在空 state 上被丢弃）。
    if (subscribeWindowArmed) {
      subscribeWindowArmed = false;
      sendEvent("tool.updated", {
        kind: "result",
        toolCallId: "tc-window",
        result: { output: "ok" },
        duration: 5,
      });
      turnCompleted({ toolCallCount: 1 });
    }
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
    // replay-subscribe-window（F4）：回退路径的触发条件——第二次 load 的 read 报错。
    // 只对 sess_read_fail 生效（第一次 load 走冷路径不受影响），且第一次 read 之后
    // 的每次 read 都报错（与 replay 场景同形态）。
    if (
      (scenarioName === "replay-subscribe-window" ||
        scenarioName === "replay-timeout-no-terminal" ||
        scenarioName === "rollback-with-pending-prompt") &&
      params &&
      params.sessionId === "sess_read_fail"
    ) {
      sendError(id, "session unavailable: sess_read_fail", -32004);
      return;
    }
    if (scenarioName === "replay" && params && params.sessionId === "sess_both_fail") {
      sendError(id, "session unavailable: sess_both_fail", -32004);
      return;
    }
    // plan-close-race：延迟 400ms 应答（桥的 flush 会在途等待；测试在 150ms 时
    // close 会话，覆盖「read 在途时 close」的竞态）。plan-close-reopen 同样的延迟：
    // close 之后冷 load 并发新 prompt，覆盖「flush 等待期间条目被 close → 重开换代」。
    // plan-read-hang：永不应答（prompt 结算只能靠 PLAN_SYNC_FLUSH_TIMEOUT_MS 上限）。
    // plan-read-hang-once：仅首次永不应答，之后正常（覆盖「flush 超时 forget 条目
    // 后，下一次 TodoWrite 能重建条目并恢复同步」）。
    if (scenarioName === "plan-close-race" || scenarioName === "plan-close-reopen") {
      setTimeout(() => sendResult(id, snapshotFixture()), 400);
      return;
    }
    if (scenarioName === "plan-read-hang") {
      return;
    }
    // plan-reload-race（N1）：plan 同步发起的第一次 read 延迟 250ms 应答（桥的 flush
    // 会在途等待，turn 终态因此被推迟到 flush 之后）；之后的 read（load 回退探测）
    // 一律报错，驱动 load 走回退冷路径重新激活会话——条目在 finalizeTurn 之前换代。
    if (scenarioName === "plan-reload-race") {
      planReloadRaceReadCount += 1;
      if (planReloadRaceReadCount === 1) {
        setTimeout(() => sendResult(id, snapshotFixture()), 250);
      } else {
        sendError(id, "session unavailable: transient read failure", -32004);
      }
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
    sendCount += 1;
    // send-rejected（F2）：模拟 app-server 拒绝一次 send（典型 -32010「已有回合在
    // 跑」）。桥必须把原因带给客户端；随后的 prompt 照常成功。
    if (scenarioName === "send-rejected" && sendRejectedOnce) {
      sendRejectedOnce = false;
      sendError(id, "A prompt is already running for this session", -32010);
      return;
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
  // ignore-sigterm：stdin EOF 也不退出（见 ignoreSigterm 定义），只有 SIGKILL
  // 能回收——否则 kill() 的 stdin.end() 会让子进程自己 exit(0)。
  if (ignoreSigterm) return;
  process.stdout.write("", () => process.exit(0));
});
