/**
 * Agent Harness 管理接口的 HTTP 路由注册（阶段 2b-3）。
 *
 * 从 http.ts 拆出的原因：http.ts 是受管模块里的上游大文件，本阶段约定新增路由注册
 * 代码要尽量薄、逻辑放 agent-harness 侧——这里集中 4 条路由的门禁链与响应形状，
 * http.ts 只剩一行 registerHarnessAdminRoutes(app, options.agentHarnessAdmin)。
 *
 * 路由（校验链照 http.ts 的 POST /api/acp/enabled 逐条对齐）：
 * - GET  /api/agent-harness            → 脱敏列表 + manage + sourceKind（复审 N5，
 *   不需要通过访问判定；needs-token 时列表收窄为最小视图，复审 S3）；
 * - POST /api/agent-harness/upsert     → 跨站 403 → 访问判定 403 → Host 白名单
 *   （复审 N2：仅凭 loopback 放行的请求要求 Host 头指向本机）→ JSON 415 → body
 *   400 → 200；
 * - POST /api/agent-harness/delete     → 同上；
 * - POST /api/agent-harness/test       → 同上（结果里的 ok 可为 false，仍 200）；
 * - POST /api/agent-harness/reveal     → 同上（args 原文回填视图：脱敏列表不再含
 *   args 原文，编辑表单经此端点按 id 取回；门禁链与写接口完全一致）。
 * 未装配 admin（测试不注入 option）：GET 回 { available: false }，写接口 404。
 *
 * 访问判定：写接口先经 resolveHarnessManageAccess（harnessAdminAccess.ts）——配置
 * 文件等同于任意命令执行凭据，无 token 部署只允许本机（loopback）管理。remoteAddress
 * 经 @hono/node-server 的 getConnInfo（c.env.incoming.socket.remoteAddress）；反代
 * 场景的注意事项见 harnessAdminAccess.ts 头注释（不信任 X-Forwarded-For）。
 *
 * Host 白名单（复审 N2）：c.req.url 由 Host 头派生，伪造 Host 后请求 origin 与
 * Origin 头恒一致（跨站门禁失效）、真实源又是 loopback（访问判定放行）——DNS
 * rebinding 可借此触达管理接口。因此「凭 loopback 放行」的写请求还要求 Host 头的
 * 主机名是 localhost/127.0.0.1/[::1]/::1（端口任意），否则按 needs-token 同款 403；
 * 凭 token / allowLan 放行时不做 Host 限制（访问者本已被授权）。
 */
import type { Context } from "hono";
import type { Hono } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { HarnessAdminApi } from "./harnessAdmin.js";
import type { RedactedHarnessConfigEntry } from "./harnessConfig.js";
import {
  HARNESS_MANAGE_NEEDS_TOKEN_MESSAGE,
  classifyRequestSource,
  isLoopbackHostHeader,
  resolveHarnessManageAccess,
  type HarnessManageAccessResult,
} from "./harnessAdminAccess.js";

/** 请求方地址：node 适配器的 getConnInfo 读 c.env.incoming.socket.remoteAddress。 */
function remoteAddressOf(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // 非 node 适配器 / 已断开的连接拿不到地址：按非 loopback 处理（判定从紧）。
    return undefined;
  }
}

/**
 * 写端点的 CSRF 门禁：与 http.ts 的 isCrossSiteBrowserControlCommandRequest 同语义
 * （Origin 存在且与请求 origin 不一致、或 Sec-Fetch-Site 指示非 same-origin/none 即
 * 拒绝；两头缺失的非浏览器客户端放行）。不直接复用是因为它在 http.ts 内不导出——
 * 本模块保持 http.ts 的 additive-only 约束，两处判定未来可统一收口。
 */
function isCrossSiteRequest(c: Context): boolean {
  const requestOrigin = new URL(c.req.url).origin;
  const origin = c.req.header("origin");
  if (origin) {
    try {
      return new URL(origin).origin !== requestOrigin;
    } catch {
      return true;
    }
  }
  const fetchSite = c.req.header("sec-fetch-site");
  return Boolean(fetchSite && fetchSite !== "same-origin" && fetchSite !== "none");
}

/**
 * 复审 S3：来源无管理权限（needs-token）时，列表收窄为最小视图——不返回 command
 * 路径与 env 键名（能问 GET 的人未必能管理，配置的 command/env 属于凭据形态的
 * 信息，只暴露给有管理权的一方）；manage 字段与有权限时的取值一致。
 */
function restrictedHarnessEntry(
  entry: RedactedHarnessConfigEntry,
): Pick<RedactedHarnessConfigEntry, "id" | "name" | "enabled" | "argCount"> & { envKeys: [] } {
  return {
    id: entry.id,
    name: entry.name,
    enabled: entry.enabled,
    argCount: entry.argCount,
    envKeys: [],
  };
}

export function registerHarnessAdminRoutes(app: Hono, admin: HarnessAdminApi | undefined): void {
  /** 访问判定（完整结果：access + 放行依据 via；复审 N2 的 Host 门禁需要 via）。 */
  const accessOf = (c: Context): HarnessManageAccessResult =>
    admin === undefined
      ? { access: "needs-token" }
      : resolveHarnessManageAccess({
          hasAuthToken: admin.hasAuthToken,
          remoteAddress: remoteAddressOf(c),
          allowLan: admin.allowLan,
        });
  /** 403 响应带 manage 字段（GET 的 manage 同取 accessOf(c).access），UI 据此决定编辑入口。 */
  const forbidden = (c: Context) =>
    c.json({ error: HARNESS_MANAGE_NEEDS_TOKEN_MESSAGE, manage: "needs-token" }, 403);

  app.get("/api/agent-harness", async (c) => {
    if (admin === undefined) return c.json({ available: false });
    const access = accessOf(c);
    const list = await admin.list();
    // 复审 S3/N5：无管理权限 → 列表收窄 + sourceKind 说明来源归类（UI 解释为何被拒）。
    const harnesses =
      access.access === "allowed" ? list.harnesses : list.harnesses.map(restrictedHarnessEntry);
    return c.json({
      available: true,
      ...list,
      harnesses,
      manage: access.access,
      sourceKind: classifyRequestSource(remoteAddressOf(c)),
    });
  });

  /**
   * 写接口公共门禁链（照 /api/acp/enabled：跨站 403 → 访问判定 403 → Host 白名单
   * 403（复审 N2）→ JSON 415 → body 400 → 执行）。handler 抛错（配置文件损坏等）
   * → 500 { error }——写路径的服务器侧异常不伪装成 4xx。
   */
  const write = async (
    c: Context,
    handler: (body: unknown) => Promise<unknown>,
  ): Promise<Response> => {
    if (admin === undefined) {
      return c.json({ error: "agent harness admin is not configured on this server" }, 404);
    }
    if (isCrossSiteRequest(c)) {
      return c.json({ error: "Cross-site agent harness management is not allowed" }, 403);
    }
    const access = accessOf(c);
    if (access.access !== "allowed") return forbidden(c);
    // 复审 N2：仅凭 loopback 放行的请求，Host 头必须指向本机名（伪造 Host + 同域
    // Origin 的 DNS rebinding 请求在此被拒）；token / allowLan 放行不做 Host 限制。
    if (access.via === "loopback" && !isLoopbackHostHeader(c.req.header("host"))) {
      return forbidden(c);
    }
    const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("application/json")) {
      return c.json({ error: "Content-Type must be application/json" }, 415);
    }
    const body: unknown = await c.req.json().catch(() => undefined);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return c.json({ error: "Body must be a JSON object" }, 400);
    }
    try {
      const result = await handler(body);
      // handler 可直接回 Response（校验失败转 400 的分支），原样透传不二次包装。
      return result instanceof Response ? result : c.json(result);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  };

  app.post("/api/agent-harness/upsert", (c) =>
    write(c, async (body) => {
      const result = await admin!.upsert(body);
      return result.ok ? result : c.json({ error: result.error }, 400);
    }),
  );
  app.post("/api/agent-harness/delete", (c) =>
    write(c, async (body) => {
      const result = await admin!.remove(body);
      return result.ok ? result : c.json({ error: result.error }, 400);
    }),
  );
  // reveal：args 原文是敏感数据（可能含密钥），挂写接口同款门禁链（跨站 403 →
  // 访问判定 403 → Host 白名单 → JSON 415 → body 400）；id 不存在 → 404 { error }。
  // env 值任何路径都不出（只暴露键名）。
  app.post("/api/agent-harness/reveal", (c) =>
    write(c, async (body) => {
      const id = (body as { id?: unknown }).id;
      if (typeof id !== "string" || id.trim() === "") {
        return c.json({ error: "body must be { id: string }" }, 400);
      }
      const revealed = await admin!.reveal(id);
      return revealed === null ? c.json({ error: "harness not found" }, 404) : revealed;
    }),
  );
  // test 的 ok:false（形状校验失败或连不上）都是「测试结果」，统一 200 带回；
  // error 文案已按脱敏纪律只含 basename/退出码/signal/stderr 尾部。
  app.post("/api/agent-harness/test", (c) => write(c, (body) => admin!.test(body)));
}
