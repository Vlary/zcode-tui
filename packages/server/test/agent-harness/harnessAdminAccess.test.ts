// harnessAdminAccess 单测：管理面访问判定的各分支（token 优先、loopback 三种地址
// 形态、allowLan opt-in、needs-token 兜底、env 值解析）、复审 N2 的 Host 头白名单
// 与复审 N5 的请求来源归类。
import { describe, expect, it } from "vitest";
import {
  HARNESS_MANAGE_ALLOW_LAN_ENV,
  classifyRequestSource,
  isLoopbackHostHeader,
  isLoopbackRemoteAddress,
  parseHarnessManageAllowLan,
  resolveHarnessManageAccess,
} from "../../src/agent-harness/harnessAdminAccess.js";

describe("resolveHarnessManageAccess（带放行依据，复审 N2）", () => {
  it("配置了 auth token → 恒 allowed（via token；与来源地址无关，全局中间件已校验）", () => {
    expect(
      resolveHarnessManageAccess({ hasAuthToken: true, remoteAddress: undefined, allowLan: false }),
    ).toEqual({ access: "allowed", via: "token" });
    expect(
      resolveHarnessManageAccess({
        hasAuthToken: true,
        remoteAddress: "203.0.113.5",
        allowLan: false,
      }),
    ).toEqual({ access: "allowed", via: "token" });
  });

  it("无 token + loopback（IPv4 / IPv6 / IPv4-mapped IPv6）→ allowed（via loopback）", () => {
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect(
        resolveHarnessManageAccess({
          hasAuthToken: false,
          remoteAddress: address,
          allowLan: false,
        }),
      ).toEqual({ access: "allowed", via: "loopback" });
    }
  });

  it("无 token + 非 loopback 且未 opt-in → needs-token（无 via；403 分支）", () => {
    expect(
      resolveHarnessManageAccess({
        hasAuthToken: false,
        remoteAddress: "203.0.113.5",
        allowLan: false,
      }),
    ).toEqual({ access: "needs-token" });
    expect(
      resolveHarnessManageAccess({
        hasAuthToken: false,
        remoteAddress: "::ffff:203.0.113.5",
        allowLan: false,
      }),
    ).toEqual({ access: "needs-token" });
    // 拿不到地址（unix socket 等）按非 loopback 处理（判定从紧）。
    expect(
      resolveHarnessManageAccess({
        hasAuthToken: false,
        remoteAddress: undefined,
        allowLan: false,
      }),
    ).toEqual({ access: "needs-token" });
    // 近似 loopback 的变体必须拒绝（前缀/补零不在白名单里）。
    expect(
      resolveHarnessManageAccess({
        hasAuthToken: false,
        remoteAddress: "127.0.0.2",
        allowLan: false,
      }),
    ).toEqual({ access: "needs-token" });
    expect(
      resolveHarnessManageAccess({
        hasAuthToken: false,
        remoteAddress: "::ffff:7f00:1",
        allowLan: false,
      }),
    ).toEqual({ access: "needs-token" });
  });

  it("无 token + 非 loopback + allowLan opt-in → allowed（via lan）", () => {
    expect(
      resolveHarnessManageAccess({
        hasAuthToken: false,
        remoteAddress: "203.0.113.5",
        allowLan: true,
      }),
    ).toEqual({ access: "allowed", via: "lan" });
  });

  it("needs-token 恒定；loopback-only via 不产生", () => {
    // via 闭集固定：token / loopback / lan；当前规则不会产出其它依据。
    const produced = new Set(
      (
        [
          { hasAuthToken: true, remoteAddress: "127.0.0.1", allowLan: true },
          { hasAuthToken: false, remoteAddress: "127.0.0.1", allowLan: false },
          { hasAuthToken: false, remoteAddress: "10.0.0.1", allowLan: true },
          { hasAuthToken: false, remoteAddress: "10.0.0.1", allowLan: false },
        ] as const
      ).map((input) => resolveHarnessManageAccess({ ...input })),
    );
    for (const result of produced) {
      if (result.access === "allowed") {
        expect(["token", "loopback", "lan"]).toContain(result.via);
      } else {
        expect(result.via).toBeUndefined();
      }
    }
    expect(produced.size).toBeGreaterThan(0);
  });
});

describe("isLoopbackHostHeader（复审 N2 的 Host 白名单）", () => {
  it("放行：localhost / 127.0.0.1 / [::1] / ::1（端口任意，大小写不敏感）", () => {
    expect(isLoopbackHostHeader("localhost")).toBe(true);
    expect(isLoopbackHostHeader("localhost:13030")).toBe(true);
    expect(isLoopbackHostHeader("LOCALHOST:8443")).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1")).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1:3030")).toBe(true);
    expect(isLoopbackHostHeader("[::1]:8443")).toBe(true);
    expect(isLoopbackHostHeader("[::1]")).toBe(true);
    expect(isLoopbackHostHeader("::1")).toBe(true);
  });

  it("拒绝：攻击者域名 / 近似变体 / 缺失与畸形（DNS rebinding 的伪造 Host 在此被拒）", () => {
    expect(isLoopbackHostHeader("evil.example.com")).toBe(false);
    expect(isLoopbackHostHeader("evil.example.com:13030")).toBe(false);
    expect(isLoopbackHostHeader("localhost.evil.example.com")).toBe(false);
    expect(isLoopbackHostHeader("127.0.0.2")).toBe(false);
    expect(isLoopbackHostHeader("0.0.0.0")).toBe(false);
    expect(isLoopbackHostHeader("fe80::1")).toBe(false);
    expect(isLoopbackHostHeader(undefined)).toBe(false);
    expect(isLoopbackHostHeader("")).toBe(false);
    expect(isLoopbackHostHeader("[::1")).toBe(false);
  });
});

describe("classifyRequestSource（复审 N5 的 sourceKind）", () => {
  it("loopback 地址 → loopback；其它地址 → remote；拿不到 → unknown", () => {
    expect(classifyRequestSource("127.0.0.1")).toBe("loopback");
    expect(classifyRequestSource("::1")).toBe("loopback");
    expect(classifyRequestSource("::ffff:127.0.0.1")).toBe("loopback");
    // 容器端口映射部署：宿主经 127.0.0.1 访问，server 看到的是网桥网关地址。
    expect(classifyRequestSource("172.17.0.1")).toBe("remote");
    expect(classifyRequestSource("10.0.0.7")).toBe("remote");
    expect(classifyRequestSource(undefined)).toBe("unknown");
  });
});

describe("isLoopbackRemoteAddress / parseHarnessManageAllowLan", () => {
  it("loopback 白名单严格匹配（trim 容忍，但变体不命中）", () => {
    expect(isLoopbackRemoteAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress(" ::1 ")).toBe(true);
    expect(isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackRemoteAddress("fe80::1")).toBe(false);
    expect(isLoopbackRemoteAddress(undefined)).toBe(false);
    expect(isLoopbackRemoteAddress("")).toBe(false);
  });

  it("allowLan env 值解析：1/true/on/yes（大小写不敏感）", () => {
    expect(parseHarnessManageAllowLan("1")).toBe(true);
    expect(parseHarnessManageAllowLan("TRUE")).toBe(true);
    expect(parseHarnessManageAllowLan(" on ")).toBe(true);
    expect(parseHarnessManageAllowLan("Yes")).toBe(true);
    expect(parseHarnessManageAllowLan("0")).toBe(false);
    expect(parseHarnessManageAllowLan("off")).toBe(false);
    expect(parseHarnessManageAllowLan("")).toBe(false);
    expect(parseHarnessManageAllowLan(undefined)).toBe(false);
    // env 名导出一致（entry-http 用它读 process.env）。
    expect(HARNESS_MANAGE_ALLOW_LAN_ENV).toBe("ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN");
  });
});
