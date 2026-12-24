// 真实 E2E：ACP 桥跨平台回归（stdio 命令 + Web standalone server 的 /ws/acp WS 端点 + 安全用例）。
// 用法：node acp-e2e.mjs（在完整 ZCode 仓库内运行；需先构建 @zcode/cli（dist/zcode.cjs）
// 与 @zcode/server（dist/entry-http.js），缺失时退出 2）。
//
// 环境变量：ACP_E2E_HAS_MODEL_CREDENTIALS=1 表示运行环境有真实模型凭据——S1e 走
// 「prompt 收 end_turn 且文本含 ACP_BRIDGE_OK」断言；否则走「prompt 以 -32603
// reject（turn.failed 路径）且耗时 < 120s」断言（这条不 SKIP，是 turn.failed
// 修复在真实 app-server 上的验证）。
//
// S1 stdio 命令（node zcode.cjs acp）——顺序正确的全链路：
//   S1a initialize：agentInfo.name === "zcode"、agentCapabilities.loadSession === true；
//   S1b session/new：sessionId 非空、modes 6 项、currentModeId 非空、无模型环境
//       configOptions.model.options 为空（M0 不绑定、照常返回）；
//   S1c session/set_mode(plan) → 成功且收到 current_mode_update（plan）；再切回 build；
//   S1d session/set_config_option(thought_level = 当前值) → 成功（该配置项存在时）；
//       set_config_option(未知 optionId) → -32602；
//   S1e session/prompt：凭据环境 end_turn + ACP_BRIDGE_OK；无凭据 -32603 且 < 120s；
//   S1f session/prompt + 立即 session/cancel（长任务）→ cancelled；无凭据下无法到达
//       取消阶段时记录实际行为（NOTE，不判失败）；
//   S1g session/load(同一 sessionId) → 成功返回 modes（本地会话表短路，不再 resume）；
//   S1h session/close → 成功；CLI 子进程正常退出。
//   （注：真实 app-server 在 session/close 释放会话后进程自然退出，同一连接上
//   close→load 的真实 resume 路径不可达，故不含该步；resume 路径由桥的单元测试
//   覆盖，跨进程冷恢复由 S2 断开重连语义保障。）
// S2 Web server /ws/acp（ZCODE_SERVER_ACP=1 + token）：
//   S2a GET /api/acp/info 返回 enabled/configured/bundleConfigured；
//   S2b SDK client 经 WS（?token=）initialize + session/new 往返成功（session/new
//       同时断言 modes 6 项）；
//   S2c POST /api/acp/enabled {enabled:false} 后 info.enabled=false 且 upgrade 403；
//   S2d [Linux] WS 断开后 server 的 app-server 子进程被回收（/proc children 回落）。
// S3 安全用例：
//   S3a 未装配（无 ZCODE_SERVER_ACP）server：GET /ws/acp upgrade 403、/api/acp/info disabled 语义；
//   S3b 装配 + token：WS 无 token 拒连（401）；
//   S3c 装配：跨站 Origin upgrade 403。
//
// 任一步超过 120s 判 FAIL；全部通过打印 === ACP-E2E PASS ===、退出 0；逐用例打印
// ok/FAIL <用例名>（耗时 ms）。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { client, ndJsonStream } from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import WebSocket from "ws";

// 路径由脚本位置推导（本脚本位于 apps/zcode-cli/，仓库根再上溯两级），不硬编码机器路径。
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = join(REPO_ROOT, "apps", "zcode-cli", "packages", "cli", "dist", "zcode.cjs");
const SERVER_ENTRY = join(REPO_ROOT, "packages", "server", "dist", "entry-http.js");
const STEP_TIMEOUT_MS = 120_000;
const HAS_MODEL_CREDENTIALS = process.env["ACP_E2E_HAS_MODEL_CREDENTIALS"] === "1";

// ZCode 6 个会话模式（packages/shared zcode-protocol-legacy-types.ts zcodeSessionModeSchema）。
const EXPECTED_MODE_IDS = ["plan", "build", "edit", "yolo", "guarded", "auto"];

class AssertError extends Error {}

function assert(condition, message) {
  if (!condition) throw new AssertError(message);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 任一步超过 120s 判 FAIL：不能让 e2e 挂死。 */
function withTimeout(promise, label, ms = STEP_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new AssertError(`${label}: timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 逐用例计时打印 ok/FAIL；失败抛出由调用方决定整体退出。 */
async function step(name, fn) {
  const started = Date.now();
  try {
    await withTimeout(fn(), name);
    console.log(`ok ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    console.log(`FAIL ${name} (${Date.now() - started}ms): ${error?.message ?? error}`);
    throw error instanceof AssertError
      ? error
      : new AssertError(`${name}: ${error?.message ?? error}`);
  }
}

/** NOTE：预期内的环境限制（如无凭据环境无法到达某路径），记录实际行为不判失败。 */
function note(name, message) {
  console.log(`NOTE ${name}: ${message}`);
}

/** 手写带 Upgrade 头的 GET，返回 {status, body}；401/403 等拒绝是普通 HTTP 响应。 */
function rawUpgradeRequest(port, path, headers = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          ...headers,
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolvePromise({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolvePromise({ status: response.statusCode ?? 101, body: "" });
    });
    request.on("error", rejectPromise);
    request.end();
  });
}

/** 探活：/api/* 是 token 保护路径，配置了 token 的部署必须带 ?token= 才有 2xx。 */
async function waitForServer(port, token, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/api/server-info${token ? `?token=${token}` : ""}`,
      );
      if (response.ok) return;
    } catch {
      // 尚未监听
    }
    await sleep(300);
  }
  throw new AssertError(`server on :${port} not ready within ${timeoutMs}ms`);
}

// v4.0.0 起 server 创建服务必须有凭据密钥（缺失启动即抛
// CREDENTIAL_SECURE_STORAGE_UNAVAILABLE）。每次运行随机生成、只传给子进程，
// 绝不打印；数据目录同步隔离到一次性临时目录（同 standaloneServerPrepareSession
// 测试的 ZCODE_DATA_BASE_DIR 做法）并把 HOME 一并指过去。这套隔离只覆盖
// spawnServer 启动的 server 子进程（S2/S3 场景）及其 app-server 子进程；S1 的
// CLI 子进程不做隔离、沿用运行环境自身的数据目录，故本脚本应在容器或一次性
// 环境里运行。
const CREDENTIAL_SECRET = randomBytes(20).toString("hex");

function spawnServer(port, extraEnv) {
  const dataDir = mkdtempSync(join(tmpdir(), "acp-e2e-data-"));
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port),
      ZCODE_SERVER_WORKSPACE: mkdtempSync(join(tmpdir(), "acp-e2e-ws-")),
      ZCODE_CREDENTIAL_SECRET: CREDENTIAL_SECRET,
      ZCODE_DATA_BASE_DIR: dataDir,
      HOME: dataDir,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // 诊断输出直通（waitForServer 失败时能看到 server 侧报错）。
  child.stdout.on("data", (chunk) => process.env["ACP_E2E_VERBOSE"] && process.stdout.write(chunk));
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  return child;
}

/** Linux：读 /proc/<pid>/task/<pid>/children 拿直接子进程 pid 列表。 */
function childPids(pid) {
  if (process.platform !== "linux") return undefined;
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------
// S1 stdio 命令
// ---------------------------------------------------------------
async function runStdioScenario() {
  if (!existsSync(CLI)) {
    console.error(`missing ${CLI}; build @zcode/cli first (exit 2)`);
    process.exit(2);
  }
  const cwd = mkdtempSync(join(tmpdir(), "acp-e2e-stdio-"));
  const child = spawn(process.execPath, [CLI, "acp"], { cwd, stdio: ["pipe", "pipe", "inherit"] });

  const app = client({ name: "acp-e2e" });
  // session/update 通知收集（agent_message_chunk 拼接与 current_mode_update 断言）。
  // 注意：SDK 的 onNotification 在 connect 时固化 handler，必须在 connect 之前注册。
  const messageChunks = [];
  const modeUpdates = [];
  app.onNotification("session/update", (context) => {
    const update = context.params?.update ?? {};
    if (update.sessionUpdate === "agent_message_chunk") {
      messageChunks.push(update.content?.text ?? "");
    } else if (update.sessionUpdate === "current_mode_update") {
      modeUpdates.push(update.currentModeId);
    }
  });
  const conn = await app.connect(
    ndJsonStream(
      new WritableStream({
        write(chunk) {
          child.stdin.write(chunk);
        },
      }),
      new ReadableStream({
        start(controller) {
          let buffer = "";
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (chunk) => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, index);
              buffer = buffer.slice(index + 1);
              if (line.trim()) controller.enqueue(new TextEncoder().encode(`${line}\n`));
            }
          });
        },
      }),
    ),
  );
  const request = (method, params) => conn.agent.request(method, params);
  const notify = (method, params) => conn.agent.notify(method, params);

  let sessionId;
  try {
    await step("S1a initialize (agentInfo + loadSession capability)", async () => {
      const init = await request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "acp-e2e", version: "0" },
      });
      assert(init?.agentInfo?.name === "zcode", `agentInfo: ${JSON.stringify(init?.agentInfo)}`);
      assert(init?.agentCapabilities?.loadSession === true, "agentCapabilities.loadSession");
    });

    let newSessionResponse;
    await step("S1b session/new (sessionId + 6 modes)", async () => {
      const created = await request("session/new", { cwd, mcpServers: [] });
      newSessionResponse = created;
      sessionId = created?.sessionId;
      assert(typeof sessionId === "string" && sessionId.length > 0, "sessionId");
      const modeIds = (created?.modes?.availableModes ?? []).map((mode) => mode.id);
      assert(
        modeIds.length === 6 && EXPECTED_MODE_IDS.every((id) => modeIds.includes(id)),
        `availableModes: ${JSON.stringify(modeIds)}`,
      );
      assert(
        typeof created?.modes?.currentModeId === "string" && created.modes.currentModeId.length > 0,
        "currentModeId",
      );
      // M0：无模型环境（available 空、current 缺失）不绑定、照常返回。
      const modelOption = (created?.configOptions ?? []).find((option) => option.id === "model");
      assert(
        modelOption !== undefined,
        `configOptions.model: ${JSON.stringify(created?.configOptions)}`,
      );
      const optionValues = (modelOption?.options ?? []).map((option) => option.value);
      assert(
        optionValues.length === 0,
        `model options should be empty without credentials: ${JSON.stringify(optionValues)}`,
      );
    });

    await step("S1c set_mode(plan) + current_mode_update, back to build", async () => {
      const setResult = await request("session/set_mode", { sessionId, modeId: "plan" });
      assert(setResult !== undefined, "set_mode(plan) result");
      // current_mode_update 经 wire 异步到达，自旋等待。
      const deadline = Date.now() + 10_000;
      while (!modeUpdates.includes("plan") && Date.now() < deadline) await sleep(100);
      assert(
        modeUpdates.includes("plan"),
        `current_mode_update(plan): ${JSON.stringify(modeUpdates)}`,
      );
      await request("session/set_mode", { sessionId, modeId: "build" });
      const deadline2 = Date.now() + 10_000;
      while (!modeUpdates.includes("build") && Date.now() < deadline2) await sleep(100);
      assert(
        modeUpdates.includes("build"),
        `current_mode_update(build): ${JSON.stringify(modeUpdates)}`,
      );
    });

    await step("S1d set_config_option (thought_level + unknown optionId)", async () => {
      // thought_level 配置项是否存在取决于真实会话 settings（无凭据环境可能未启用）；
      // 存在才设置当前值，不存在记录 NOTE。
      const thoughtLevel = (newSessionResponse?.configOptions ?? []).find(
        (option) => option.id === "thought_level",
      );
      if (thoughtLevel) {
        const setResult = await request("session/set_config_option", {
          sessionId,
          configId: "thought_level",
          value: thoughtLevel.currentValue,
        });
        assert(setResult !== undefined, "set_config_option(thought_level) result");
      } else {
        note(
          "S1d",
          "thought_level config option not exposed by real app-server settings; skipped set",
        );
      }
      const unknown = await request("session/set_config_option", {
        sessionId,
        configId: "nonexistent_option",
        value: "x",
      }).catch((error) => error);
      assert(
        unknown?.code === -32602,
        `unknown optionId expected -32602, got ${JSON.stringify(unknown?.code)}`,
      );
    });

    await step(
      HAS_MODEL_CREDENTIALS
        ? "S1e prompt (credentials: end_turn + ACP_BRIDGE_OK)"
        : "S1e prompt (no credentials: -32603 turn.failed)",
      async () => {
        if (HAS_MODEL_CREDENTIALS) {
          const prompted = await request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "只回复 ACP_BRIDGE_OK 这串字符" }],
          });
          assert(
            prompted?.stopReason === "end_turn",
            `stopReason: ${JSON.stringify(prompted?.stopReason)}`,
          );
          const text = messageChunks.join("");
          assert(text.includes("ACP_BRIDGE_OK"), `chunks: ${JSON.stringify(text.slice(0, 120))}`);
        } else {
          // 无凭据：turn.failed 路径必须以 -32603 reject 且不能挂住。
          const started = Date.now();
          const error = await request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "hello" }],
          }).catch((caught) => caught);
          const elapsed = Date.now() - started;
          assert(
            error && error.code === -32603,
            `expected -32603, got ${JSON.stringify(error?.code ?? error?.message ?? error)}`,
          );
          assert(elapsed < 120_000, `prompt took ${elapsed}ms`);
          // 区分「session/send 被拒」与「turn.failed」：消息必须带 turn failed 与原因。
          assert(
            typeof error.message === "string" && error.message.includes("turn failed"),
            `message should contain "turn failed": ${JSON.stringify(error.message)}`,
          );
          assert(
            typeof error.message === "string" && error.message.includes("Select a model"),
            `message should contain "Select a model": ${JSON.stringify(error.message)}`,
          );
          note("S1e", `turn.failed path settled in ${elapsed}ms`);
        }
      },
    );

    await step("S1f prompt + immediate cancel (long task)", async () => {
      const promptPromise = request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "从 1 数到 5000，每个数字单独一行" }],
      }).catch((caught) => ({ error: caught }));
      await notify("session/cancel", { sessionId });
      const settled = await promptPromise;
      if (settled?.error) {
        // 无凭据环境下 turn 在取消到达前已失败（turn.failed）——记录实际行为。
        note(
          "S1f",
          `cancel path unreachable: prompt settled with ${JSON.stringify(settled.error?.code ?? settled.error?.message)}`,
        );
        return;
      }
      assert(
        settled?.stopReason === "cancelled",
        `stopReason: ${JSON.stringify(settled?.stopReason)}`,
      );
    });

    await step("S1g session/load (same sessionId, local short-circuit)", async () => {
      const loaded = await request("session/load", { sessionId, cwd, mcpServers: [] });
      assert(loaded?.modes !== undefined, `modes: ${JSON.stringify(loaded)}`);
      const modeIds = (loaded?.modes?.availableModes ?? []).map((mode) => mode.id);
      assert(
        modeIds.length === 6 && EXPECTED_MODE_IDS.every((id) => modeIds.includes(id)),
        `availableModes: ${JSON.stringify(modeIds)}`,
      );
    });

    await step("S1h session/close + CLI process exit", async () => {
      const closed = await request("session/close", { sessionId });
      assert(closed !== undefined, "close result");
      const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
      child.kill("SIGTERM");
      const code = await exited;
      assert(code === null || code === 0, `CLI exit code: ${code}`);
    });
  } finally {
    if (!child.killed) child.kill("SIGKILL");
  }
}

// ---------------------------------------------------------------
// S2/S3 Web server /ws/acp
// ---------------------------------------------------------------
async function runServerScenario() {
  if (!existsSync(SERVER_ENTRY)) {
    console.error(`missing ${SERVER_ENTRY}; build @zcode/server first (exit 2)`);
    process.exit(2);
  }
  const port = 3391;
  const token = "acp-e2e-token";
  const wsBase = `ws://127.0.0.1:${port}/ws/acp`;
  const server = spawnServer(port, {
    ZCODE_SERVER_ACP: "1",
    ZCODE_CLI_BUNDLE: CLI,
    ZCODE_SERVER_AUTH_TOKEN: token,
  });
  try {
    await waitForServer(port, token);

    // S2a 状态端点（实时语义，非启动快照）。
    const info1 = await (
      await fetch(`http://127.0.0.1:${port}/api/acp/info?token=${token}`)
    ).json();
    assert(info1.enabled === true, `S2a info.enabled: ${JSON.stringify(info1)}`);
    assert(info1.configured === true, "S2a info.configured");
    assert(info1.authRequired === true, "S2a info.authRequired");
    assert(info1.bundleConfigured === true, "S2a info.bundleConfigured");
    console.log("PASS S2a /api/acp/info:", JSON.stringify(info1));

    // S2b SDK client 经 WS（?token=）跑 initialize + session/new（含 modes 断言）。
    const app = client({ name: "acp-e2e-ws" });
    const stream = createWebSocketStream(`${wsBase}?token=${token}`, { WebSocket });
    const conn = await app.connect(stream);
    const init = await conn.agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "acp-e2e-ws", version: "0" },
    });
    assert(
      init?.agentInfo?.name === "zcode",
      `S2b ws initialize: ${JSON.stringify(init?.agentInfo)}`,
    );
    assert(init?.agentCapabilities?.loadSession === true, "S2b loadSession capability");
    const created = await conn.agent.request("session/new", {
      cwd: process.env["ZCODE_SERVER_WORKSPACE"] ?? tmpdir(),
      mcpServers: [],
    });
    assert(
      typeof created?.sessionId === "string" && created.sessionId.length > 0,
      "S2b ws session/new",
    );
    const modeIds = (created?.modes?.availableModes ?? []).map((mode) => mode.id);
    assert(
      modeIds.length === 6 && EXPECTED_MODE_IDS.every((id) => modeIds.includes(id)),
      `S2b modes: ${JSON.stringify(modeIds)}`,
    );
    console.log("PASS S2b ws initialize + session/new:", created.sessionId);

    // S2d（Linux）：session/new 已 spawn app-server 子进程；断开 WS 后必须回收。
    const childrenBefore = childPids(server.pid);
    const hadChild = Array.isArray(childrenBefore) && childrenBefore.length > 0;
    if (process.platform === "linux") {
      assert(hadChild, `S2d expected app-server child under server pid ${server.pid}`);
    }
    await conn.close();
    await sleep(1500);
    if (process.platform === "linux") {
      const childrenAfter = childPids(server.pid) ?? [];
      const leaked = childrenBefore.filter((pid) => childrenAfter.includes(pid));
      assert(
        leaked.length === 0,
        `S2d leaked app-server pids after disconnect: ${leaked.join(",")}`,
      );
      console.log("PASS S2d ws disconnect reclaims app-server subprocess");
    } else {
      console.log("SKIP S2d subprocess reclaim check (non-linux)");
    }

    // S2c 运行时关停：POST /api/acp/enabled → info.enabled=false → upgrade 403。
    const toggle = await fetch(`http://127.0.0.1:${port}/api/acp/enabled?token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert(toggle.ok, `S2c re-enable failed: HTTP ${toggle.status}`);
    const disable = await fetch(`http://127.0.0.1:${port}/api/acp/enabled?token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert(disable.ok, `S2c disable failed: HTTP ${disable.status}`);
    const disabledInfo = await disable.json();
    assert(disabledInfo.enabled === false, "S2c info.enabled after disable");
    const rejected = await rawUpgradeRequest(port, `/ws/acp?token=${token}`);
    assert(rejected.status === 403, `S2c upgrade after disable: HTTP ${rejected.status}`);
    console.log("PASS S2c runtime disable closes endpoint (upgrade 403)");

    // S3b 装配 + token：无 token 的 WS 升级被 auth 中间件拒绝。
    const noToken = await rawUpgradeRequest(port, "/ws/acp");
    assert(noToken.status === 401, `S3b upgrade without token: HTTP ${noToken.status}`);
    console.log("PASS S3b ws upgrade without token rejected (401)");

    // S3c 跨站 Origin：带 token 也拒。
    const crossSite = await rawUpgradeRequest(port, `/ws/acp?token=${token}`, {
      Origin: "http://evil.example",
    });
    assert(crossSite.status === 403, `S3c cross-site upgrade: HTTP ${crossSite.status}`);
    console.log("PASS S3c cross-site Origin upgrade rejected (403)");
  } finally {
    server.kill("SIGTERM");
    await sleep(500);
    server.kill("SIGKILL");
  }

  // S3a 未装配（无 ZCODE_SERVER_ACP）：disabled 语义而不是 404。
  const port2 = 3392;
  const server2 = spawnServer(port2, {});
  try {
    await waitForServer(port2, "");
    const info = await (await fetch(`http://127.0.0.1:${port2}/api/acp/info`)).json();
    assert(
      info.enabled === false && info.configured === false,
      `S3a info: ${JSON.stringify(info)}`,
    );
    const upgrade = await rawUpgradeRequest(port2, "/ws/acp");
    // @hono/node-ws 对被拒的 upgrade 只写状态行（Content-Length: 0），body 恒空；
    // 403 状态码即 disabled 语义。
    assert(upgrade.status === 403, `S3a upgrade not configured: HTTP ${upgrade.status}`);
    console.log("PASS S3a unconfigured server rejects /ws/acp (403)");
  } finally {
    server2.kill("SIGTERM");
    await sleep(500);
    server2.kill("SIGKILL");
  }
}

try {
  await runStdioScenario();
  await runServerScenario();
  console.log("=== ACP-E2E PASS ===");
  process.exit(0);
} catch (error) {
  console.error(`FAIL ${error?.message ?? error}`);
  process.exit(1);
}
