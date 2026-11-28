// 回声测试 agent：真实 ACP 协议进程，行为由 prompt 文本里的标记决定。
// 仅用于 agent-harness 单测（spawn 子进程 + NDJSON wire），不进任何生产入口。
// 场景标记：ECHO:TOOL / ECHO:PERMISSION / ECHO:ASK / ECHO:SLOW / ECHO:FAIL / ECHO:EXIT。
// 环境变量：ECHO_AUTH=1 → 未登录（握手列出 authMethod，session/new 以认证错误拒绝）；
//           ECHO_AUTH=2 → 已登录（握手同样列出 authMethod，一切正常）；
//           ECHO_AUTH=3 → 已登录建会话、首次 session/prompt 才以认证错误拒绝（真实 Claude Code
//           未登录的形态：创建会话成功，prompt 以 JSON-RPC code -32000 拒绝；登录后无需重建任务）；
//           ECHO_STATE_FILE=<路径> → session/new 落盘已知 sessionId 与当前模型值（`id\tmodel`），
//           session/set_config_option 也落盘一次，session/load 跨进程可用
//           （模拟「重启后 load 恢复」的 harness，冷恢复链路测试依赖）。
import { appendFileSync, readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";

const MODES = {
  currentModeId: "build",
  availableModes: [
    { id: "build", name: "Build" },
    { id: "plan", name: "Plan" },
  ],
};

const MODEL_CONFIG_OPTION = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "echo-default",
  options: [
    { value: "echo-default", name: "Echo default" },
    { value: "echo-alt", name: "Echo alt" },
  ],
};

// ECHO_OPTIONS=1：双选项目录（model + mode），session/new|load|set_config_option 的
// configOptions 都用它（当前值随会话状态）——模拟真实 harness 的选项目录形状
//（Claude Code 五个 select、OpenCode model+mode 的最小等价）。
function echoOptionsCatalog(session) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.modelValue,
      options: [
        { value: "default", name: "Default" },
        { value: "alt", name: "Alt" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: session.currentModeId,
      options: [
        { value: "build", name: "Build" },
        { value: "plan", name: "Plan" },
      ],
    },
    {
      id: "verbose",
      name: "Verbose",
      type: "boolean",
      currentValue: session.verbose === true,
    },
  ];
}

// ECHO_COMMANDS=1 → 斜杠命令目录（available_commands_update）：session/new 响应后推
// 一次（投影进 config.harness.commands；延迟由 ECHO_COMMANDS_DELAY_MS 控制，默认 0——
// 真实 harness 实测 OpenCode 6ms / Claude Code 11ms 就推了），每次 prompt 开始前重发
// 同样内容（投影去重；Claude Code 的形态，OpenCode 只推一次）。
// 三条的意图：init 带 input.hint；plan 验证同名命令不被 UI 过滤；/review 验证去前导
// 斜杠 + 空 description + 无 input。
const ECHO_COMMANDS_PAYLOAD = [
  { name: "init", description: "初始化项目", input: { hint: "<模板>" } },
  { name: "plan", description: "计划模式" },
  { name: "/review", description: "" },
];
const ECHO_COMMANDS_DELAY_MS = Number(process.env.ECHO_COMMANDS_DELAY_MS ?? "0");

// ECHO_PLAN=1 → 计划投影（plan / plan_update / plan_removed）：每次 prompt 开始后依次
// 推五个阶段（见 sendEchoPlanSequence），模拟真实 harness 的计划事件流。
const ECHO_PLAN_STEPS = [
  {
    sessionUpdate: "plan_update",
    plan: {
      type: "items",
      planId: "main",
      entries: [
        { content: "步骤一", status: "pending" },
        { content: "步骤二", status: "pending" },
        { content: "步骤三", status: "pending" },
      ],
    },
  },
  {
    sessionUpdate: "plan_update",
    plan: {
      type: "items",
      planId: "main",
      entries: [
        { content: "步骤一", status: "in_progress" },
        { content: "步骤二", status: "pending" },
        { content: "步骤三", status: "pending" },
      ],
    },
  },
  {
    sessionUpdate: "plan_update",
    plan: {
      type: "items",
      planId: "notes",
      entries: [{ content: "备忘", status: "pending" }],
    },
  },
  {
    sessionUpdate: "plan_update",
    plan: {
      type: "items",
      planId: "main",
      entries: [
        { content: "步骤一", status: "completed" },
        { content: "步骤二", status: "in_progress" },
        { content: "步骤三", status: "pending" },
      ],
    },
  },
  { sessionUpdate: "plan_removed", planId: "notes" },
];

function sendEchoPlanSequence(context, sessionId) {
  for (const step of ECHO_PLAN_STEPS) {
    void context.client.notify("session/update", { sessionId, update: step });
  }
}

// ECHO_BAD_PLAN=1 → session/new 响应之后（setTimeout 0）立即推两条 plan_update（模拟
// 真实 harness 在落盘完成前推送）：第一条 planId 含 lone surrogate（"\ud800"，经 JSON
// wire 转义往返完整到达；若无防御，encodeURIComponent 会抛 URIError 并炸掉
// createHarnessSession），第二条正常（排在坏的后面，必须仍被应用）。
function pushBadPlanThenGood(context, sessionId) {
  void context.client.notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "\ud800",
        entries: [{ content: "坏计划", status: "pending" }],
      },
    },
  });
  void context.client.notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "main",
        entries: [{ content: "正常步骤", status: "pending" }],
      },
    },
  });
}

function pushAvailableCommands(context, sessionId) {
  void context.client.notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: ECHO_COMMANDS_PAYLOAD,
    },
  });
}

/** sessionId → 会话状态（模式、模型值、慢速循环取消位、在途 prompt 的 resolve）。 */
const sessions = new Map();
let sessionCounter = 0;

// ECHO_STATE_FILE：跨进程记忆已知会话（load 恢复链路）。本进程创建过的会话自然已知；
// 进程启动时从文件读回历史会话（冷恢复测试：第二个 runtime 连接新进程仍能 load）。
// 每行 `sessionId\tmodelValue`（旧版无 tab 的行按默认模型处理）；切换模型时重写一行，
// 读取以后一行为准——session/load 跨进程恢复出切换后的模型。
const stateFile = process.env.ECHO_STATE_FILE;
const knownAcrossRestarts = new Map();
if (stateFile !== undefined) {
  try {
    for (const line of readFileSync(stateFile, "utf8").split("\n")) {
      if (line === "") continue;
      const tabIndex = line.indexOf("\t");
      if (tabIndex === -1) {
        knownAcrossRestarts.set(line, "echo-default");
      } else {
        knownAcrossRestarts.set(line.slice(0, tabIndex), line.slice(tabIndex + 1));
      }
    }
  } catch {
    // 首次运行无状态文件。
  }
}

function rememberSession(sessionId, modelValue = "echo-default") {
  if (stateFile === undefined) return;
  try {
    appendFileSync(stateFile, `${sessionId}\t${modelValue}\n`, "utf8");
  } catch {
    // 状态落盘失败只影响跨进程 load，不影响本进程。
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function textOfPrompt(prompt) {
  return prompt
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

const app = agent({ name: "echo-agent" });

app.onRequest("initialize", async () => {
  // ECHO_INIT_DELAY_MS：initialize 响应前延迟（只影响握手，模拟 npx 首次下载窗口；
  // 在途连接关闭语义的测试依赖这个窗口）。
  const initDelayMs = Number(process.env.ECHO_INIT_DELAY_MS ?? "0");
  if (initDelayMs > 0) await sleep(initDelayMs);
  return {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      // ACP 1.9 sessionCapabilities：声明 close / delete / list / resume（ECHO_NO_DELETE=1
      // 时不声明 delete——模拟 OpenCode 的形态；runtime 只对声明过的方法发请求）。
      sessionCapabilities: {
        close: {},
        list: {},
        resume: {},
        ...(process.env.ECHO_NO_DELETE === "1" ? {} : { delete: {} }),
      },
    },
    agentInfo: { name: "echo-agent", version: "test" },
    // ECHO_AUTH=1/2/3 → 握手列出认证方式。真实的 Gemini CLI / Codex / OpenCode / Claude Code
    // 不论是否登录都会列出——握手里的 authMethods 不能用来判定「需要认证」。
    authMethods:
      process.env.ECHO_AUTH === "1" ||
      process.env.ECHO_AUTH === "2" ||
      process.env.ECHO_AUTH === "3"
        ? [{ type: "terminal", id: "echo-login", name: "Echo login" }]
        : [],
  };
});

app.onRequest("session/new", (context) => {
  // 未登录（ECHO_AUTH=1）的 harness 在新建会话时就拒绝（Gemini CLI 的「API key is missing」、
  // Codex 的「Authentication required」都是这个形态，JSON-RPC code -32000）；ECHO_AUTH=2/3 视为已登录。
  if (process.env.ECHO_AUTH === "1") {
    throw new RequestError(-32000, "Authentication required (echo-login)");
  }
  // 进程内从 1 递增：同进程 N 个会话的 acpSessionId 序列可观测（H2 单进程断言）；
  // 跨进程重启后重新从 1 开始——harness 内部 ID 重复无碍（D1：对外 ID 由运行时生成）。
  sessionCounter += 1;
  const sessionId = `sess_echo_${sessionCounter}`;
  sessions.set(sessionId, {
    currentModeId: "build",
    // ECHO_OPTIONS=1/2 的目录值域是 default/alt（初始 default）。
    modelValue:
      process.env.ECHO_OPTIONS === "1" || process.env.ECHO_OPTIONS === "2"
        ? "default"
        : "echo-default",
    verbose: false,
    slowAbort: false,
    promptResolve: null,
  });
  knownAcrossRestarts.set(sessionId, "echo-default");
  rememberSession(sessionId);
  if (process.env.ECHO_COMMANDS === "1") {
    // 延迟默认 0（真实 harness 6–11ms 的形态）：通知与 runtime 落盘登记之间的竞态
    // 由 runtime 的 ready 排队处理。
    setTimeout(() => pushAvailableCommands(context, sessionId), ECHO_COMMANDS_DELAY_MS);
  }
  if (process.env.ECHO_BAD_PLAN === "1") {
    // setTimeout 0：响应（return 值）先写 wire，通知在下一个事件循环才到——模拟真实
    // harness「session/new 响应后立即推」的时序（record 已登记、落盘仍在途 → 排队）。
    setTimeout(() => pushBadPlanThenGood(context, sessionId), 0);
  }
  return {
    sessionId,
    modes: structuredClone(MODES),
    configOptions:
      process.env.ECHO_OPTIONS === "1" || process.env.ECHO_OPTIONS === "2"
        ? echoOptionsCatalog(sessions.get(sessionId))
        : [structuredClone(MODEL_CONFIG_OPTION)],
  };
});

app.onRequest("session/load", (context) => {
  const session = sessions.get(context.params.sessionId);
  if (session === undefined) {
    // 跨进程已知会话：按落盘状态恢复（冷恢复链路——重启后的 harness 仍能 load）。
    const rememberedModel = knownAcrossRestarts.get(context.params.sessionId);
    if (rememberedModel === undefined) {
      throw RequestError.invalidParams(undefined, `unknown session: ${context.params.sessionId}`);
    }
    // ECHO_OPTIONS=1/2：恢复分支也回双选项目录（STATE_FILE 只记 model 值；旧值
    // echo-default 映射回目录值域的 default）。
    const restoredModelValue =
      process.env.ECHO_OPTIONS === "1" || process.env.ECHO_OPTIONS === "2"
        ? rememberedModel === "echo-default"
          ? "default"
          : rememberedModel
        : rememberedModel;
    sessions.set(context.params.sessionId, {
      currentModeId: "build",
      modelValue: restoredModelValue,
      verbose: false,
      slowAbort: false,
      promptResolve: null,
    });
    const restoredSession = sessions.get(context.params.sessionId);
    return {
      modes: structuredClone(MODES),
      configOptions:
        process.env.ECHO_OPTIONS === "1" || process.env.ECHO_OPTIONS === "2"
          ? echoOptionsCatalog(restoredSession)
          : [{ ...structuredClone(MODEL_CONFIG_OPTION), currentValue: rememberedModel }],
    };
  }
  return {
    modes: { ...structuredClone(MODES), currentModeId: session.currentModeId },
    configOptions:
      process.env.ECHO_OPTIONS === "1" || process.env.ECHO_OPTIONS === "2"
        ? echoOptionsCatalog(session)
        : [{ ...structuredClone(MODEL_CONFIG_OPTION), currentValue: session.modelValue }],
  };
});

app.onRequest("session/set_mode", async (context) => {
  const session = sessions.get(context.params.sessionId);
  const known = MODES.availableModes.some((mode) => mode.id === context.params.modeId);
  if (session === undefined || !known) {
    throw RequestError.invalidParams(undefined, `unknown mode: ${context.params.modeId}`);
  }
  session.currentModeId = context.params.modeId;
  await context.client.notify("session/update", {
    sessionId: context.params.sessionId,
    update: { sessionUpdate: "current_mode_update", currentModeId: context.params.modeId },
  });
  return undefined;
});

app.onRequest("session/set_config_option", async (context) => {
  const session = sessions.get(context.params.sessionId);
  if (session === undefined) {
    throw RequestError.invalidParams(
      undefined,
      `unknown config option: ${context.params.configId}`,
    );
  }
  // ECHO_OPTIONS=1：双选项目录（model + mode），响应带全量新目录 + config_option_update；
  // 设 mode 不推 current_mode_update（真实 OpenCode 的形态，runtime 需本地兜底）。
  if (process.env.ECHO_OPTIONS === "1" || process.env.ECHO_OPTIONS === "2") {
    // ECHO_OPTIONS=2：接受设置但不回目录、不发通知（runtime 走 applyLocalHarnessOption-
    // Value 本地兜底；模拟响应不带 configOptions 的 harness）。
    const configId = context.params.configId;
    if (configId === "model") {
      const known = ["default", "alt"].includes(context.params.value);
      if (!known) {
        throw RequestError.invalidParams(
          undefined,
          `unknown model value: ${String(context.params.value)}`,
        );
      }
      session.modelValue = context.params.value;
    } else if (configId === "mode") {
      const known = ["build", "plan"].includes(context.params.value);
      if (!known) {
        throw RequestError.invalidParams(
          undefined,
          `unknown mode value: ${String(context.params.value)}`,
        );
      }
      session.currentModeId = context.params.value;
    } else if (configId === "verbose") {
      if (typeof context.params.value !== "boolean") {
        throw RequestError.invalidParams(
          undefined,
          `unknown verbose value: ${String(context.params.value)}`,
        );
      }
      session.verbose = context.params.value;
    } else {
      throw RequestError.invalidParams(undefined, `unknown config option: ${configId}`);
    }
    if (process.env.ECHO_OPTIONS === "2") {
      return {};
    }
    const catalog = echoOptionsCatalog(session);
    await context.client.notify("session/update", {
      sessionId: context.params.sessionId,
      update: { sessionUpdate: "config_option_update", configOptions: catalog },
    });
    return { configOptions: catalog };
  }
  if (context.params.configId !== "model") {
    throw RequestError.invalidParams(
      undefined,
      `unknown config option: ${context.params.configId}`,
    );
  }
  const known = MODEL_CONFIG_OPTION.options.some((option) => option.value === context.params.value);
  if (!known) {
    throw RequestError.invalidParams(
      undefined,
      `unknown model value: ${String(context.params.value)}`,
    );
  }
  session.modelValue = context.params.value;
  // 真实 harness 切换模型后同样发 config_option_update 通知；模型值跨进程落盘
  // （session/load 重启后恢复切换后的模型）。
  knownAcrossRestarts.set(context.params.sessionId, context.params.value);
  rememberSession(context.params.sessionId, context.params.value);
  await context.client.notify("session/update", {
    sessionId: context.params.sessionId,
    update: {
      sessionUpdate: "config_option_update",
      configOptions: [
        { ...structuredClone(MODEL_CONFIG_OPTION), currentValue: context.params.value },
      ],
    },
  });
  return {
    configOptions: [
      { ...structuredClone(MODEL_CONFIG_OPTION), currentValue: context.params.value },
    ],
  };
});

app.onNotification("session/cancel", (context) => {
  const session = sessions.get(context.params.sessionId);
  if (session === undefined) return;
  session.slowAbort = true;
  const resolve = session.promptResolve;
  session.promptResolve = null;
  if (resolve !== null) resolve({ stopReason: "cancelled" });
});

// session/close 与 session/delete（ACP 1.9）：把事件追加进状态文件（`closed\t<id>` /
// `deleted\t<id>`），没有状态文件时只记进程内列表。ECHO_DELETE_DELAY_MS 控制响应
// 延迟；ECHO_DELETE_FAIL=1 时 delete 以 internalError 拒绝（best-effort 失败路径用例
// 依赖）。session/close 的处理器**只作观测点**：runtime 不应发出该请求（关闭连接的
// 路径都是「会话保留」场景，见 harnessSessionLifecycle 的注释），守护测试据此断言
// 状态文件里没有 close 行。
const lifecycleEvents = [];
function recordLifecycleEvent(kind, sessionId) {
  lifecycleEvents.push(`${kind}\t${sessionId}`);
  if (stateFile === undefined) return;
  try {
    appendFileSync(stateFile, `${kind}\t${sessionId}\n`, "utf8");
  } catch {
    // 状态落盘失败只影响断言读取，不影响协议流程。
  }
}

app.onRequest("session/close", (context) => {
  recordLifecycleEvent("closed", context.params.sessionId);
  return {};
});

app.onRequest("session/delete", async (context) => {
  const delay = Number(process.env.ECHO_DELETE_DELAY_MS ?? "0");
  if (delay > 0) await sleep(delay);
  if (process.env.ECHO_DELETE_FAIL === "1") {
    throw RequestError.internalError(undefined, "echo delete failure");
  }
  recordLifecycleEvent("deleted", context.params.sessionId);
  return {};
});

function splitIntoThree(text) {
  const size = Math.ceil(text.length / 3);
  return [text.slice(0, size), text.slice(size, size * 2), text.slice(size * 2)];
}

async function runScenario(context, session, sessionId, text, update) {
  if (text.includes("ECHO:TOOL")) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "tc_echo",
      title: "List files",
      kind: "execute",
      status: "pending",
      rawInput: { dir: "." },
    });
    update({ sessionUpdate: "tool_call_update", toolCallId: "tc_echo", status: "in_progress" });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_echo",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "a.txt\nb.txt" } }],
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "listed" } });
    return { stopReason: "end_turn" };
  }
  if (text.includes("ECHO:PERMISSION")) {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "tc_perm",
      title: "Dangerous tool",
      kind: "execute",
      status: "pending",
      rawInput: { cmd: "rm" },
    });
    const answer = await context.client.request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc_perm", title: "Dangerous tool", rawInput: { cmd: "rm" } },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      ],
    });
    // RequestPermissionResponse.outcome 是 RequestPermissionOutcome（扁平 { outcome, optionId }）。
    const outcome = answer?.outcome;
    const selected = outcome?.outcome === "selected" ? outcome.optionId : "cancelled";
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_perm",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `selected:${selected}` } }],
    });
    return { stopReason: "end_turn" };
  }
  if (text.includes("ECHO:ASK")) {
    const answer = await context.client.request("elicitation/create", {
      sessionId,
      mode: "form",
      message: "请选择一个颜色",
      requestedSchema: {
        type: "object",
        properties: {
          q0: { type: "string", description: "选一个颜色", enum: ["red", "green"] },
        },
      },
    });
    update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: JSON.stringify({ action: answer?.action, content: answer?.content }),
      },
    });
    return { stopReason: "end_turn" };
  }
  if (text.includes("ECHO:SLOW")) {
    // 50 个 chunk × 200ms ≈ 10 秒；session/cancel 会置 slowAbort 并 resolve cancelled。
    for (let index = 0; index < 50 && !session.slowAbort; index += 1) {
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `c${index}` },
      });
      await sleep(200);
    }
    if (session.slowAbort) return { stopReason: "cancelled" };
    return { stopReason: "end_turn" };
  }
  // 默认：思考×2 → 回显×3 → usage_update → end_turn。
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考一" } });
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考二" } });
  for (const chunk of splitIntoThree(text)) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
  }
  update({ sessionUpdate: "usage_update", used: 1200, size: 200000 });
  return { stopReason: "end_turn" };
}

app.onRequest("session/prompt", async (context) => {
  const sessionId = context.params.sessionId;
  const session = sessions.get(sessionId);
  if (session === undefined) {
    throw RequestError.invalidParams(undefined, `unknown session: ${sessionId}`);
  }
  const text = textOfPrompt(context.params.prompt);
  if (text === "") {
    throw RequestError.invalidParams(undefined, "empty prompt");
  }
  // 每次 prompt 开始前重发同一命令目录（真实 harness 的行为；投影侧必须去重）。
  if (process.env.ECHO_COMMANDS === "1") {
    pushAvailableCommands(context, sessionId);
  }
  if (process.env.ECHO_PLAN === "1") {
    sendEchoPlanSequence(context, sessionId);
  }
  // ECHO_AUTH=3（未登录的 Claude Code 形态）：创建会话成功，首次 prompt 才以认证错误拒绝。
  if (process.env.ECHO_AUTH === "3") {
    throw new RequestError(-32000, "Authentication required (echo-login)");
  }
  if (text.includes("ECHO:EXIT")) {
    process.exit(7);
  }
  if (text.includes("ECHO:FAIL")) {
    throw RequestError.internalError(undefined, "echo failure");
  }
  const update = (partial) => {
    void context.client.notify("session/update", { sessionId, update: partial });
  };
  return new Promise((resolve) => {
    // cancel 通知与场景自然结束只会 resolve 一次：promptResolve 置 null 后忽略后续。
    const settle = (response) => {
      session.promptResolve = null;
      resolve(response);
    };
    session.promptResolve = settle;
    runScenario(context, session, sessionId, text, update)
      .then((response) => {
        if (session.promptResolve === settle) settle(response);
      })
      .catch((error) => {
        if (session.promptResolve !== settle) return;
        session.promptResolve = null;
        // 场景内异常包装成 stopReason=refusal 之外的通用失败回包。
        resolve({ stopReason: "end_turn", _meta: { echoError: String(error) } });
      });
  });
});

// ndJsonStream(output: WritableStream, input: ReadableStream)：本进程写 → stdout，读 ← stdin。
const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
app.connect(stream);
