// MMS01–MMS04：Web+Server 主界面（/）390px 移动布局（docs/design/workspace-independent-panels.md
// 「Web+Server 主界面移动布局」）。既有用例只覆盖 /remote 与 /share，本用例补主界面：
// - MMS01：<768px 渲染移动壳 home（data-mobile-page="home"，项目侧栏即首页）；
// - MMS02：viewport meta 含 viewport-fit=cover（FP4 安全区开关）；
// - MMS03：跨到 1200px 回到桌面分栏（data-workspace-shell，无 data-mobile-page）；
// - MMS04：跨回 390px 移动壳恢复。
// Agent 浏览器面板（web-browser-control tab）的交互验收需真实 services RPC fixture
// （参照 remote-project-directory.fixture.mjs），不在本用例范围。
// 启动：pnpm --filter @zcode/web exec vite --host 127.0.0.1 --port 5178 --strictPort
// 运行：node packages/web/test/e2e/manual-review/pending/main-mobile-shell.mjs
// 容器（zcode-web-deploy 镜像自带 chromium）：CHROMIUM_PATH=/usr/bin/chromium node <本文件>
// 已知限制（2026-11-22 首次提交时容器内实测）：vite dev + 静默 /ws mock 下主界面停在
// workspace shell 注入之前（登录/provider gate 与 services 握手需要真实账号态），MMS01 起
// 的布局断言需要在已配置 provider 的真实 server（如 <container> + 已登录浏览器 profile）
// 上执行，或后续为本用例补 services fixture（参照 remote-project-directory.fixture.mjs）。
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const origin = process.env.MAIN_MOBILE_E2E_ORIGIN || "http://127.0.0.1:5178";
const executablePath = process.env.CHROMIUM_PATH;
const artifacts = resolve(".tmp/main-mobile-shell-e2e");
await mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : { channel: "chrome" }),
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  locale: "en-US",
});
const page = await context.newPage();
page.setDefaultTimeout(30_000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));

await context.addInitScript(() => {
  localStorage.setItem("zcode-theme", "zai-dark");
  localStorage.setItem("zcodejwttoken", "e2e-jwt");
  localStorage.setItem("oauth:active_provider", "zai");
  localStorage.setItem("oauth:zai:access_token", "e2e-access");
  localStorage.setItem("oauth:zai:user_info", JSON.stringify({ user_id: "e2e-user", name: "E2E" }));
});

// 主界面 bootstrap：/api/server-info 返回唯一工作区，让 Root 直接进入该 workspace。
await page.route("**/api/server-info", (route) =>
  route.fulfill({
    json: {
      protocolVersion: 1,
      authRequired: false,
      workspaces: [{ path: "/workspace/e2e-main-mobile", label: "E2E_MAIN_MOBILE" }],
    },
  }),
);
// /ws 只需接受连接（connectViaWebSocket 在 open 后即 resolve，服务懒调用各自降级）。
await page.routeWebSocket(/\/ws(?:\?|$)/, () => {});
// 观察端点按 spec 返回明确 JSON（面板未打开也允许被轮询探测）。
await page.route("**/api/browser-control/status", (route) =>
  route.fulfill({
    json: {
      enabled: true,
      available: true,
      sessionId: "e2e-session",
      tabs: [{ tabId: "e2e-tab", url: "https://e2e.test/", title: "E2E Page", active: true }],
      currentUrl: "https://e2e.test/",
    },
  }),
);

try {
  await page.goto(origin, { waitUntil: "domcontentloaded" });

  // onboarding 覆盖层与远控用例同款处理：Escape 关闭。
  const onboarding = page.getByTestId("onboarding-page");
  await onboarding.waitFor().catch(() => {});
  if (await onboarding.isVisible().catch(() => false)) await page.keyboard.press("Escape");

  // MMS02：viewport meta 带 viewport-fit=cover。
  const viewportMeta = await page.locator('meta[name="viewport"]').getAttribute("content");
  assert.match(viewportMeta ?? "", /viewport-fit=cover/u, "viewport meta 应含 viewport-fit=cover");

  // MMS01：390px 首屏是移动壳 home（项目侧栏）。
  const mobileHome = page.locator('[data-mobile-page="home"]');
  await mobileHome.waitFor();
  assert.ok(
    await page.getByText("E2E_MAIN_MOBILE", { exact: true }).first().isVisible(),
    "移动壳 home 应显示工作区 E2E_MAIN_MOBILE",
  );
  assert.equal(await page.locator("[data-workspace-shell]").count(), 0, "390px 不应渲染桌面分栏壳");

  // MMS03：跨到 1200px 回到桌面分栏，移动壳卸载。
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.locator("[data-workspace-shell]").waitFor();
  assert.equal(await page.locator("[data-mobile-page]").count(), 0, "1200px 不应存在移动壳页面");

  // MMS04：跨回 390px 移动壳恢复（home/chat 至少其一存在）。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("[data-mobile-page]").first().waitFor();
  assert.equal(
    await page.locator("[data-workspace-shell]").count(),
    0,
    "跨回 390px 应移除桌面分栏壳",
  );

  // 主界面渲染链上的致命 JS 错误兜底（/ws 静默 mock 下服务调用各自降级，不算 pageerror）。
  assert.deepEqual(errors, [], "主界面不应有未捕获 pageerror");

  await page.screenshot({ path: resolve(artifacts, "main-mobile-shell.png"), fullPage: false });
  console.log("main-mobile-shell e2e: PASS (MMS01-MMS04)");
} finally {
  await context.close();
  await browser.close();
}
