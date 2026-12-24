// harness 计划投影的纯函数单测（normalizePlanEntries / planItemId / planGroupIdOf /
// applyPlanGroup / samePlanState）。计划来自外部 harness（不可信输入）。
import { describe, expect, it } from "vitest";
import {
  applyPlanGroup,
  isValidPlanId,
  normalizePlanEntries,
  planGroupIdOf,
  planItemId,
  samePlanState,
} from "../../src/agent-harness/harnessPlan.js";

describe("normalizePlanEntries", () => {
  it("异常形状返回 [] 且不抛错：非数组 / null / 非对象项", () => {
    expect(normalizePlanEntries(undefined)).toEqual([]);
    expect(normalizePlanEntries(null)).toEqual([]);
    expect(normalizePlanEntries("plan")).toEqual([]);
    expect(normalizePlanEntries([null, 42, { content: "有效", status: "completed" }])).toEqual([
      { content: "有效", status: "completed" },
    ]);
  });

  it("content 净化：非字符串丢弃、控制类字符替换空格后 trim、截断 500、空结果丢弃", () => {
    const NUL = String.fromCharCode(0);
    const RLO = String.fromCharCode(0x202e);
    const entries = normalizePlanEntries([
      { content: 42, status: "pending" },
      // 混入真实控制字节与 Bidi 控制字符的样本。
      { content: `  a${NUL}b${RLO}c  `, status: "pending" },
      { content: "x".repeat(600), status: "pending" },
      { content: `  ${NUL}  `, status: "pending" },
    ]);
    expect(entries[0]?.content).toBe("a b c"); // NUL/RLO → 空格后 trim
    expect(entries[1]?.content).toBe("x".repeat(500));
    expect(entries.length).toBe(2); // 净化后全空的 content 丢弃
  });

  it("status 映射：in_progress → inProgress、completed 保留、其余按 pending", () => {
    const entries = normalizePlanEntries([
      { content: "a", status: "in_progress" },
      { content: "b", status: "completed" },
      { content: "c", status: "pending" },
      { content: "d", status: "weird" },
      { content: "e" },
    ]);
    expect(entries.map((entry) => entry.status)).toEqual([
      "inProgress",
      "completed",
      "pending",
      "pending",
      "pending",
    ]);
  });

  it("封顶 200 条", () => {
    const entries = normalizePlanEntries(
      Array.from({ length: 300 }, (_, index) => ({ content: `t${index}`, status: "pending" })),
    );
    expect(entries.length).toBe(200);
    expect(entries.at(-1)?.content).toBe("t199");
  });
});

describe("isValidPlanId（planId 防御）", () => {
  it("非空字符串且 ≤256 且能 encodeURIComponent → true", () => {
    expect(isValidPlanId("main")).toBe(true);
    expect(isValidPlanId("计划 一#1")).toBe(true);
    expect(isValidPlanId("p".repeat(256))).toBe(true);
  });

  it("非字符串 / 空串 / 超长 → false", () => {
    expect(isValidPlanId(undefined)).toBe(false);
    expect(isValidPlanId(null)).toBe(false);
    expect(isValidPlanId(42)).toBe(false);
    expect(isValidPlanId("")).toBe(false);
    expect(isValidPlanId("p".repeat(257))).toBe(false);
  });

  it("lone surrogate（encodeURIComponent 抛 URIError）→ false", () => {
    // sanity：该字符确实让 encodeURIComponent 抛错（wire 往返经 JSON 转义可完整到达）。
    expect(() => encodeURIComponent("\ud800")).toThrow();
    expect(isValidPlanId("\ud800")).toBe(false);
  });
});

describe("planItemId / planGroupIdOf（id 往返）", () => {
  it("往返：planId 含 #、/、中文、空格都能从 id 反解", () => {
    for (const planId of ["main", "a#b", "a/b", "计划 一", "x y/z#1"]) {
      for (const index of [0, 3]) {
        const id = planItemId(planId, index);
        expect(planGroupIdOf(id)).toBe(planId);
        expect(id.endsWith(`#${index}`)).toBe(true);
      }
    }
  });

  it("无 # 的 id 返回 null；畸形编码（% 单独出现）返回 null", () => {
    expect(planGroupIdOf("legacy-item")).toBeNull();
    expect(planGroupIdOf("#head")).toBeNull(); // hashIndex === 0（空 planId 同口径）
    expect(planGroupIdOf("%zz#1")).toBeNull(); // decodeURIComponent 抛错
  });
});

describe("applyPlanGroup", () => {
  const entry = (content: string, status: "pending" | "inProgress" | "completed") => ({
    content,
    status,
  });

  it("替换已存在组：原位替换、其它组保持原有相对顺序", () => {
    let state = applyPlanGroup(null, "main", [entry("m1", "pending")], 1);
    state = applyPlanGroup(state, "notes", [entry("n1", "pending")], 2);
    state = applyPlanGroup(state, "main", [entry("m1", "completed"), entry("m2", "inProgress")], 3);
    expect(state?.items.map((item) => item.id)).toEqual(["main#0", "main#1", "notes#0"]);
    expect(state?.items.map((item) => item.status)).toEqual(["completed", "inProgress", "pending"]);
    expect(state?.updatedAt).toBe(3);
  });

  it("追加新组到末尾；entries 为 null 移除该组；全部移除后返回 null", () => {
    let state = applyPlanGroup(null, "main", [entry("m1", "pending")], 1);
    state = applyPlanGroup(state, "notes", null, 2);
    expect(state?.items.map((item) => item.id)).toEqual(["main#0"]);
    state = applyPlanGroup(state, "main", null, 3);
    expect(state).toBeNull();
  });

  it("entries 空数组与 null 等价（空组不产出 items）；无前缀的旧条目原样保留", () => {
    const state = applyPlanGroup(
      { items: [{ id: "legacy", content: "上游条目", status: "pending" }], updatedAt: 1 },
      "main",
      [],
      2,
    );
    expect(state?.items).toEqual([{ id: "legacy", content: "上游条目", status: "pending" }]);
  });

  it("组内 index 从 0 重新编号（替换后条目数变化 id 随之更新）", () => {
    let state = applyPlanGroup(null, "p", [entry("a", "pending"), entry("b", "pending")], 1);
    state = applyPlanGroup(state, "p", [entry("only", "completed")], 2);
    expect(state?.items.map((item) => item.id)).toEqual(["p#0"]);
    expect(state?.items[0]?.content).toBe("only");
  });
});

describe("samePlanState", () => {
  it("逐项 id/content/status 相等为 true（updatedAt 不参与）；否则 false", () => {
    const a = { items: [{ id: "p#0", content: "a", status: "pending" as const }], updatedAt: 1 };
    const b = { items: [{ id: "p#0", content: "a", status: "pending" as const }], updatedAt: 99 };
    expect(samePlanState(a, b)).toBe(true);
    expect(samePlanState(null, null)).toBe(true);
    expect(samePlanState(a, null)).toBe(false);
    expect(
      samePlanState(a, { items: [{ id: "p#0", content: "b", status: "pending" }], updatedAt: 1 }),
    ).toBe(false);
    expect(
      samePlanState(a, { items: [{ id: "p#1", content: "a", status: "pending" }], updatedAt: 1 }),
    ).toBe(false);
  });
});
