// 认证指引的纯函数单测：预设命令行匹配（matchHarnessPreset）与 harness 失败横幅的
// 登录指引判定（harnessAuthHintLines / authMethodHintsOf）。均为纯函数，无 i18n 依赖。
import { describe, expect, it } from "vitest";
import {
  authMethodHintsOf,
  harnessAuthHintLines,
  HARNESS_COMMAND_REJECTED_CODE,
} from "../src/v4/composer/harnessCommandError.js";
import { matchHarnessPreset } from "../src/settings/harnessLoginHints.js";

describe("matchHarnessPreset（预设命令行匹配）", () => {
  it("完全相等（命令 + 参数逐项）→ 对应预设 id", () => {
    expect(matchHarnessPreset("npx", ["-y", "@agentclientprotocol/claude-agent-acp"])).toBe(
      "claude-code",
    );
    expect(matchHarnessPreset("npx", ["-y", "@google/gemini-cli", "--experimental-acp"])).toBe(
      "gemini-cli",
    );
    expect(matchHarnessPreset("npx", ["-y", "@agentclientprotocol/codex-acp"])).toBe("codex");
    expect(matchHarnessPreset("npx", ["-y", "opencode-ai", "acp"])).toBe("opencode");
  });

  it("参数首尾空白被忽略（保存过的参数可能带空白）", () => {
    expect(matchHarnessPreset("npx", [" -y ", "@agentclientprotocol/claude-agent-acp "])).toBe(
      "claude-code",
    );
    expect(matchHarnessPreset(" npx", ["-y", "@agentclientprotocol/codex-acp"])).toBe("codex");
  });

  it("命令或参数不同 → null（自定义命令、改包名、参数个数不同）", () => {
    expect(matchHarnessPreset("node", ["echo", "hi"])).toBeNull();
    expect(matchHarnessPreset("npx", ["-y", "@other/package"])).toBeNull();
    expect(matchHarnessPreset("npx", ["-y"])).toBeNull();
    expect(matchHarnessPreset("npx", [])).toBeNull();
    expect(matchHarnessPreset("npx", ["-y", "@agentclientprotocol/claude-agent-acp", "--x"])).toBe(
      null,
    );
  });
});

describe("harnessAuthHintLines（失败横幅的登录指引判定）", () => {
  const methods = [
    { name: "Login with opencode", description: "Run opencode auth login in the terminal" },
  ];
  const formatLoginMethod = (method: { name: string; description?: string }): string =>
    method.description !== undefined ? `${method.name} — ${method.description}` : method.name;
  const genericShortHint = "登录需在运行 ZCode 服务端的机器上完成。";

  it("与登录无关的 harness 失败 → null（反转：恢复失败/退出/初始化中断不显示指引）", () => {
    // 这些失败之下出现「登录需在服务端机器上完成」会误导（会话保留、请新建任务或重试）。
    expect(
      harnessAuthHintLines({
        failure: { code: "fault.command.sessionRestoreFailed" },
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toBeNull();
    expect(
      harnessAuthHintLines({
        failure: { code: "fault.harness.exited" },
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toBeNull();
    expect(
      harnessAuthHintLines({
        failure: { code: "fault.command.harnessSessionGone" },
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toBeNull();
  });

  it("非 harness 失败 → null（横幅不加指引）", () => {
    expect(
      harnessAuthHintLines({
        failure: { code: "some.other.code" },
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toBeNull();
    expect(
      harnessAuthHintLines({
        failure: null,
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toBeNull();
  });

  it("横幅里的真实形状（对象字面量，草稿首发被拒）：逐条登录方式 + 通用短提示", () => {
    // setSendSubmissionError 会把 harnessRejectedError 转成 ZCodeUiError 对象字面量
    //（不是 Error 实例、没有 name）——判定必须只看 code。
    expect(
      harnessAuthHintLines({
        failure: {
          code: HARNESS_COMMAND_REJECTED_CODE,
          message: "codex: Authentication required",
          detail: "Authentication required (codex)",
        },
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toEqual(["Login with opencode — Run opencode auth login in the terminal", genericShortHint]);
    expect(
      harnessAuthHintLines({
        failure: { code: "fault.harness.promptFailed", message: "codex：原话" },
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toEqual(["Login with opencode — Run opencode auth login in the terminal", genericShortHint]);
  });

  it("原始 Error 实例但 code 不是登录相关码 → null（判定不依赖 instanceof/name）", () => {
    // harnessRejectedError(...) 造的原始形状：Error 实例、name 标记、没有 code 字段。
    const errorInstance = Object.assign(new Error("Claude Code：Authentication required"), {
      name: "HarnessCommandRejected",
    });
    // harnessRejectedError 的原始 Error 没有 code 字段：进入横幅前已被转换——
    // 直接以该形状出现时（code 缺省）不显示。
    expect(
      harnessAuthHintLines({
        failure: errorInstance,
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toBeNull();
    // 即便挂上别的 code（会话恢复失败）：也不显示。
    const withOtherCode = Object.assign(errorInstance, {
      code: "fault.command.sessionRestoreFailed",
    });
    expect(
      harnessAuthHintLines({
        failure: withOtherCode,
        authMethods: methods,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toBeNull();
  });

  it("authMethods 为空（如未登录的 Claude Code 适配器）：promptFailed 只显示通用短提示", () => {
    expect(
      harnessAuthHintLines({
        failure: { code: "fault.harness.promptFailed" },
        authMethods: [],
        formatLoginMethod,
        genericShortHint,
      }),
    ).toEqual([genericShortHint]);
    expect(
      harnessAuthHintLines({
        failure: { code: "fault.harness.promptFailed" },
        authMethods: undefined,
        formatLoginMethod,
        genericShortHint,
      }),
    ).toEqual([genericShortHint]);
  });
});

describe("authMethodHintsOf（列表 authMethods 的展示归一）", () => {
  it("name 非字符串/空串丢弃；description 非字符串省略；非数组 []", () => {
    expect(
      authMethodHintsOf([
        { name: "Login with opencode", description: "Run opencode auth login" },
        { name: "" },
        { name: 42 },
        { name: "无名描述也行" },
        null,
        7,
      ]),
    ).toEqual([
      { name: "Login with opencode", description: "Run opencode auth login" },
      { name: "无名描述也行" },
    ]);
    expect(authMethodHintsOf(undefined)).toEqual([]);
    expect(authMethodHintsOf("auth")).toEqual([]);
  });
});
