import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// `zcode acp` 的 stdio 宿主没有宿主进程推送账户配置：它 spawn 的 app-server 必须带
// `--standalone` 才会自己读共享凭据库。runAcpServer 会阻塞在协议循环上，无法直接执行，
// 这里读源码做结构断言（与 console 边界的入口级断言同一思路）。
test("acp stdio 宿主以 --standalone 拉起 app-server", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../src/acp-bridge.ts", import.meta.url)),
    "utf8",
  );
  const spawnArgs = /args:\s*\[([^\]]*)\]/u.exec(source)?.[1];
  assert.ok(spawnArgs, "acp-bridge.ts 必须显式声明 spawn args");
  const args = spawnArgs
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  assert.deepEqual(args.slice(-2), ['"app-server"', '"--standalone"']);
});
