import { afterEach, describe, expect, it, vi } from "vitest";
// SDK 顶层入口不导出 zod schema（exports 映射只有 "." 与 experimental/*），测试直接
// 指到 dist 内的生成文件：用 zInitializeResponse 实际解析握手响应，确认新增声明
// 在 wire 上不被剥、且通过 SDK 的 schema 校验。
import { zInitializeResponse } from "../../../../../node_modules/@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import {
  ALL_SCENARIOS_CAPABILITIES,
  answerFromChunks,
  connectBridge,
  type Harness,
} from "./helpers/acp-bridge-harness.js";

// 桥的模式/配置/会话加载集成测试（fake app-server）。fixture 把收到的请求经
// model.streaming text_delta 回传 JSON.stringify({ tag: "requests", requests })，
// 这里用它断言「app-server 实际收到了什么」。
vi.setConfig({ testTimeout: 15_000, retry: 2 });

interface FixtureRequestRecord {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/** 提取 fixture 回传的最新一条请求记录 echo（所有累计请求）。 */
function fixtureRequests(harness: Harness): FixtureRequestRecord[] {
  const chunks = harness.updates
    .filter(
      (update) =>
        (update.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk",
    )
    .map((update) => (update.update as { content?: { text?: string } }).content?.text ?? "");
  const echoes: FixtureRequestRecord[][] = [];
  for (const text of chunks) {
    let parsed: { tag?: string; requests?: FixtureRequestRecord[] } | undefined;
    try {
      parsed = JSON.parse(text) as { tag?: string; requests?: FixtureRequestRecord[] };
    } catch {
      continue; // 普通业务 chunk（permission/ask 场景的 JSON 应答等）不是请求 echo。
    }
    if (parsed?.tag === "requests" && Array.isArray(parsed.requests)) {
      echoes.push(parsed.requests);
    }
  }
  if (echoes.length === 0) {
    throw new Error("no fixture request echo received");
  }
  return echoes[echoes.length - 1]!;
}

/** 等待 fixture echo 中出现指定 method 的请求记录（wire 分发异步，自旋等待）。 */
async function waitForFixtureRequest(
  harness: Harness,
  method: string,
): Promise<FixtureRequestRecord> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const found = fixtureRequests(harness).filter((record) => record.method === method);
    if (found.length > 0) return found[found.length - 1]!;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`fixture echo for ${method} not received`);
}

/** 确认 fixture echo 中始终没有指定 method 的记录（桥未转发）。 */
async function expectNoFixtureRequest(harness: Harness, method: string): Promise<void> {
  for (let attempt = 0; attempt < 15; attempt++) {
    if (fixtureRequests(harness).some((record) => record.method === method)) {
      throw new Error(`app-server unexpectedly received ${method}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function updatesOfKind(harness: Harness, kind: string): Array<Record<string, unknown>> {
  return harness.updates
    .filter((update) => (update.update as { sessionUpdate?: string })?.sessionUpdate === kind)
    .map((update) => update.update as Record<string, unknown>);
}

describe("acp bridge config (fake app-server)", () => {
  let harness: Harness | undefined;

  afterEach(() => {
    harness?.bridge.dispose();
    harness = undefined;
  });

  it("initialize: 声明矩阵——loadSession/promptCapabilities(image+embeddedContext)/mcpCapabilities(http+sse)/sessionCapabilities.close+resume+additionalDirectories+list+fork+delete 声明，其余保持缺省", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const init = await harness.initializePromise;
    expect(init.protocolVersion).toBe(1);
    expect(init.agentInfo).toEqual({ name: "zcode", version: "test" });
    expect(init.authMethods).toEqual([]);
    // wire 原样断言（精确相等）：声明哪些键、未声明键彻底缺席。
    const caps = init.agentCapabilities as Record<string, unknown>;
    // 已实现 → 声明
    expect(caps.loadSession).toBe(true);
    expect(caps.promptCapabilities).toEqual({ image: true, embeddedContext: true });
    // http / sse 有映射（session-config.ts toZcodeMcpServers）；acp 没有（桥回 -32602）。
    expect(caps.mcpCapabilities).toEqual({ http: true, sse: true });
    expect(caps.sessionCapabilities).toEqual({
      close: {},
      resume: {},
      additionalDirectories: {},
      list: {},
      fork: {},
      delete: {},
    });
    // 未实现 → 一律不声明
    expect(caps.providers).toBeUndefined();
    expect(caps.auth).toBeUndefined();
    // 用 SDK 的 zInitializeResponse 实际解析同一条响应：字段被剥或形状非法时下面
    // 拿到的是 false/undefined 缺省（parse 会给缺席键填 false/{}），断言失败。
    const parsed = zInitializeResponse.parse(init);
    const parsedCaps = parsed.agentCapabilities as Record<string, unknown>;
    expect(parsedCaps.loadSession).toBe(true);
    expect(parsedCaps.promptCapabilities).toMatchObject({ image: true, embeddedContext: true });
    expect((parsedCaps.promptCapabilities as Record<string, unknown>).audio).toBe(false);
    expect(parsedCaps.mcpCapabilities).toEqual({ http: true, sse: true, acp: false });
    expect(parsedCaps.sessionCapabilities).toMatchObject({
      close: {},
      resume: {},
      additionalDirectories: {},
      list: {},
      fork: {},
      delete: {},
    });
  });

  it("session/new: 6 个 modes、currentModeId 来自快照、configOptions 含 model 与 thought_level", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const created = await harness.newSessionPromise;
    expect(typeof created.sessionId).toBe("string");
    expect(created.modes).toEqual({
      currentModeId: "build",
      availableModes: [
        { id: "plan", name: "Plan" },
        { id: "build", name: "Build" },
        { id: "edit", name: "Edit" },
        { id: "yolo", name: "Yolo" },
        { id: "guarded", name: "Guarded" },
        { id: "auto", name: "Auto" },
      ],
    });
    expect(created.configOptions).toEqual([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "prov/m1?reasoningLevel=medium",
        options: [
          { value: "prov/m1?reasoningLevel=medium", name: "M1" },
          { value: "prov/m2", name: "M2" },
        ],
      },
      {
        id: "thought_level",
        name: "Thought level",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ]);
  });

  it("session/new: stdio mcpServers 透传到 session/create", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      mcpServers: [
        {
          name: "docs",
          command: "/usr/bin/node",
          args: ["-e", ""],
          env: [{ name: "A", value: "1" }],
        },
      ],
    });
    await harness.sessionIdPromise;
    const create = await waitForFixtureRequest(harness, "session/create");
    expect(create.params?.mcpServers).toEqual([
      {
        name: "docs",
        command: "/usr/bin/node",
        args: ["-e", ""],
        env: [{ name: "A", value: "1" }],
      },
    ]);
  });

  it("session/new: stdio + http + sse 三种 mcpServers 一起映射到 session/create", async () => {
    // 集成断言「声明的 mcpCapabilities 确实有实现」：stdio 无 type 键、http/sse 带
    // type / url / headers（zcodeProtocolMcpServerSchema 的两个分支）。
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      mcpServers: [
        { name: "local", command: "/usr/bin/node", args: ["server.js"], env: [] },
        {
          name: "remote-http",
          type: "http",
          url: "https://example.com/mcp",
          headers: [{ name: "Authorization", value: "Bearer x" }],
        },
        { name: "remote-sse", type: "sse", url: "https://example.com/sse", headers: [] },
      ],
    });
    await harness.sessionIdPromise;
    const create = await waitForFixtureRequest(harness, "session/create");
    expect(create.params?.mcpServers).toEqual([
      { name: "local", command: "/usr/bin/node", args: ["server.js"], env: [] },
      {
        name: "remote-http",
        type: "http",
        url: "https://example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer x" }],
      },
      { name: "remote-sse", type: "sse", url: "https://example.com/sse", headers: [] },
    ]);
    // stdio 分支没有 type 键（app-server schema 用闭集判别，多发的键会被 strict 拒）。
    const mapped = (create.params?.mcpServers ?? []) as Array<Record<string, unknown>>;
    expect("type" in mapped[0]!).toBe(false);
    expect(mapped[1]!.type).toBe("http");
    expect(mapped[2]!.type).toBe("sse");
  });

  it("session/new: acp 类型 mcpServers 回 -32602", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      mcpServers: [{ name: "x", type: "acp", serverId: "s1" }],
    });
    const error = await harness.sessionIdPromise.catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
  });

  it("session/new: additionalDirectories 去重、剔除 cwd 后透传 session/create", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    // 显式补发一条 session/new（工装的默认 new 不带 additionalDirectories）；
    // fixture 按序记录请求，waitForFixtureRequest 取最后一条 = 本次请求。
    await harness.request("session/new", {
      cwd: process.cwd(),
      mcpServers: [],
      additionalDirectories: ["/tmp/extra-a", "/tmp/extra-a", process.cwd()],
    });
    const create = await waitForFixtureRequest(harness, "session/create");
    expect(create.params?.additionalDirectories).toEqual(["/tmp/extra-a"]);
  });

  it("session/new: additionalDirectories 相对路径 → -32602 且不新增 session/create", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    await waitForFixtureRequest(harness, "session/create");
    const createsBefore = fixtureRequests(harness).filter(
      (record) => record.method === "session/create",
    ).length;
    const error = await harness
      .request("session/new", {
        cwd: process.cwd(),
        mcpServers: [],
        additionalDirectories: ["relative/path", ""],
      })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("absolute paths");
    const createsAfter = fixtureRequests(harness).filter(
      (record) => record.method === "session/create",
    ).length;
    expect(createsAfter).toBe(createsBefore);
  });

  it("load/resume: additionalDirectories 透传 app-server session/resume", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    await harness.request("session/load", {
      sessionId: "sess_loaded_1",
      cwd: process.cwd(),
      mcpServers: [],
      additionalDirectories: ["/tmp/extra-load", "/tmp/extra-load"],
    });
    const resumeFromLoad = await waitForFixtureRequest(harness, "session/resume");
    expect(resumeFromLoad.params?.sessionId).toBe("sess_loaded_1");
    expect(resumeFromLoad.params?.additionalDirectories).toEqual(["/tmp/extra-load"]);
    await harness.request("session/resume", {
      sessionId: "sess_loaded_1",
      cwd: process.cwd(),
      mcpServers: [],
      additionalDirectories: ["/tmp/extra-resume"],
    });
    const resume = await waitForFixtureRequest(harness, "session/resume");
    expect(resume.params?.additionalDirectories).toEqual(["/tmp/extra-resume"]);
  });

  it("set_mode(plan): app-server 收到 session/setMode { mode: plan }，客户端收到 current_mode_update", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.request("session/set_mode", { sessionId, modeId: "plan" });
    expect(result).toEqual({});
    const setMode = await waitForFixtureRequest(harness, "session/setMode");
    expect(setMode.params).toEqual({ sessionId, mode: "plan" });
    const modeUpdates = updatesOfKind(harness, "current_mode_update");
    expect(modeUpdates).toHaveLength(1);
    expect(modeUpdates[0]).toMatchObject({ currentModeId: "plan" });
    // 外层参数携带 sessionId（{ sessionId, update: {...} }）。
    expect(
      harness.updates.find(
        (update) =>
          (update.update as { sessionUpdate?: string })?.sessionUpdate === "current_mode_update",
      ),
    ).toMatchObject({ sessionId });
  });

  it("set_mode: 未知 mode 回 -32602 且 app-server 未收到 session/setMode", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/set_mode", { sessionId, modeId: "bogus" })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    await expectNoFixtureRequest(harness, "session/setMode");
    // 客户端未收到模式通知。
    expect(updatesOfKind(harness, "current_mode_update")).toHaveLength(0);
  });

  it("set_mode: app-server 拒绝 → -32603 且 message 带原因", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    // fixture 约定：mode=guarded 时返回 error（模拟 app-server 拒绝）。
    const error = await harness
      .request("session/set_mode", { sessionId, modeId: "guarded" })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    expect((error as { message?: string }).message).toContain("mode rejected by fixture");
  });

  it("set_config_option(model): setModel 参数逐字段相等，响应与通知都带更新后的 configOptions", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = (await harness.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "prov/m2",
    })) as { configOptions?: Array<Record<string, unknown>> };
    const setModel = await waitForFixtureRequest(harness, "session/setModel");
    expect(setModel.params).toEqual({
      sessionId,
      model: { providerId: "prov", modelId: "m2" },
      persistAsWorkspaceLastUsed: false,
    });
    // fixture 快照已把 model.current 更新为 prov/m2；响应 configOptions 反映新值。
    const modelOption = (result.configOptions ?? []).find((option) => option.id === "model");
    expect(modelOption).toMatchObject({ currentValue: "prov/m2" });
    // M0 回归：set_config_option 的 current 快照 available 只有当前模型，
    // 合并不得覆盖 new 时建立的全量列表。
    expect(modelOption).toMatchObject({
      options: [
        { value: "prov/m1?reasoningLevel=medium", name: "M1" },
        { value: "prov/m2", name: "M2" },
      ],
    });
    const configUpdates = updatesOfKind(harness, "config_option_update");
    expect(configUpdates).toHaveLength(1);
    expect(
      (configUpdates[0]!.configOptions as Array<Record<string, unknown>>).find(
        (option) => option.id === "model",
      ),
    ).toMatchObject({ currentValue: "prov/m2" });
  });

  it("set_config_option(model): 非法格式 → -32602 且 app-server 未收到 setModel", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    for (const value of ["no-slash", "/leading", "trailing/", 42]) {
      const error = await harness
        .request("session/set_config_option", { sessionId, configId: "model", value })
        .catch((caught: unknown) => caught);
      expect((error as { code?: number }).code).toBe(-32602);
    }
    await expectNoFixtureRequest(harness, "session/setModel");
  });

  it("set_config_option(model): reasoningLevel 可逆编码回完整 modelSelection", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: "prov/m2?reasoningLevel=high",
    });
    const setModel = await waitForFixtureRequest(harness, "session/setModel");
    expect(setModel.params).toEqual({
      sessionId,
      model: { providerId: "prov", modelId: "m2", options: { reasoningLevel: "high" } },
      persistAsWorkspaceLastUsed: false,
    });
  });

  it("set_config_option(thought_level): setThoughtLevel 参数逐字段相等", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = (await harness.request("session/set_config_option", {
      sessionId,
      configId: "thought_level",
      value: "high",
    })) as { configOptions?: Array<Record<string, unknown>> };
    const setThoughtLevel = await waitForFixtureRequest(harness, "session/setThoughtLevel");
    expect(setThoughtLevel.params).toEqual({
      sessionId,
      thoughtLevel: "high",
      persistAsWorkspaceLastUsed: false,
    });
    const thoughtOption = (result.configOptions ?? []).find(
      (option) => option.id === "thought_level",
    );
    expect(thoughtOption).toMatchObject({ currentValue: "high" });
  });

  it("set_config_option(thought_level): enabled=false → -32602 且未转发", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      settings: "no-thought",
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/set_config_option", { sessionId, configId: "thought_level", value: "high" })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    await expectNoFixtureRequest(harness, "session/setThoughtLevel");
  });

  it("set_config_option: 未知 optionId → -32602 且 message 含 unsupported config option", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .request("session/set_config_option", { sessionId, configId: "verbosity", value: "low" })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("unsupported config option");
  });

  it("load: 发出 session/resume、返回 modes；load 后 prompt 跑通；不存在 → -32602 带原因", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    await harness.sessionIdPromise;
    const loaded = (await harness.request("session/load", {
      sessionId: "sess_loaded_1",
      cwd: process.cwd(),
      // LoadSessionRequest 的 mcpServers 必填（SDK 客户端发送前校验）。
      mcpServers: [],
    })) as { modes?: { currentModeId?: string; availableModes?: unknown[] } };
    expect(loaded.modes?.currentModeId).toBe("build");
    expect(loaded.modes?.availableModes).toHaveLength(6);
    const resume = await waitForFixtureRequest(harness, "session/resume");
    expect(resume.params?.sessionId).toBe("sess_loaded_1");

    // load 后 prompt 跑通（会话已进本地会话表）。
    const promptResult = await harness.prompt("sess_loaded_1", "hi");
    expect(promptResult).toEqual({ stopReason: "end_turn" });

    // 不存在的会话 → -32602 且 message 含 app-server 原因。
    const error = await harness
      .request("session/load", {
        sessionId: "sess_resume_fail",
        cwd: process.cwd(),
        mcpServers: [],
      })
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain(
      "session not found: sess_resume_fail",
    );
  });

  it("load: 已在本地会话表的 sessionId 重复 load 改发 session/read（不 resume），空历史不产生回放", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const loadParams = { sessionId, cwd: process.cwd(), mcpServers: [] };
    const first = await harness.request("session/load", loadParams);
    const second = await harness.request("session/load", loadParams);
    expect(first).toEqual(second);
    // session/new 建立的会话重复 load 不再短路返回缓存：改发 session/read 拿当前
    // 消息（text 场景快照 messages 为空 → 无回放通知），且不重发 session/resume。
    await expectNoFixtureRequest(harness, "session/resume");
    const read = await waitForFixtureRequest(harness, "session/read");
    expect(read.params?.sessionId).toBe(sessionId);
  });

  it("prompt: 文本 embedded resource 拼入发送内容；resource_link 以 @name (uri) 拼入；纯文本请求不带 attachments 键", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.promptBlocks(sessionId, [
      { type: "text", text: "see this:" },
      {
        type: "resource",
        resource: { uri: "file:///a.txt", text: "EMBEDDED_TEXT_MARK", mimeType: "text/plain" },
      },
      { type: "resource_link", name: "spec", uri: "https://example.com/spec" },
    ]);
    expect(result).toEqual({ stopReason: "end_turn" });
    const send = await waitForFixtureRequest(harness, "session/send");
    expect(send.params?.content).toContain("see this:");
    expect(send.params?.content).toContain("EMBEDDED_TEXT_MARK");
    expect(send.params?.content).toContain("@spec (https://example.com/spec)");
    // 没有图片块时保持既有 wire 形状：不发 attachments 字段。
    expect("attachments" in (send.params ?? {})).toBe(false);
  });

  it("prompt: image 块 → session/send 携带 attachments（kind/dataBase64/mimeType 逐项相等）", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.promptBlocks(sessionId, [
      { type: "text", text: "look" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
    expect(result).toEqual({ stopReason: "end_turn" });
    const send = await waitForFixtureRequest(harness, "session/send");
    // 占位行：图片在其正文位置留 [image 1]。
    expect(send.params?.content).toBe("look\n[image 1]");
    expect(send.params?.attachments).toEqual([
      { kind: "image", dataBase64: "AAAA", mimeType: "image/png" },
    ]);
  });

  it("prompt: 单条超过 16 张图片 → -32602，app-server 未收到新的 session/send", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    // 先跑通一条文本 prompt 建立 echo 基线，之后数 session/send 记录条数。
    await harness.prompt(sessionId, "warm");
    await waitForFixtureRequest(harness, "session/send");
    const sendsBefore = fixtureRequests(harness).filter(
      (record) => record.method === "session/send",
    ).length;
    const blocks = Array.from({ length: 17 }, () => ({
      type: "image",
      data: "AAAA",
      mimeType: "image/png",
    }));
    const error = await harness.promptBlocks(sessionId, blocks).catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("16");
    // 拒绝发生在 session/send 之前：记录条数不变。
    const sendsAfter = fixtureRequests(harness).filter(
      (record) => record.method === "session/send",
    ).length;
    expect(sendsAfter).toBe(sendsBefore);
  });

  it("prompt: blob 资源 → -32602 明确拒绝", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness
      .promptBlocks(sessionId, [
        {
          type: "resource",
          resource: { uri: "file:///a.bin", blob: "AAAA", mimeType: "application/octet-stream" },
        },
      ])
      .catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
    expect((error as { message?: string }).message).toContain("binary blob");
    // 拒绝发生在 session/send 之前：app-server 没收到。
    await expectNoFixtureRequest(harness, "session/send");
    // M5 回归：校验失败不走占位，同一会话的下一次纯文本 prompt 仍可正常跑通。
    const retry = await harness.prompt(sessionId, "plain text");
    expect(retry).toEqual({ stopReason: "end_turn" });
  });

  it("无可用模型（available 空、current 缺失）：不绑定模型、model options 为空、回落 build", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      settings: "no-model",
    });
    const created = await harness.newSessionPromise;
    expect(created.modes).toMatchObject({ currentModeId: "build" });
    const modelOption = (created.configOptions ?? []).find((option) => option.id === "model");
    expect(modelOption).toMatchObject({ currentValue: "", options: [] });
    // 无候选 → 不绑定（app-server 未收到 session/setModel）。
    await expectNoFixtureRequest(harness, "session/setModel");
  });

  it("M0 模型绑定：current 缺失时按 lastUsed → available[0] 绑定（persistAsWorkspaceLastUsed:false）", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
      settings: "unbound",
    });
    const created = await harness.newSessionPromise;
    const setModel = await waitForFixtureRequest(harness, "session/setModel");
    // 候选 = available[0]（zcodeModelOptionSchema 无默认/推荐标记），完整
    // modelSelection 含 ref.options.reasoningLevel。
    expect(setModel.params).toEqual({
      sessionId: created.sessionId,
      model: { providerId: "prov", modelId: "m1", options: { reasoningLevel: "medium" } },
      persistAsWorkspaceLastUsed: false,
    });
    // 绑定后 new 响应的 configOptions 反映绑定结果（候选带 ref.options.reasoningLevel，
    // value 可逆编码；全量 available 保持 2 项）。
    const modelOption = (created.configOptions ?? []).find((option) => option.id === "model");
    expect(modelOption).toMatchObject({
      currentValue: "prov/m1?reasoningLevel=medium",
      options: [
        { value: "prov/m1?reasoningLevel=medium", name: "M1" },
        { value: "prov/m2", name: "M2" },
      ],
    });
  });

  it("M0 回归：set_mode 只发 current_mode_update（mode_changed 的 patch mode 不可靠不转发）", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    await harness.request("session/set_mode", { sessionId, modeId: "plan" });
    await waitForFixtureRequest(harness, "session/setMode");
    // 通知边界：handler 恒发一条 current_mode_update(plan)；mode_changed 的
    // state.updated（patch mode.current 不可靠）不再由 handleStateUpdated 转发。
    expect(updatesOfKind(harness, "current_mode_update")).toHaveLength(1);
    expect(updatesOfKind(harness, "config_option_update")).toHaveLength(0);
  });

  it("session/close: 转发 app-server session/close，之后 prompt 回 -32602", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    const result = await harness.request("session/close", { sessionId });
    expect(result).toEqual({});
    const close = await waitForFixtureRequest(harness, "session/close");
    expect(close.params).toEqual({ sessionId });
    const error = await harness.promptUnknown(sessionId).catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32602);
  });

  it("M1 重宣告：同 requestId 新协议 id 重发，客户端只收到一次请求、应答原样回传", async () => {
    harness = connectBridge({
      scenario: "permission-reannounce",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
    });
    const sessionId = await harness.sessionIdPromise;
    // 客户端延迟 2s 应答（模拟真人）：app-server 的 1s 重宣告落在等待期内。
    harness.setPermissionReplyDelay(2000);
    const result = await harness.prompt(sessionId, "run ls");
    expect(result).toEqual({ stopReason: "end_turn" });
    // app-server 重发了第二次（ra-2），桥只向客户端转发一次。
    expect(harness.permissionRequests).toHaveLength(1);
    expect(harness.permissionRequests[0]).toMatchObject({ sessionId });
    expect(answerFromChunks(harness)).toEqual({ decision: "allow" });
  });

  it("M6：客户端未声明 session.notices 时 notice 不下发", async () => {
    harness = connectBridge({
      scenario: "fail",
      clientCapabilities: { elicitation: { form: {} } },
    });
    const sessionId = await harness.sessionIdPromise;
    const error = await harness.prompt(sessionId, "hi").catch((caught: unknown) => caught);
    expect((error as { code?: number }).code).toBe(-32603);
    // turn.failed 折叠出的 notice 被丢弃（SDK 要求客户端声明 notices 后才可发）。
    expect(updatesOfKind(harness, "notice")).toHaveLength(0);
  });

  it("set_config_option(model): 非法 reasoningLevel 编码 → -32602", async () => {
    harness = connectBridge({
      scenario: "text",
      clientCapabilities: ALL_SCENARIOS_CAPABILITIES,
      echo: true,
    });
    const sessionId = await harness.sessionIdPromise;
    for (const value of [
      "prov/m2?level=high",
      "prov/m2?reasoningLevel=",
      "prov/m2?reasoningLevel=a&b=c",
    ]) {
      const error = await harness
        .request("session/set_config_option", { sessionId, configId: "model", value })
        .catch((caught: unknown) => caught);
      expect((error as { code?: number }).code).toBe(-32602);
    }
    await expectNoFixtureRequest(harness, "session/setModel");
  });
});
