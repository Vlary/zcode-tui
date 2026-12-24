// harnessHandshakeRegistry 单测：握手信息（authMethods / agentInfo）的归一化边界
// （不可信输入，口径同 harnessCommands.ts）与登记 / 读取 / 清除行为。
import { describe, expect, it } from "vitest";
import {
  createHarnessHandshakeRegistry,
  normalizeHandshakeAgentInfo,
  normalizeHandshakeAuthMethods,
} from "../../src/agent-harness/harnessHandshakeRegistry.js";

describe("normalizeHandshakeAuthMethods", () => {
  it("归一化：净化（含字段中间的控制字符与双向控制）→ trim → 截断；空 id/name 丢弃", () => {
    const NUL = String.fromCharCode(0);
    const RLO = String.fromCharCode(0x202e); // 双向控制（Bidi_Control）
    const ZWNBSP = String.fromCharCode(0xfeff); // 格式字符（\p{Cf}：零宽不换行空格）
    const methods = normalizeHandshakeAuthMethods([
      {
        // 控制字符在**中间**（不被截断掩盖）+ 双向控制与格式字符混排。
        id: `a${NUL}${RLO}b${"a".repeat(126)}`,
        name: `  ${"n".repeat(120)}${ZWNBSP}${"n".repeat(80)}  `,
        description: `x${NUL}${"d".repeat(600)}${RLO}`,
        type: "terminal",
      },
      { id: "", name: "无 id 丢弃" },
      { id: "有名字才行", name: "  " },
      null,
      42,
      "x",
    ]);
    expect(methods).toHaveLength(1);
    // 净化把中间的 NUL/RLO/零宽空格替换为空格或删除（RLO 属 Bidi_Control → 空格、
    // ZWSP 属 Cf → 空格，trim 后相邻空格保留在串内），再截到上限。
    expect(methods[0]!.id.startsWith("a  b")).toBe(true); // NUL 与 RLO 各替换成一个空格
    expect(methods[0]!.id).not.toContain(NUL);
    expect(methods[0]!.id).not.toContain(RLO);
    expect(methods[0]!.id.length).toBe(128);
    expect(methods[0]!.name.includes("n n")).toBe(true); // ZWNBSP（Cf）→ 空格
    expect(methods[0]!.name).not.toContain(ZWNBSP);
    expect(methods[0]!.description.startsWith("x d")).toBe(true);
    expect(methods[0]!.description).not.toContain(RLO);
    expect(methods[0]!.description.length).toBe(512);
    expect(methods[0]!.type).toBe("terminal");
  });

  it("description 为空串省略键；缺省 type 省略键；最多 16 条", () => {
    const methods = normalizeHandshakeAuthMethods([
      { id: "m1", name: "M1" },
      { id: "m2", name: "M2", description: "  " },
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `m${index}`,
        name: `M${index}`,
      })),
    ]);
    expect(methods).toHaveLength(16);
    expect(methods[0]).toEqual({ id: "m1", name: "M1" });
    expect(methods[1]!.description).toBeUndefined();
    expect(methods[0]!.type).toBeUndefined();
  });

  it("异常形状：非数组 / 数组含非对象 → []", () => {
    expect(normalizeHandshakeAuthMethods(undefined)).toEqual([]);
    expect(normalizeHandshakeAuthMethods("auth")).toEqual([]);
    expect(normalizeHandshakeAuthMethods([null, 1, "x", [], {}])).toEqual([]);
  });
});

describe("normalizeHandshakeAgentInfo", () => {
  it("name/version 都是字符串才保留；否则 null", () => {
    expect(normalizeHandshakeAgentInfo({ name: "echo-agent", version: "test" })).toEqual({
      name: "echo-agent",
      version: "test",
    });
    expect(normalizeHandshakeAgentInfo({ name: "echo-agent" })).toBeNull();
    expect(normalizeHandshakeAgentInfo({ name: 42, version: "1" })).toBeNull();
    expect(normalizeHandshakeAgentInfo(undefined)).toBeNull();
    expect(normalizeHandshakeAgentInfo("agent")).toBeNull();
  });
});

describe("createHarnessHandshakeRegistry（登记 / 读取 / 清除）", () => {
  it("record → get 返回归一化结果；未登记 / 空 id → null；clear 幂等", () => {
    const registry = createHarnessHandshakeRegistry();
    expect(registry.get("echo")).toBeNull();
    registry.record("echo", {
      authMethods: [{ id: "echo-login", name: "Echo login", description: "  在终端登录  " }],
      agentInfo: { name: "echo-agent", version: "test" },
    });
    expect(registry.get("echo")).toEqual({
      authMethods: [
        { id: "echo-login", name: "Echo login", description: "在终端登录", type: undefined },
      ],
      agentInfo: { name: "echo-agent", version: "test" },
    });
    registry.clear("echo");
    expect(registry.get("echo")).toBeNull();
    registry.clear("echo"); // 幂等
    registry.record("", { authMethods: [{ id: "x", name: "X" }] });
    expect(registry.get("")).toBeNull();
  });

  it("安全：env/args/_meta 标记值不进入登记（JSON.stringify 全文不含标记值）", () => {
    // 与 harnessAdmin list 的「整个返回值不泄漏 env 值」同款断言：登记处只保留
    // id/name/description/type 四个展示字段，握手对象上的其它键（含 env/args/_meta）
    // 一律丢弃。
    const registry = createHarnessHandshakeRegistry();
    registry.record("echo", {
      authMethods: [
        {
          id: "echo-login",
          name: "Echo login",
          description: "Login on the server host",
          type: "terminal",
          env: { SECRET_VAR: "ENV_SECRET_XYZ" },
          args: ["STDERR_TOKEN_12345"],
          _meta: { apiKey: "META_SECRET_XYZ" },
        },
      ],
      agentInfo: { name: "echo-agent", version: "test" },
    });
    const entry = registry.get("echo");
    expect(entry).not.toBeNull();
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain("ENV_SECRET_XYZ");
    expect(serialized).not.toContain("STDERR_TOKEN_12345");
    expect(serialized).not.toContain("META_SECRET_XYZ");
    expect(serialized).not.toContain("secret");
    expect(entry?.authMethods[0]).toEqual({
      id: "echo-login",
      name: "Echo login",
      description: "Login on the server host",
      type: "terminal",
    });
  });

  it("重复 record 覆盖旧值；坏输入也登记（authMethods 归一为空数组）", () => {
    const registry = createHarnessHandshakeRegistry();
    registry.record("echo", { authMethods: [{ id: "a", name: "A" }] });
    registry.record("echo", { authMethods: [{ id: "b", name: "B" }] });
    expect(registry.get("echo")?.authMethods[0]?.id).toBe("b");
    registry.record("echo", { authMethods: "garbage", agentInfo: "x" });
    expect(registry.get("echo")).toEqual({ authMethods: [], agentInfo: null });
  });
});
