// harnessAdminHttp e2e：真实 createHttpServer（随机端口、loopback）+ 真实 assembly +
// createServerHostServices + 进程内 socket 对的 V4 通道，验证管理接口闭环——loopback
// 放行、配置文件原子写 0600、upsert 热生效（V4 通道随即创建 echo 会话）、delete 后
// harnessNotFound、test 连接探测、跨站/415/400 门禁、未装配 admin 的回退语义。
// 注意：触发 @zcode/services（paths.ts 缓存 env）的 import 必须在 ZCODE_DATA_BASE_DIR
// 设置之后（动态 import 保证顺序，同 harnessHostAssembly.e2e.test.ts）。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CommandEnvelope, ConversationTopicWireFrame } from "@zcode/shared/zcode-protocol-v4";
import { applyConversationDelta } from "@zcode/shared/zcode-protocol-v4";
import type { HarnessHostAssembly } from "../../src/agent-harness/harnessHostAssembly.js";

vi.setConfig({ testTimeout: 90_000 });
const execFileAsync = promisify(execFile);

const echoAgentPath = fileURLToPath(new URL("./echo-agent.mjs", import.meta.url));

const dataBaseDir = await mkdtemp(path.join(tmpdir(), "zcode-harness-admin-e2e-"));
process.env.ZCODE_DATA_BASE_DIR = dataBaseDir;

const { SocketProtocol } = await import("@zcode/rpc");
const { ChannelClient, ProxyChannel } = await import("@zcode/rpc");
const { createInMemorySocketPair } =
  await import("../../src/web-remote/webRemoteControlRelaySocket.js");
const { createHttpServer, setupChannelServerOverSocket } = await import("../../src/http.js");
const { ServiceCollection } = await import("@zcode/services");
const { createServerHostServices, disposeServiceResourcesAndWait } =
  await import("@zcode/services/node");
const { createHarnessHostAssembly } =
  await import("../../src/agent-harness/harnessHostAssembly.js");
const { createHarnessConfigStore } = await import("../../src/agent-harness/harnessConfig.js");
const { createHarnessAdmin } = await import("../../src/agent-harness/harnessAdmin.js");
type IZCodeAgentService = import("@zcode/services").IZCodeAgentService;

const SERVER_ID = "harness-admin-e2e-server";
const CONFIG_PATH = path.join(dataBaseDir, "agent-harness.json");
const STORE_DIR = path.join(dataBaseDir, "agent-harness", "sessions");
const WORKSPACE = path.join(dataBaseDir, "workspace");
const STATE_FILE = path.join(dataBaseDir, "echo-state.txt");
const MARK = `m${Math.random().toString(36).slice(2, 8)}`;

async function echoProcessCount(): Promise<number> {
  try {
    const { stdout } = await execFileAsync("pgrep", ["-f", `echo-agent\\.mjs --mark=${MARK}`]);
    return stdout.split("\n").filter((line) => line.trim() !== "").length;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return 0;
    throw error;
  }
}

interface TestContext {
  services: Awaited<ReturnType<typeof createServerHostServices>>["services"];
  client: ChannelClient;
  agentService: IZCodeAgentService;
}

let host: TestContext | undefined;
let assembly: HarnessHostAssembly | undefined;
let httpServer: ReturnType<typeof createHttpServer> | undefined;
let baseUrl = "";
let commandCounter = 0;

function envelopeOf(args: {
  type: CommandEnvelope["type"];
  payload: unknown;
  sessionId?: string | null;
}): CommandEnvelope {
  commandCounter += 1;
  return {
    commandId: `cmd_${commandCounter}`,
    clientId: "admin_e2e",
    sessionId: args.sessionId ?? null,
    type: args.type,
    payload: args.payload,
    issuedAt: Date.now(),
  };
}

async function postJson(
  route: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const ECHO_ENTRY = {
  id: "echo",
  name: "Echo",
  command: process.execPath,
  args: [echoAgentPath, `--mark=${MARK}`],
  env: { ECHO_STATE_FILE: STATE_FILE },
};

beforeAll(async () => {
  // v4.0.0 起需要托管凭据密钥（无头环境无 Secret Service），同 2b-1 e2e 预置。
  await mkdir(path.join(dataBaseDir, ".zcode", "v2"), { recursive: true });
  await writeFile(path.join(dataBaseDir, ".zcode", "v2", "credential-secret"), "x".repeat(40), {
    mode: 0o600,
  });
  await mkdir(WORKSPACE, { recursive: true });
  // 启动时配置文件已存在（占位 disabled）：新激活判据「文件存在」→ 路由层装配，
  // upsert 后才能热生效（否则 requiresRestart:true、池不存在、V4 通道不可达）。
  await writeFile(
    CONFIG_PATH,
    `${JSON.stringify({
      version: 1,
      harnesses: [{ id: "placeholder", command: "/bin/echo", enabled: false }],
    })}\n`,
    "utf8",
  );
  const created = createHarnessHostAssembly({
    configFilePath: CONFIG_PATH,
    storeDir: STORE_DIR,
    log: () => {},
  });
  assembly = created;
  const loaded = await created.load();
  expect(loaded.active).toBe(true);
  expect(loaded.harnessCount).toBe(0);

  const { services } = await createServerHostServices({
    sourceServerId: SERVER_ID,
    zcodeBuiltinProviderConfigFilePath: path.join(dataBaseDir, "builtin-providers.json"),
    wrapAgentService: loaded.wrapAgentService!,
  });
  const { left, right } = createInMemorySocketPair();
  setupChannelServerOverSocket(left, services, "web-remote-replayable");
  const client = new ChannelClient(new SocketProtocol(right));
  const agentService = ProxyChannel.toService<IZCodeAgentService>(client.getChannel("zcode-agent"));
  await agentService.helloConversationV4();
  await agentService.initializeConversationV4({
    kind: "clientHello",
    protocolVersion: 3,
    clientId: "admin_e2e",
    clientKind: "web",
    appVersion: "test",
  });
  host = { services, client, agentService };

  const admin = createHarnessAdmin({
    assembly: created,
    configStore: createHarnessConfigStore({ filePath: CONFIG_PATH, log: () => {} }),
    log: () => {},
    hasAuthToken: false,
    allowLan: false,
  });
  httpServer = createHttpServer(new ServiceCollection(), 0, {
    host: "127.0.0.1",
    agentHarnessAdmin: admin,
  });
  await once(httpServer, "listening");
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (httpServer !== undefined) httpServer.close();
  if (host !== undefined) {
    host.client.dispose();
    await disposeServiceResourcesAndWait(host.services);
    host = undefined;
  }
  await assembly?.dispose();
  assembly = undefined;
  await vi.waitFor(async () => expect(await echoProcessCount()).toBe(0), { timeout: 20_000 });
  await rm(dataBaseDir, { recursive: true, force: true });
});

describe("GET /api/agent-harness（脱敏列表）", () => {
  it("loopback 放行：available + manage=allowed + 占位配置（env 只暴露键名）", async () => {
    const response = await fetch(`${baseUrl}/api/agent-harness`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.available).toBe(true);
    expect(body.manage).toBe("allowed");
    expect(body.active).toBe(true);
    expect(body.enabledCount).toBe(0);
    expect(body.workspaceInstances).toBe(0);
    expect((body.harnesses as Array<Record<string, unknown>>)[0]?.id).toBe("placeholder");
  });
});

describe("POST /api/agent-harness/upsert（写路径闭环）", () => {
  it("loopback upsert 成功：文件出现且 0600、requiresRestart:false", async () => {
    const { status, body } = await postJson("/api/agent-harness/upsert", ECHO_ENTRY);
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.requiresRestart).toBe(false);
    const harness = body.harness as Record<string, unknown>;
    expect(harness).toMatchObject({ id: "echo", enabled: true, envKeys: ["ECHO_STATE_FILE"] });
    const stats = await stat(CONFIG_PATH);
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it("跨站 Origin → 403；非 JSON → 415；非法 body → 400", async () => {
    const crossSite = await postJson("/api/agent-harness/upsert", ECHO_ENTRY, {
      Origin: "https://evil.example.com",
    });
    expect(crossSite.status).toBe(403);
    const textPlain = await fetch(`${baseUrl}/api/agent-harness/upsert`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(textPlain.status).toBe(415);
    const badBody = await postJson("/api/agent-harness/upsert", { id: "x", command: "rel/path" });
    expect(badBody.status).toBe(400);
    // 错误文案只描述结构位置，不回显值。
    expect(badBody.body.error).not.toContain("rel/path");
  });
});

describe("POST /api/agent-harness/reveal（args 原文回填视图）", () => {
  it("loopback：200 且 args 原文可见、env 只暴露键名；未知 id → 404", async () => {
    const entry = {
      id: "reveal-e2e",
      name: "Reveal",
      command: "/bin/echo",
      // 占位密钥字面量：args 原文必须经 reveal 回填，绝不进脱敏列表。
      args: ["--api-key=E2E_ARGS_SECRET"],
      env: { REVEAL_TOKEN: "E2E_REVEAL_SECRET" },
    };
    expect((await postJson("/api/agent-harness/upsert", entry)).status).toBe(200);
    try {
      const { status, body } = await postJson("/api/agent-harness/reveal", { id: entry.id });
      expect(status).toBe(200);
      expect(body).toEqual({
        id: entry.id,
        name: "Reveal",
        command: "/bin/echo",
        args: ["--api-key=E2E_ARGS_SECRET"],
        enabled: true,
        envKeys: ["REVEAL_TOKEN"],
      });
      // env 值仍然不出；脱敏列表同样不含 args 原文。
      expect(JSON.stringify(body)).not.toContain("E2E_REVEAL_SECRET");
      const list = (await (await fetch(`${baseUrl}/api/agent-harness`)).json()) as {
        harnesses: Array<Record<string, unknown>>;
      };
      expect(JSON.stringify(list)).not.toContain("E2E_ARGS_SECRET");
      const missing = await postJson("/api/agent-harness/reveal", { id: "no-such" });
      expect(missing.status).toBe(404);
    } finally {
      await postJson("/api/agent-harness/delete", { id: entry.id });
    }
  });
});

describe("upsert 热生效 → V4 通道闭环", () => {
  it("upsert 后随即经 V4 创建 echo 会话、发消息收回显", async () => {
    const ctx = host!;
    const collector = collectFrames(ctx.agentService);
    try {
      const createAck = await ctx.agentService.sendConversationCommandV4({
        workspacePath: WORKSPACE,
        envelope: envelopeOf({
          type: "createSession",
          payload: { workspaceId: "ws", config: { harness: { id: "echo" } } },
        }),
      });
      expect(createAck.status).toBe("accepted");
      const sessionId = (createAck.result as { sessionId: string }).sessionId;
      const { ack } = await ctx.agentService.subscribeConversationV4({
        workspacePath: WORKSPACE,
        sessionId,
      });
      expect(ack.mode).toBe("snapshot");
      await vi.waitFor(() => expect(collector.frames.length).toBeGreaterThanOrEqual(1));
      const sendAck = await ctx.agentService.sendConversationCommandV4({
        workspacePath: WORKSPACE,
        envelope: envelopeOf({
          type: "sendText",
          payload: { text: "ADMIN 回显" },
          sessionId,
        }),
      });
      expect(sendAck.status).toBe("accepted");
      await waitForTextInFrames(collector.frames, sessionId, "ADMIN 回显");
      await expect(echoProcessCount()).resolves.toBe(1);
      // 池观测：一个工作区实例。
      const list = (await (await fetch(`${baseUrl}/api/agent-harness`)).json()) as Record<
        string,
        unknown
      >;
      expect(list.workspaceInstances).toBe(1);
    } finally {
      collector.dispose();
    }
  });
});

describe("POST /api/agent-harness/delete", () => {
  it("delete 后经 V4 新建同 id 会话回 harnessNotFound 失败 ACK；幂等", async () => {
    const ctx = host!;
    const { status, body } = await postJson("/api/agent-harness/delete", { id: "echo" });
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    const createAck = await ctx.agentService.sendConversationCommandV4({
      workspacePath: WORKSPACE,
      envelope: envelopeOf({
        type: "createSession",
        payload: { workspaceId: "ws", config: { harness: { id: "echo" } } },
      }),
    });
    expect(createAck.status).toBe("failed");
    expect(createAck.reasonCode).toBe("fault.command.harnessNotFound");
    // 幂等：再删一次仍 ok。
    expect((await postJson("/api/agent-harness/delete", { id: "echo" })).body.ok).toBe(true);
  });
});

describe("POST /api/agent-harness/test（连接探测）", () => {
  it("回声 agent：ok:true + agentInfo + capabilities", async () => {
    const { status, body } = await postJson("/api/agent-harness/test", {
      command: process.execPath,
      args: [echoAgentPath],
    });
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.agentInfo).toEqual({ name: "echo-agent", version: "test" });
    expect(body.capabilities).toMatchObject({ loadSession: true });
  });

  it("坏命令：ok:false 且 error 不含 args/env 值", async () => {
    const { status, body } = await postJson("/api/agent-harness/test", {
      command: process.execPath,
      // node 把 -e 之后的参数当 argv（不进脚本、不被输出）；error 只含退出码与
      // 脱敏 stderr，不含 args/env 值。
      args: ["-e", "process.exit(3);", "ARGS_MARKER_E2E"],
      env: { SECRET_VAR: "ENV_SECRET_E2E" },
    });
    expect(status).toBe(200);
    expect(body.ok).toBe(false);
    const error = body.error as string;
    expect(error).toContain("code=3");
    expect(error).not.toContain("ARGS_MARKER_E2E");
    expect(error).not.toContain("ENV_SECRET_E2E");
  });
});

describe("未装配 admin（不传 option）", () => {
  it("GET 回 { available: false }；写接口 404", async () => {
    const bare = createHttpServer(new ServiceCollection(), 0, { host: "127.0.0.1" });
    await once(bare, "listening");
    const address = bare.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const list = await fetch(`http://127.0.0.1:${port}/api/agent-harness`);
      expect(await list.json()).toEqual({ available: false });
      const upsert = await fetch(`http://127.0.0.1:${port}/api/agent-harness/upsert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(upsert.status).toBe(404);
      const reveal = await fetch(`http://127.0.0.1:${port}/api/agent-harness/reveal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(reveal.status).toBe(404);
    } finally {
      bare.close();
    }
  });
});

/** 帧收集器与回显等待（照 harnessHostAssembly.e2e.test.ts）。 */
function collectFrames(agentService: IZCodeAgentService) {
  const frames: ConversationTopicWireFrame[] = [];
  const disposable = agentService.onDynamicConversationFrame({ workspacePath: WORKSPACE })(
    (frame) => frames.push(frame as ConversationTopicWireFrame),
  );
  return { frames, dispose: disposable.dispose };
}

async function waitForTextInFrames(
  frames: ConversationTopicWireFrame[],
  sessionId: string,
  needle: string,
): Promise<void> {
  await vi.waitFor(() => {
    const first = frames[0];
    if (first === undefined || first.frame.payload.kind !== "snapshot") {
      throw new Error("first frame is not a snapshot");
    }
    let reduced = first.frame.payload.snapshot;
    for (const frame of frames.slice(1)) {
      if (frame.frame.payload.kind !== "deltas") continue;
      reduced = frame.frame.payload.deltas.reduce(applyConversationDelta, reduced);
    }
    const text = reduced.rows.window
      .filter((row) => row.kind === "assistantText")
      .map((row) => (row as { text?: string }).text ?? "")
      .join("");
    if (!text.includes(needle)) throw new Error(`no "${needle}" in frames yet`);
  });
}
