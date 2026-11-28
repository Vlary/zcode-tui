// normalizeHarnessCommands 纯函数边界测试（不可信 harness 输入的归一化契约）。
// 覆盖：trim/去前导斜杠、控制字符与双向控制净化、含空白 name 丢弃、空 name 与同名
// 重复丢弃、description/inputHint 缺省与截断、条数封顶、异常形状（非数组/非对象）不抛
// 错返回 []，以及 sameHarnessCommands 的浅比较。特殊字符经 String.fromCharCode 构造，
// 避免源文件携带真实控制字节。
import { describe, expect, it } from "vitest";
import {
  hasExcessHarnessCommands,
  normalizeHarnessCommands,
  sameHarnessCommands,
} from "../../src/agent-harness/harnessCommands.js";

const LF = String.fromCharCode(10); // 换行：description/inputHint 的展示语义，保留
const TAB = String.fromCharCode(9); // 制表：同上，保留
const NUL = String.fromCharCode(0); // 控制字符（Cc）：name 命中即丢弃、文本替换为空格
const BS = String.fromCharCode(8); // 退格（Cc）：同上
const RLO = String.fromCharCode(0x202e); // 右向覆盖（Bidi_Control）：伪装显示，必须净化
const SOFT_HYPHEN = String.fromCharCode(0xad); // 软连字符（Cf 格式字符）：不可见，丢弃
const ZWSP = String.fromCharCode(0x200b); // 零宽空格（Cf）：不可见，丢弃
const WJ = String.fromCharCode(0x2060); // 词连接符（Cf）：不可见，丢弃

describe("normalizeHarnessCommands", () => {
  it("异常形状返回 [] 且不抛错：非数组 / null / 对象 / undefined", () => {
    expect(normalizeHarnessCommands(undefined)).toEqual([]);
    expect(normalizeHarnessCommands(null)).toEqual([]);
    expect(normalizeHarnessCommands("init")).toEqual([]);
    expect(normalizeHarnessCommands({ availableCommands: [] })).toEqual([]);
    expect(normalizeHarnessCommands(42)).toEqual([]);
  });

  it("归一化：trim、去前导 /（含多个）、去空 name、同名保留首个", () => {
    expect(
      normalizeHarnessCommands([
        { name: "  init ", description: "d" },
        { name: "/plan", description: "计划" },
        { name: "//deep", description: "" },
        { name: "   ", description: "丢弃" },
        { name: "/", description: "丢弃" },
        { name: "init", description: "重复丢弃" },
      ]),
    ).toEqual([
      { name: "init", description: "d" },
      { name: "plan", description: "计划" },
      { name: "deep", description: "" },
    ]);
  });

  it("非对象项跳过；description 缺省 ''；input.hint 净化 trim 后非空才带 inputHint", () => {
    expect(
      normalizeHarnessCommands([
        null,
        42,
        "init",
        { name: "a" },
        { name: "b", description: "", input: { hint: "" } },
        { name: "c", description: "d", input: { hint: "  " } },
        { name: "e", description: "d", input: "not-object" },
        { name: "f", description: "d", input: { hint: "h" } },
      ]),
    ).toEqual([
      { name: "a", description: "" },
      { name: "b", description: "" },
      { name: "c", description: "d" }, // 全空白 hint 净化 trim 后为空，不带 inputHint
      { name: "e", description: "d" },
      { name: "f", description: "d", inputHint: "h" },
    ]);
  });

  it("name 检测：含控制/格式/双向控制字符或任何空白即整条丢弃（不剥离保留）", () => {
    // 口径：剥离会造出上游不存在的名字（"foo\nbar" → foobar），与含空格即丢弃不一致；
    // 面板显示与实际发送文本必须逐字符一致，命中即丢。零宽类样本探针实测修复前原样保留。
    expect(normalizeHarnessCommands([{ name: "foo bar", description: "" }])).toEqual([]); // 空格
    expect(normalizeHarnessCommands([{ name: `foo${LF}bar`, description: "" }])).toEqual([]); // \n（Cc）
    expect(normalizeHarnessCommands([{ name: `foo${NUL}bar`, description: "" }])).toEqual([]); // NUL（Cc）
    expect(normalizeHarnessCommands([{ name: `a${BS}b`, description: "" }])).toEqual([]); // BS（Cc）
    expect(normalizeHarnessCommands([{ name: `${RLO}cmd`, description: "" }])).toEqual([]); // RLO（Bidi_Control）
    expect(normalizeHarnessCommands([{ name: `ini${SOFT_HYPHEN}t`, description: "" }])).toEqual([]); // 软连字符（Cf）
    expect(normalizeHarnessCommands([{ name: `ini${ZWSP}t`, description: "" }])).toEqual([]); // 零宽空格（Cf）
    expect(normalizeHarnessCommands([{ name: `plan${WJ}done`, description: "" }])).toEqual([]); // 词连接符（Cf）
  });

  it("正常名通过：连字符、冒号等可见标点不受检测影响", () => {
    expect(normalizeHarnessCommands([{ name: "review-branch", description: "" }])).toEqual([
      { name: "review-branch", description: "" },
    ]);
    expect(normalizeHarnessCommands([{ name: "plugin:cmd", description: "" }])).toEqual([
      { name: "plugin:cmd", description: "" },
    ]);
  });

  it("description/inputHint 净化：除 LF、TAB 外的控制字符与双向控制替换为空格；inputHint 再 trim", () => {
    const [command] = normalizeHarnessCommands([
      {
        name: "init",
        description: `a${LF}b${NUL}c`,
        input: { hint: `hint${RLO}x` },
      },
    ]);
    expect(command?.description).toBe(`a${LF}b c`); // LF 保留；NUL → 空格
    expect(command?.inputHint).toBe("hint x"); // RLO → 空格
    const [tabCommand] = normalizeHarnessCommands([
      { name: "init2", description: `x${TAB}y`, input: { hint: `  ${NUL}h  ` } },
    ]);
    expect(tabCommand?.description).toBe(`x${TAB}y`); // TAB 保留
    expect(tabCommand?.inputHint).toBe("h"); // NUL → 空格后再 trim
  });

  it("截断：name 128 / description 512 / inputHint 256", () => {
    const [command] = normalizeHarnessCommands([
      {
        name: `x${"x".repeat(300)}`,
        description: "d".repeat(1000),
        input: { hint: "h".repeat(999) },
      },
    ]);
    expect(command?.name).toBe("x".repeat(128));
    expect(command?.description).toBe("d".repeat(512));
    expect(command?.inputHint).toBe("h".repeat(256));
  });

  it("封顶 200 条：超出的丢弃", () => {
    const raw = Array.from({ length: 250 }, (_, index) => ({
      name: `cmd_${index}`,
      description: "",
    }));
    const commands = normalizeHarnessCommands(raw);
    expect(commands.length).toBe(200);
    expect(commands.at(0)?.name).toBe("cmd_0");
    expect(commands.at(-1)?.name).toBe("cmd_199");
  });
});

describe("hasExcessHarnessCommands", () => {
  it("数组长度超过 200 为 true；以内与非数组为 false", () => {
    expect(hasExcessHarnessCommands(Array.from({ length: 201 }, () => ({ name: "x" })))).toBe(true);
    expect(hasExcessHarnessCommands(Array.from({ length: 200 }, () => ({ name: "x" })))).toBe(
      false,
    );
    expect(hasExcessHarnessCommands(undefined)).toBe(false);
    expect(hasExcessHarnessCommands("nope")).toBe(false);
  });
});

describe("sameHarnessCommands", () => {
  const command = {
    name: "init",
    description: "初始化项目",
    inputHint: "<模板>",
  };

  it("逐项三字段相等为 true；长度不同为 false", () => {
    expect(sameHarnessCommands([command], [{ ...command }])).toBe(true);
    expect(sameHarnessCommands([], [])).toBe(true);
    expect(sameHarnessCommands([command], [])).toBe(false);
    expect(sameHarnessCommands([command, command], [command])).toBe(false);
  });

  it("任一字段差异为 false；inputHint undefined 与缺省相等", () => {
    expect(sameHarnessCommands([command], [{ ...command, name: "other" }])).toBe(false);
    expect(sameHarnessCommands([command], [{ ...command, description: "x" }])).toBe(false);
    expect(
      sameHarnessCommands(
        [{ name: "a", description: "", inputHint: undefined }],
        [{ name: "a", description: "" }],
      ),
    ).toBe(true);
  });
});
