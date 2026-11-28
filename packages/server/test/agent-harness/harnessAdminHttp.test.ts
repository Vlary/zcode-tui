// harnessAdminHttp 单测：管理接口路由的门禁链（跨站 403 → 访问判定 403 → Host
// 白名单 403（复审 N2）→ 415 → 400 → 执行）与未装配语义（GET { available:false }、
// 写 404）。remoteAddress 经 Hono app.request 的第三参数注入 env bindings
// （getConnInfo 读 c.env.incoming.socket.remoteAddress）——无需真实非 loopback
// 连接即可覆盖 403 分支；Host 由 app.request 的完整 URL 派生（伪造 Host 的 DNS
// rebinding 形态据此覆盖）；真实 loopback 请求的闭环在 harnessAdminHttp.e2e.test.ts。
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { registerHarnessAdminRoutes } from "../../src/agent-harness/harnessAdminHttp.js";
import type { HarnessAdminApi } from "../../src/agent-harness/harnessAdmin.js";

/** fake admin：记录调用；返回值固定（真读写/测连在 admin/e2e 层覆盖）。 */
function fakeAdmin(options: { allowLan?: boolean; hasAuthToken?: boolean } = {}) {
  const calls: string[] = [];
  const admin: HarnessAdminApi = {
    hasAuthToken: options.hasAuthToken ?? false,
    allowLan: options.allowLan ?? false,
    list: async () => ({
      active: false,
      enabledCount: 1,
      harnesses: [
        {
          id: "echo",
          name: "echo",
          command: "/bin/echo",
          argCount: 2,
          enabled: true,
          envKeys: ["SECRET_VAR"],
        },
      ],
      workspaceInstances: 3,
    }),
    reveal: async (id) => {
      calls.push(`reveal:${id}`);
      return id === "echo"
        ? {
            id: "echo",
            name: "echo",
            command: "/bin/echo",
            args: ["--flag"],
            enabled: true,
            envKeys: [],
          }
        : null;
    },
    upsert: async () => {
      calls.push("upsert");
      return {
        ok: true,
        harness: {
          id: "echo",
          name: "echo",
          command: "/bin/echo",
          argCount: 0,
          enabled: true,
          envKeys: [],
        },
        requiresRestart: false,
      };
    },
    remove: async () => {
      calls.push("remove");
      return { ok: true, requiresRestart: false };
    },
    test: async () => {
      calls.push("test");
      return {
        ok: true,
        durationMs: 1,
        agentInfo: null,
        protocolVersion: 1,
        authMethodCount: 0,
        capabilities: { loadSession: false, sessionCapabilityKeys: [] },
      };
    },
  };
  return { admin, calls };
}

function appWith(admin: HarnessAdminApi | undefined): Hono {
  const app = new Hono();
  registerHarnessAdminRoutes(app, admin);
  return app;
}

const LOOPBACK = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const NON_LOOPBACK = { incoming: { socket: { remoteAddress: "203.0.113.5" } } };

function post(
  app: Hono,
  path: string,
  body: string,
  headers: Record<string, string>,
  env: unknown,
): Promise<Response> {
  // 复审 N2：loopback 放行的写请求要求 Host 指向本机——Hono app.request 下 Host
  // 需显式传（undici 不从 URL 自动设置）；缺省补 loopback Host，Host 用例显式覆盖。
  return app.request(
    path,
    { method: "POST", headers: { Host: "127.0.0.1", ...headers }, body },
    env as never,
  );
}

describe("registerHarnessAdminRoutes（未装配）", () => {
  it("GET 回 { available: false }；写接口 404", async () => {
    const app = appWith(undefined);
    const get = await app.request("/api/agent-harness", {}, NON_LOOPBACK as never);
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ available: false });
    for (const path of ["upsert", "delete", "test", "reveal"]) {
      const response = await post(
        app,
        `/api/agent-harness/${path}`,
        "{}",
        { "Content-Type": "application/json" },
        LOOPBACK,
      );
      expect(response.status).toBe(404);
    }
  });
});

describe("registerHarnessAdminRoutes（门禁链）", () => {
  it("无 token + 非 loopback：写接口 403 且 body 带 manage=needs-token；admin 未被触达", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    for (const path of ["upsert", "delete", "test", "reveal"]) {
      const response = await post(
        app,
        `/api/agent-harness/${path}`,
        JSON.stringify({ id: "echo" }),
        { "Content-Type": "application/json" },
        NON_LOOPBACK,
      );
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: string; manage: string };
      expect(body.manage).toBe("needs-token");
      expect(body.error).toContain("ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN=1");
    }
    expect(calls).toEqual([]);
    // GET 不拒绝，但响应带 manage 与 sourceKind（复审 N5）字段供 UI 决定编辑入口、
    // 解释为什么被拒。
    const get = await app.request("/api/agent-harness", {}, NON_LOOPBACK as never);
    const body = (await get.json()) as {
      manage: string;
      workspaceInstances: number;
      sourceKind: string;
    };
    expect(body.manage).toBe("needs-token");
    expect(body.workspaceInstances).toBe(3);
    expect(body.sourceKind).toBe("remote");
  });

  it("allowLan opt-in 后非 loopback 放行（admin 被调用）", async () => {
    const { admin, calls } = fakeAdmin({ allowLan: true });
    const app = appWith(admin);
    const response = await post(
      app,
      "/api/agent-harness/upsert",
      JSON.stringify({ id: "echo", command: "/bin/echo" }),
      { "Content-Type": "application/json" },
      NON_LOOPBACK,
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual(["upsert"]);
  });

  it("配置 token 后非 loopback 放行（全局中间件已校验的前提）", async () => {
    const { admin, calls } = fakeAdmin({ hasAuthToken: true });
    const app = appWith(admin);
    const response = await post(
      app,
      "/api/agent-harness/delete",
      JSON.stringify({ id: "echo" }),
      { "Content-Type": "application/json" },
      NON_LOOPBACK,
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual(["remove"]);
  });

  it("跨站 Origin / Sec-Fetch-Site → 403（在访问判定之前，loopback 也拒）", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    const byOrigin = await post(
      app,
      "/api/agent-harness/upsert",
      "{}",
      {
        "Content-Type": "application/json",
        Origin: "https://evil.example.com",
      },
      LOOPBACK,
    );
    expect(byOrigin.status).toBe(403);
    const byFetchSite = await post(
      app,
      "/api/agent-harness/upsert",
      "{}",
      {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
      },
      LOOPBACK,
    );
    expect(byFetchSite.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("非 JSON Content-Type → 415；坏 JSON / 非对象 body → 400", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    const textPlain = await post(
      app,
      "/api/agent-harness/upsert",
      "{}",
      { "Content-Type": "text/plain" },
      LOOPBACK,
    );
    expect(textPlain.status).toBe(415);
    const badJson = await post(
      app,
      "/api/agent-harness/upsert",
      "{not-json",
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(badJson.status).toBe(400);
    const arrayBody = await post(
      app,
      "/api/agent-harness/delete",
      "[1]",
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(arrayBody.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("upsert 返回 ok:false（校验失败）→ 400 { error }", async () => {
    const admin: HarnessAdminApi = {
      ...fakeAdmin().admin,
      upsert: async () => ({ ok: false, error: "harness.command must be an absolute path ..." }),
    };
    const app = appWith(admin);
    const response = await post(
      app,
      "/api/agent-harness/upsert",
      JSON.stringify({ id: "x", command: "rel/path" }),
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("absolute path");
  });

  it("loopback + 合法请求按顺序到达 test（200，ok:false 也是 200）", async () => {
    const admin: HarnessAdminApi = {
      ...fakeAdmin().admin,
      test: async () => ({ ok: false, durationMs: 5, error: "connection test failed for x" }),
    };
    const app = appWith(admin);
    const response = await post(
      app,
      "/api/agent-harness/test",
      JSON.stringify({ command: "/bin/false" }),
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean };
    expect(body.ok).toBe(false);
  });
});

/**
 * 复审 N2（Host 白名单）：生产里 c.req.url 由 Host 头派生，伪造 Host 后 Origin 与
 * 请求 origin 恒同域（跨站门禁失效）、真实源又是 loopback（访问判定放行）——只有
 * Host 白名单能拦下。Hono app.request 下 Host 头需显式传；「同域 Origin」用相对
 * URL + 同域 Origin 显式构造与生产相同的状态（requestOrigin === Origin）。
 */
describe("Host 白名单（复审 N2：loopback 放行的写请求要求 Host 指向本机）", () => {
  it("伪造 Host + 同域 Origin 的 loopback POST → 403（admin 未被触达）", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    const response = await app.request(
      "/api/agent-harness/upsert",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "evil.example.com",
          Origin: "http://localhost",
        },
        body: JSON.stringify({ id: "echo", command: "/bin/echo" }),
      },
      LOOPBACK as never,
    );
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string; manage: string };
    expect(body.manage).toBe("needs-token");
    expect(calls).toEqual([]);
  });

  it("不带 Origin 的非浏览器请求伪造 Host 同样 403（DNS rebinding 的裸形态）", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    const response = await app.request(
      "/api/agent-harness/delete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Host: "evil.example.com" },
        body: JSON.stringify({ id: "echo" }),
      },
      LOOPBACK as never,
    );
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("Host: localhost:13030 → 放行（端口任意；[::1]:port 同样放行）", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    const localhost = await app.request(
      "/api/agent-harness/upsert",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Host: "localhost:13030" },
        body: JSON.stringify({ id: "echo", command: "/bin/echo" }),
      },
      LOOPBACK as never,
    );
    expect(localhost.status).toBe(200);
    const ipv6 = await app.request(
      "/api/agent-harness/delete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Host: "[::1]:8443" },
        body: JSON.stringify({ id: "echo" }),
      },
      LOOPBACK as never,
    );
    expect(ipv6.status).toBe(200);
    expect(calls).toEqual(["upsert", "remove"]);
  });

  it("Host 头缺失（畸形请求）→ 403（fail-closed；生产 HTTP/1.1 栈恒带 Host）", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    const response = await app.request(
      "/api/agent-harness/upsert",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "echo", command: "/bin/echo" }),
      },
      LOOPBACK as never,
    );
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("有 token 时任意 Host 放行（访问者本已被授权，不做 Host 限制）", async () => {
    const { admin, calls } = fakeAdmin({ hasAuthToken: true });
    const app = appWith(admin);
    const response = await app.request(
      "/api/agent-harness/upsert",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "evil.example.com",
          Origin: "http://localhost",
        },
        body: JSON.stringify({ id: "echo", command: "/bin/echo" }),
      },
      LOOPBACK as never,
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual(["upsert"]);
  });

  it("allowLan 时任意 Host 放行", async () => {
    const { admin, calls } = fakeAdmin({ allowLan: true });
    const app = appWith(admin);
    const response = await app.request(
      "/api/agent-harness/upsert",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "evil.example.com",
          Origin: "http://localhost",
        },
        body: JSON.stringify({ id: "echo", command: "/bin/echo" }),
      },
      NON_LOOPBACK as never,
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual(["upsert"]);
  });
});

/** 复审 S3/N5：needs-token 时 GET 列表收窄 + sourceKind 说明来源归类。 */
describe("GET /api/agent-harness 的收窄与来源归类（复审 S3/N5）", () => {
  it("needs-token：列表只回 { id, name, enabled, argCount, envKeys: [] }（无 command）", async () => {
    const { admin } = fakeAdmin();
    const app = appWith(admin);
    const response = await app.request("/api/agent-harness", {}, NON_LOOPBACK as never);
    const body = (await response.json()) as {
      manage: string;
      sourceKind: string;
      harnesses: Array<Record<string, unknown>>;
    };
    expect(body.manage).toBe("needs-token");
    expect(body.harnesses).toEqual([
      { id: "echo", name: "echo", enabled: true, argCount: 2, envKeys: [] },
    ]);
    expect(JSON.stringify(body)).not.toContain("/bin/echo");
    expect(JSON.stringify(body)).not.toContain("SECRET_VAR");
  });

  it("allowed（loopback）：完整脱敏视图（envKeys 可见）+ sourceKind=loopback", async () => {
    const { admin } = fakeAdmin();
    const app = appWith(admin);
    const response = await app.request("/api/agent-harness", {}, LOOPBACK as never);
    const body = (await response.json()) as {
      manage: string;
      sourceKind: string;
      harnesses: Array<Record<string, unknown>>;
    };
    expect(body.manage).toBe("allowed");
    expect(body.sourceKind).toBe("loopback");
    expect(body.harnesses).toEqual([
      {
        id: "echo",
        name: "echo",
        command: "/bin/echo",
        argCount: 2,
        enabled: true,
        envKeys: ["SECRET_VAR"],
      },
    ]);
  });

  it("拿不到地址（unix socket 等）→ sourceKind=unknown", async () => {
    const { admin } = fakeAdmin();
    const app = appWith(admin);
    const response = await app.request("/api/agent-harness", {}, { incoming: {} } as never);
    const body = (await response.json()) as { sourceKind: string };
    expect(body.sourceKind).toBe("unknown");
  });
});

describe("POST /api/agent-harness/reveal（args 原文回填视图）", () => {
  it("跨站 Origin → 403（在访问判定之前）；非 JSON → 415；非对象 body → 400", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    const crossSite = await post(
      app,
      "/api/agent-harness/reveal",
      JSON.stringify({ id: "echo" }),
      { "Content-Type": "application/json", Origin: "https://evil.example.com" },
      LOOPBACK,
    );
    expect(crossSite.status).toBe(403);
    const textPlain = await post(
      app,
      "/api/agent-harness/reveal",
      "{}",
      { "Content-Type": "text/plain" },
      LOOPBACK,
    );
    expect(textPlain.status).toBe(415);
    const arrayBody = await post(
      app,
      "/api/agent-harness/reveal",
      "[1]",
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(arrayBody.status).toBe(400);
    // 坏 body 的 id 缺失/空串同样 400（admin 不被触达）。
    const missingId = await post(
      app,
      "/api/agent-harness/reveal",
      "{}",
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(missingId.status).toBe(400);
    const emptyId = await post(
      app,
      "/api/agent-harness/reveal",
      JSON.stringify({ id: "  " }),
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(emptyId.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("loopback 放行：200 且返回 args 原文（env 只暴露键名）", async () => {
    const { admin, calls } = fakeAdmin();
    const app = appWith(admin);
    const response = await post(
      app,
      "/api/agent-harness/reveal",
      JSON.stringify({ id: "echo" }),
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: "echo",
      name: "echo",
      command: "/bin/echo",
      args: ["--flag"],
      enabled: true,
      envKeys: [],
    });
    expect(calls).toEqual(["reveal:echo"]);
  });

  it("未知 id → 404 { error }", async () => {
    const { admin } = fakeAdmin();
    const app = appWith(admin);
    const response = await post(
      app,
      "/api/agent-harness/reveal",
      JSON.stringify({ id: "no-such" }),
      { "Content-Type": "application/json" },
      LOOPBACK,
    );
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("not found");
  });
});
