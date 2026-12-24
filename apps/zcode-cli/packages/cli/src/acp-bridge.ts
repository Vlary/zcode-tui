import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createAcpBridgeAgent } from "@zcode/adapters/acp";
import type { RunContext } from "@zcode/shared-types";
import { installStderrConsoleBoundary } from "./protocol-console.js";

// ============================================================
// ACP <-> ZCode Protocol 桥（stdio 宿主）
// ============================================================
// `zcode acp` 以 ACP（Agent Client Protocol）agent 身份服务 stdio：Zed 等
// ACP 客户端可直接驱动本 CLI。桥接核心在 @zcode/adapters/acp（与
// @zcode/server 的 /ws/acp WS 端点共用）；本文件只做 stdio 宿主编排——
// spawn 本 CLI 入口作为 `zcode app-server` 子进程、以 NDJSON over stdio
// 连接 ACP 客户端流。stdio 帧格式与命令入口行为保持不变。

declare const __CLI_VERSION__: string;

export async function runAcpServer(ctx: RunContext): Promise<number> {
  // 本进程的 stdout 是 ACP 的 NDJSON 协议通道：依赖库运行期的 console.log 等普通
  // 输出混进去会让客户端 JSON 解析崩溃。`acp` 不算 protocol 命令（main.ts 的
  // isProtocolServerInvocation 只认 app-server/agent-server），入口边界不生效，
  // 这里在启动 agent 与桥之前安装与 app-server/TUI 同款的 console→stderr 边界
  // （console.error 本就写 stderr，行为不变）。
  installStderrConsoleBoundary(process.stderr);
  const selfEntry = process.argv[1];
  const bridge = createAcpBridgeAgent({
    // stdio 命令沿用旧 spawn 形态：node <zcode 入口> app-server。
    // 必须带 --standalone：app-server 默认不读共享凭据库（账户配置由主机经
    // provider/updateAccountConfig 推送），而 stdio 宿主没有宿主进程可推送，
    // 不带它时登录账户的 provider 因 entitled 缺失不可执行。
    spawnAppServer: () => ({
      command: process.execPath,
      args: [selfEntry ?? "zcode", "app-server", "--standalone"],
    }),
    agentVersion: __CLI_VERSION__,
    log: (message) => ctx.stderr.write(`${message}\n`),
  });

  const { Readable, Writable } = await import("node:stream");
  bridge.connect(
    ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
  ctx.stderr.write(`zcode acp: serving ACP on stdio (v${__CLI_VERSION__})\n`);
  await new Promise<void>(() => undefined);
  return 0;
}
