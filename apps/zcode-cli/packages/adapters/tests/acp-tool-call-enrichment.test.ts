import { homedir } from "node:os";
import { normalize, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseStructuredPatch } from "../../core/src/tool/patch-parser.js";
import {
  ACP_DIFF_TEXT_MAX_BYTES,
  acpToolKind,
  buildToolDiffContent,
  inferToolLocations,
  parseApplyPatch,
} from "../src/acp/tool-call-enrichment.js";

// tool-call-enrichment 的纯函数单测：kind 投影、locations（相对 → 绝对路径）、
// ApplyPatch 补丁解析与 diff 内容、64KiB 截断、异常输入不抛错。这些函数是实时转发
// （session-events.ts）、权限请求（server-requests.ts）与历史回放（session-replay.ts）
// 的共同语言，任何脏 wire 输入都只能降级为「不产出」，绝不能抛错丢事件。

const CWD = "/workspace/project";

function diffEntries(content: ReturnType<typeof buildToolDiffContent>): Array<{
  type: string;
  path: string;
  oldText?: string;
  newText: string;
  _meta?: { zcode?: Record<string, unknown> };
}> {
  return content as unknown as Array<{
    type: string;
    path: string;
    oldText?: string;
    newText: string;
    _meta?: { zcode?: Record<string, unknown> };
  }>;
}

describe("acpToolKind", () => {
  it("既有映射不变：bash/read/edit/write/grep/glob/fetch/todo 系列", () => {
    expect(acpToolKind("Bash")).toBe("execute");
    expect(acpToolKind("shell")).toBe("execute");
    expect(acpToolKind("Read")).toBe("read");
    expect(acpToolKind("Edit")).toBe("edit");
    expect(acpToolKind("write")).toBe("edit");
    expect(acpToolKind("Grep")).toBe("search");
    expect(acpToolKind("glob")).toBe("search");
    expect(acpToolKind("WebFetch")).toBe("fetch");
    expect(acpToolKind("websearch")).toBe("fetch");
    expect(acpToolKind("TodoWrite")).toBe("think");
    expect(acpToolKind("todo_write")).toBe("think");
    expect(acpToolKind("Agent")).toBe("think");
  });

  it("applypatch -> edit、todoread -> think（类别表补齐）", () => {
    expect(acpToolKind("ApplyPatch")).toBe("edit");
    expect(acpToolKind("applypatch")).toBe("edit");
    expect(acpToolKind("ApplyPatch")).not.toBe("other");
    expect(acpToolKind("TodoRead")).toBe("think");
    expect(acpToolKind("todoread")).toBe("think");
  });

  it("未知工具落 other，缺省安全", () => {
    expect(acpToolKind("mystery_tool")).toBe("other");
    expect(acpToolKind(undefined)).toBe("other");
    expect(acpToolKind("")).toBe("other");
  });
});

describe("inferToolLocations", () => {
  it("Read：file_path + offset 作为 line；绝对路径原样规范化", () => {
    expect(inferToolLocations("Read", { file_path: "/a/b.ts", offset: 12 }, CWD)).toEqual([
      { path: "/a/b.ts", line: 12 },
    ]);
    expect(inferToolLocations("read", { file_path: "/a/./b.ts" }, CWD)).toEqual([
      { path: "/a/b.ts" },
    ]);
  });

  it("Read：offset 不是 ≥1 的整数时不带 line", () => {
    for (const offset of [0, -3, 1.5, "12", null, Number.NaN]) {
      const locations = inferToolLocations("Read", { file_path: "/a/b.ts", offset }, CWD);
      expect(locations).toEqual([{ path: "/a/b.ts" }]);
      expect(locations[0]).not.toHaveProperty("line");
    }
  });

  it("Read：offset 缺省时不带 line；line 不出现 undefined 键", () => {
    const locations = inferToolLocations("Read", { file_path: "/a/b.ts" }, CWD);
    expect(locations).toEqual([{ path: "/a/b.ts" }]);
    expect("line" in locations[0]!).toBe(false);
  });

  it("Edit / Write：取 file_path；相对路径按会话 cwd 转绝对路径", () => {
    expect(inferToolLocations("Edit", { file_path: "src/a.ts" }, CWD)).toEqual([
      { path: "/workspace/project/src/a.ts" },
    ]);
    expect(inferToolLocations("Write", { file_path: "./src/../b.ts" }, CWD)).toEqual([
      { path: "/workspace/project/b.ts" },
    ]);
  });

  it("Glob / Grep：取 path；没有 path 时不产出 locations", () => {
    expect(inferToolLocations("Glob", { pattern: "**/*.ts", path: "src" }, CWD)).toEqual([
      { path: "/workspace/project/src" },
    ]);
    expect(inferToolLocations("Grep", { pattern: "x", path: "/tmp" }, CWD)).toEqual([
      { path: "/tmp" },
    ]);
    expect(inferToolLocations("Glob", { pattern: "**/*.ts" }, CWD)).toEqual([]);
    expect(inferToolLocations("Grep", { pattern: "x" }, CWD)).toEqual([]);
  });

  it("ApplyPatch：每个涉及文件一条（Move 目标也算一条），解析失败不产出", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "*** Move to: src/b.ts",
      "@@",
      " keep",
      "-old",
      "+new",
      "*** Add File: src/c.ts",
      "+hello",
      "*** Delete File: src/d.ts",
      "*** End Patch",
    ].join("\n");
    expect(inferToolLocations("ApplyPatch", { patch_text: patch }, CWD)).toEqual([
      { path: "/workspace/project/src/a.ts" },
      { path: "/workspace/project/src/b.ts" },
      { path: "/workspace/project/src/c.ts" },
      { path: "/workspace/project/src/d.ts" },
    ]);
    expect(inferToolLocations("ApplyPatch", { patch_text: "not a patch" }, CWD)).toEqual([]);
  });

  it("ApplyPatch：同一文件在补丁里出现多次时 locations 去重（按 path+line）", () => {
    const repeated = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      " one",
      "*** Update File: src/a.ts",
      "@@",
      " two",
      "*** Delete File: src/a.ts",
      "*** End Patch",
    ].join("\n");
    // 三段都指向同一文件：locations 只保留一条（否则客户端跟随定位会重复跳转）。
    expect(inferToolLocations("ApplyPatch", { patch_text: repeated }, CWD)).toEqual([
      { path: "/workspace/project/src/a.ts" },
    ]);
    // diff 仍然逐段产出（每段改动内容不同，不能合并）。
    expect(buildToolDiffContent("ApplyPatch", { patch_text: repeated }, { cwd: CWD })).toHaveLength(
      3,
    );
  });

  it("ApplyPatch：解析失败（hunk 非法）时 diff 不产出但 locations 从段头抢救", () => {
    // 段头合法、hunk 正文非法：parseApplyPatch 返回 undefined，locations 仍能给。
    const broken = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "*** Move to: src/b.ts",
      "@@",
      "no-prefix-line",
      "*** Add File: src/c.ts",
      "+ok",
      "*** End Patch",
    ].join("\n");
    expect(inferToolLocations("ApplyPatch", { patch_text: broken }, CWD)).toEqual([
      { path: "/workspace/project/src/a.ts" },
      { path: "/workspace/project/src/b.ts" },
      { path: "/workspace/project/src/c.ts" },
    ]);
    expect(buildToolDiffContent("ApplyPatch", { patch_text: broken }, { cwd: CWD })).toEqual([]);
  });

  it("其它工具与异常输入：Bash/WebFetch/TodoWrite 无 locations；非对象 input 安全", () => {
    expect(inferToolLocations("Bash", { command: "ls" }, CWD)).toEqual([]);
    expect(inferToolLocations("WebFetch", { url: "https://x" }, CWD)).toEqual([]);
    expect(inferToolLocations("TodoWrite", { todos: [] }, CWD)).toEqual([]);
    expect(inferToolLocations("Read", undefined, CWD)).toEqual([]);
    expect(inferToolLocations("Read", "not-an-object", CWD)).toEqual([]);
    expect(inferToolLocations("Read", [1, 2], CWD)).toEqual([]);
  });

  it("路径字段不是非空字符串时不产出", () => {
    expect(inferToolLocations("Read", { file_path: 42 }, CWD)).toEqual([]);
    expect(inferToolLocations("Read", { file_path: "" }, CWD)).toEqual([]);
    expect(inferToolLocations("Read", { file_path: "   " }, CWD)).toEqual([]);
    expect(inferToolLocations("Edit", { file_path: null }, CWD)).toEqual([]);
    expect(inferToolLocations("Glob", { path: {} }, CWD)).toEqual([]);
  });

  it("~ / ~/… 不展开（与 core 的 resolveWorkspacePath 一致，按相对路径解析）", () => {
    // core 只做 isAbsolute ? normalize : resolve(workingDirectory, path)，
    // 文件工具 handler 也不预展开：`~/x` 实际读写 `<cwd>/~/x`。桥报的路径必须与实际
    // 操作的文件一致，否则客户端的跟随定位会指向没被改过的路径。
    expect(inferToolLocations("Read", { file_path: "~/notes.txt" }, CWD)).toEqual([
      { path: normalize(resolve(CWD, "~/notes.txt")) },
    ]);
    expect(inferToolLocations("Edit", { file_path: "~" }, CWD)).toEqual([
      { path: normalize(resolve(CWD, "~")) },
    ]);
    expect(
      buildToolDiffContent("Write", { file_path: "~/a.ts", content: "x" }, { cwd: CWD }),
    ).toEqual([{ type: "diff", path: normalize(resolve(CWD, "~/a.ts")), newText: "x" }]);
    // 家目录不参与解析：绝不能出现「cwd 被 ~ 顶掉」的结果。
    expect(inferToolLocations("Read", { file_path: "~/notes.txt" }, CWD)[0]!.path).not.toBe(
      normalize(resolve(homedir(), "notes.txt")),
    );
  });

  it("相对路径在缺少 cwd 时不产出（ACP 要求绝对路径）", () => {
    expect(inferToolLocations("Read", { file_path: "src/a.ts" })).toEqual([]);
    expect(inferToolLocations("Read", { file_path: "/abs/a.ts" })).toEqual([{ path: "/abs/a.ts" }]);
  });
});

describe("parseApplyPatch", () => {
  it("Add / Update / Delete 三种段：Add 是拼好的文本，Update 保留行数组", () => {
    const parsed = parseApplyPatch(
      [
        "*** Begin Patch",
        "*** Add File: new.txt",
        "+line one",
        "+line two",
        "*** Update File: a.txt",
        "@@",
        " context",
        "-drop",
        "+add",
        "*** Delete File: old.txt",
        "*** End Patch",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      { kind: "add", path: "new.txt", newText: "line one\nline two\n" },
      {
        kind: "update",
        path: "a.txt",
        oldLines: ["context", "drop"],
        newLines: ["context", "add"],
      },
      { kind: "delete", path: "old.txt", oldText: "", newText: "" },
    ]);
  });

  it("Move to：原路径保留、moveTo 记录目标；多个 hunk 的行按序拼接", () => {
    const parsed = parseApplyPatch(
      [
        "*** Begin Patch",
        "*** Update File: a.txt",
        "*** Move to: moved/a.txt",
        "@@ first",
        " keep1",
        "-gone1",
        "@@ second",
        " keep2",
        "+fresh2",
        "*** End Patch",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      {
        kind: "update",
        path: "a.txt",
        moveTo: "moved/a.txt",
        oldLines: ["keep1", "gone1", "keep2"],
        newLines: ["keep1", "keep2", "fresh2"],
      },
    ]);
  });

  it("End of File 标记不进入行数组；heredoc 包裹与 CRLF 归一", () => {
    const parsed = parseApplyPatch(
      [
        "cat <<'PATCH'",
        "*** Begin Patch",
        "*** Update File: a.txt",
        "@@",
        "-old",
        "+new",
        "*** End of File",
        "*** End Patch",
        "PATCH",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      { kind: "update", path: "a.txt", oldLines: ["old"], newLines: ["new"] },
    ]);
    const crlf = parseApplyPatch("*** Begin Patch\r\n*** Delete File: x.txt\r\n*** End Patch\r\n");
    expect(crlf).toEqual([{ kind: "delete", path: "x.txt", oldText: "", newText: "" }]);
  });

  it('空数组是「没有行」：纯删除 / 纯新增 hunk 的对侧是空数组，不是 [""]', () => {
    const pureDelete = parseApplyPatch(
      "*** Begin Patch\n*** Update File: a.txt\n@@\n-removed\n*** End Patch",
    );
    expect(pureDelete).toEqual([
      { kind: "update", path: "a.txt", oldLines: ["removed"], newLines: [] },
    ]);
    const pureInsert = parseApplyPatch(
      "*** Begin Patch\n*** Update File: a.txt\n@@\n+added\n*** End Patch",
    );
    expect(pureInsert).toEqual([
      { kind: "update", path: "a.txt", oldLines: [], newLines: ["added"] },
    ]);
    // Move 无 hunk：两边都是空数组。
    const moveOnly = parseApplyPatch(
      "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n*** End Patch",
    );
    expect(moveOnly).toEqual([
      { kind: "update", path: "a.txt", moveTo: "b.txt", oldLines: [], newLines: [] },
    ]);
  });

  it("解析失败返回 undefined：缺标记 / 段头非法 / hunk 行非法 / 非字符串", () => {
    expect(parseApplyPatch("*** Update File: a.txt")).toBeUndefined();
    expect(parseApplyPatch("*** Begin Patch\nbogus header\n*** End Patch")).toBeUndefined();
    expect(
      parseApplyPatch("*** Begin Patch\n*** Update File: a.txt\n@@\nno-prefix\n*** End Patch"),
    ).toBeUndefined();
    expect(
      parseApplyPatch("*** Begin Patch\n*** Add File: a.txt\nno prefix\n*** End Patch"),
    ).toBeUndefined();
    expect(parseApplyPatch(undefined)).toBeUndefined();
    expect(parseApplyPatch(42)).toBeUndefined();
    expect(parseApplyPatch("")).toBeUndefined();
  });

  it("空补丁（只有标记）返回空数组", () => {
    expect(parseApplyPatch("*** Begin Patch\n*** End Patch")).toEqual([]);
  });
});

// ============================================================
// 与 core 解析器的差分（常驻回归）：凡 core 的 parseStructuredPatch 能成功解析的补丁，
// 桥的 parseApplyPatch 也必须成功——否则「实际能应用的补丁」给不出 diff。
// 直接 import core 源码（同包仓库内相对路径）：适配层测试引用 core 的纯函数不构成
// 架构违规（core 不依赖 adapters，无循环）。
// ============================================================

describe("parseApplyPatch 与 core patch-parser 的差分", () => {
  const samples: Array<[string, string]> = [
    [
      "基本 update",
      "*** Begin Patch\n*** Update File: a.txt\n@@\n keep\n-old\n+new\n*** End Patch",
    ],
    ["Add 段", "*** Begin Patch\n*** Add File: n.txt\n+one\n+two\n*** End Patch"],
    ["Delete 段", "*** Begin Patch\n*** Delete File: d.txt\n*** End Patch"],
    [
      "Move + update",
      "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n x\n*** End Patch",
    ],
    [
      "@@ 带上下文",
      "*** Begin Patch\n*** Update File: a.txt\n@@ function foo()\n x\n*** End Patch",
    ],
    [
      "End of File",
      "*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n*** End of File\n*** End Patch",
    ],
    ["tab 内容", "*** Begin Patch\n*** Update File: a.txt\n@@\n-\told\n+\tnew\n*** End Patch"],
    ["CRLF", "*** Begin Patch\r\n*** Update File: a.txt\r\n@@\r\n-x\r\n+y\r\n*** End Patch\r\n"],
    [
      "heredoc",
      "cat <<'EOF'\n*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n*** End Patch\nEOF",
    ],
    ["heredoc 双引号", 'cat <<"P"\n*** Begin Patch\n*** Delete File: a\n*** End Patch\nP'],
    ["多 hunk", "*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n@@\n-c\n+d\n*** End Patch"],
    [
      "多文件多段",
      "*** Begin Patch\n*** Add File: x\n+1\n*** Update File: y\n@@\n-2\n+3\n*** Delete File: z\n*** End Patch",
    ],
    ["Add 空行写法", "*** Begin Patch\n*** Add File: n.txt\n+\n+abc\n*** End Patch"],
    [
      "Update 空行内容",
      "*** Begin Patch\n*** Update File: a.txt\n@@\n \n-old\n+new\n*** End Patch",
    ],
    [
      "hunk 内空行后接段头",
      "*** Begin Patch\n*** Update File: a.txt\n@@\n a\n*** Add File: b\n+c\n*** End Patch",
    ],
    ["末尾无换行", "*** Begin Patch\n*** Update File: a\n@@\n+x\n*** End Patch"],
    ["路径带空格", "*** Begin Patch\n*** Update File: my file.txt\n@@\n-a\n+b\n*** End Patch"],
    [
      "CRLF + heredoc",
      "cat <<'E'\r\n*** Begin Patch\r\n*** Add File: a\r\n+x\r\n*** End Patch\r\nE",
    ],
    [
      "hunk 裸空行（两边都应拒绝）",
      "*** Begin Patch\n*** Update File: a.txt\n@@\n x\n\n+y\n*** End Patch",
    ],
    [
      "段间空行（两边都应拒绝）",
      "*** Begin Patch\n\n*** Update File: a.txt\n@@\n-x\n+y\n\n*** End Patch",
    ],
  ];

  it("core 成功的样本桥也成功，且逐文件 kind/正文一致", () => {
    expect(samples.length).toBeGreaterThanOrEqual(12);
    const mismatches: string[] = [];
    for (const [label, text] of samples) {
      let core: ReturnType<typeof parseStructuredPatch> | undefined;
      try {
        core = parseStructuredPatch(text);
      } catch {
        core = undefined;
      }
      const bridge = parseApplyPatch(text);
      if (core && bridge === undefined) {
        mismatches.push(`core 成功而桥失败: ${label}`);
        continue;
      }
      if (!core && bridge !== undefined) {
        mismatches.push(`core 失败而桥成功: ${label}`);
        continue;
      }
      if (!core || bridge === undefined) continue;
      // 逐段比对**原始形状**而不是拼接后的文本：
      // - Add：core 直接给拼好的内容（`${lines.join("\n")}\n`，空段 = "\n"），两者逐字比；
      // - Update：core 给的是 hunk 行数组（PatchChunk.oldLines/newLines），桥同样保留
      //   行数组——比数组本身才独立于「行数组 → 文本」的拼接公式（比对拼接结果等于
      //   拿被测公式去验自己，属循环论证）；
      // - Delete：core 没有正文，桥恒为双空串（下一条用例单独覆盖）。
      // 段类型序列也要一致（core 的 type 与桥的 kind 同值）。
      const coreKinds = core.map((section) => section.type);
      const bridgeKinds = bridge.map((file) => file.kind);
      if (JSON.stringify(coreKinds) !== JSON.stringify(bridgeKinds)) {
        mismatches.push(
          `段类型序列不一致: ${label}\n  core=${JSON.stringify(coreKinds)}\n  bridge=${JSON.stringify(bridgeKinds)}`,
        );
        continue;
      }
      core.forEach((section, index) => {
        const bridgeFile = bridge[index]!;
        if (section.type === "add") {
          if (bridgeFile.kind !== "add" || bridgeFile.newText !== section.contents) {
            mismatches.push(`Add 内容不一致: ${label} (core=${JSON.stringify(section.contents)})`);
          }
          return;
        }
        if (section.type !== "update") return;
        const coreOld = section.chunks.flatMap((chunk) => chunk.oldLines);
        const coreNew = section.chunks.flatMap((chunk) => chunk.newLines);
        if (bridgeFile.kind !== "update") {
          mismatches.push(`段类型不一致: ${label}`);
          return;
        }
        if (JSON.stringify(bridgeFile.oldLines) !== JSON.stringify(coreOld)) {
          mismatches.push(
            `oldLines 不一致: ${label}\n  core=${JSON.stringify(coreOld)}\n  bridge=${JSON.stringify(bridgeFile.oldLines)}`,
          );
        }
        if (JSON.stringify(bridgeFile.newLines) !== JSON.stringify(coreNew)) {
          mismatches.push(
            `newLines 不一致: ${label}\n  core=${JSON.stringify(coreNew)}\n  bridge=${JSON.stringify(bridgeFile.newLines)}`,
          );
        }
        // moveTo 同样来自段头：core 的 movePath 与桥的 moveTo 必须一致。
        if (section.movePath !== bridgeFile.moveTo) {
          mismatches.push(
            `moveTo 不一致: ${label} (core=${section.movePath ?? "undefined"}, bridge=${bridgeFile.moveTo ?? "undefined"})`,
          );
        }
      });
    }
    expect(mismatches).toEqual([]);
  });

  it("空 Add 段的 newText 与 core 一致（core 恒返回换行）", () => {
    const emptyAdd = "*** Begin Patch\n*** Add File: empty.txt\n*** End Patch";
    const core = parseStructuredPatch(emptyAdd) as Array<{ contents?: string }>;
    expect(core[0]?.contents).toBe("\n");
    expect(parseApplyPatch(emptyAdd)).toEqual([{ kind: "add", path: "empty.txt", newText: "\n" }]);
  });
});

describe("buildToolDiffContent", () => {
  it("Edit：oldText/newText 取 old_string/new_string，path 为绝对路径", () => {
    const content = buildToolDiffContent(
      "Edit",
      { file_path: "src/a.ts", old_string: "before", new_string: "after" },
      { cwd: CWD },
    );
    expect(content).toEqual([
      { type: "diff", path: "/workspace/project/src/a.ts", oldText: "before", newText: "after" },
    ]);
  });

  it("Edit replace_all: true 时 diff 的 _meta.zcode 带 replaceAll（非 true 时不带）", () => {
    const replaceAll = diffEntries(
      buildToolDiffContent(
        "Edit",
        { file_path: "/a.ts", old_string: "x", new_string: "y", replace_all: true },
        { cwd: CWD },
      ),
    );
    expect(replaceAll[0]!._meta).toEqual({ zcode: { replaceAll: true } });
    for (const replaceAllValue of [false, undefined, "true", 1]) {
      const entries = diffEntries(
        buildToolDiffContent(
          "Edit",
          { file_path: "/a.ts", old_string: "x", new_string: "y", replace_all: replaceAllValue },
          { cwd: CWD },
        ),
      );
      expect(entries[0]!).not.toHaveProperty("_meta");
    }
  });

  it("Write：只有 newText（oldText 省略），path 为绝对路径", () => {
    const content = buildToolDiffContent(
      "Write",
      { file_path: "/abs/new.ts", content: "hello\n" },
      { cwd: CWD },
    );
    expect(content).toEqual([{ type: "diff", path: "/abs/new.ts", newText: "hello\n" }]);
    expect(content[0]).not.toHaveProperty("oldText");
  });

  it("ApplyPatch：每个文件一条；Add 只有 newText、Delete 只有空 oldText、Move 带 _meta", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "*** Move to: src/b.ts",
      "@@",
      " keep",
      "-old",
      "+new",
      "*** Add File: src/c.ts",
      "+hello",
      "*** Delete File: src/d.ts",
      "*** End Patch",
    ].join("\n");
    const entries = diffEntries(
      buildToolDiffContent("ApplyPatch", { patch_text: patch }, { cwd: CWD }),
    );
    expect(entries).toHaveLength(3);
    expect(entries[0]).toEqual({
      type: "diff",
      path: "/workspace/project/src/a.ts",
      oldText: "keep\nold\n",
      newText: "keep\nnew\n",
      _meta: { zcode: { moveTo: "/workspace/project/src/b.ts", patchKind: "update" } },
    });
    expect(entries[1]).toEqual({
      type: "diff",
      path: "/workspace/project/src/c.ts",
      newText: "hello\n",
      _meta: { zcode: { patchKind: "add" } },
    });
    expect(entries[1]).not.toHaveProperty("oldText");
    // Delete 的 diff 是双空串，客户端靠 _meta.zcode.patchKind 才看得出「文件被删」。
    expect(entries[2]).toEqual({
      type: "diff",
      path: "/workspace/project/src/d.ts",
      oldText: "",
      newText: "",
      _meta: { zcode: { patchKind: "delete" } },
    });
  });

  it("ApplyPatch 解析失败不产出 diff", () => {
    expect(buildToolDiffContent("ApplyPatch", { patch_text: "garbage" }, { cwd: CWD })).toEqual([]);
    expect(buildToolDiffContent("ApplyPatch", {}, { cwd: CWD })).toEqual([]);
  });

  it("纯删除 hunk：newText 是空串（不是换行），oldText 非空", () => {
    const pureDelete = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-removed\n*** End Patch";
    const entries = diffEntries(
      buildToolDiffContent("ApplyPatch", { patch_text: pureDelete }, { cwd: CWD }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.newText).toBe("");
    expect(entries[0]!.oldText).toBe("removed\n");
    expect(entries[0]!._meta).toEqual({ zcode: { patchKind: "update" } });
  });

  it("纯新增 hunk：oldText 是空串（不是换行），newText 非空", () => {
    const pureInsert = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n+added\n*** End Patch";
    const entries = diffEntries(
      buildToolDiffContent("ApplyPatch", { patch_text: pureInsert }, { cwd: CWD }),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.oldText).toBe("");
    expect(entries[0]!.newText).toBe("added\n");
  });

  it("纯重命名（Move 无 hunk）：oldText 与 newText 都是空串，moveTo 照常带上", () => {
    const moveOnly =
      "*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n*** End Patch";
    const entries = diffEntries(
      buildToolDiffContent("ApplyPatch", { patch_text: moveOnly }, { cwd: CWD }),
    );
    expect(entries).toEqual([
      {
        type: "diff",
        path: "/workspace/project/src/a.ts",
        oldText: "",
        newText: "",
        _meta: { zcode: { moveTo: "/workspace/project/src/b.ts", patchKind: "update" } },
      },
    ]);
  });

  it('空 Add 段：newText 是 "\\n"（与 core 落盘的空文件内容一致），不带 oldText', () => {
    const emptyAdd = "*** Begin Patch\n*** Add File: src/empty.ts\n*** End Patch";
    const entries = diffEntries(
      buildToolDiffContent("ApplyPatch", { patch_text: emptyAdd }, { cwd: CWD }),
    );
    // 空 Add 段 ≠ 没有行：core 会落盘一个只含换行的文件，diff 必须同样表达。
    expect(entries).toEqual([
      {
        type: "diff",
        path: "/workspace/project/src/empty.ts",
        newText: "\n",
        _meta: { zcode: { patchKind: "add" } },
      },
    ]);
    expect(entries[0]).not.toHaveProperty("oldText");
  });

  it('「一个空行」与「没有行」可区分：Update 的内容行是 " " 时 newText 为 "\\n"', () => {
    // hunk 里一行上下文空行（" " 前缀）→ 行数组是 [""] → 拼接成 "\n"；
    // 纯删除 hunk 的 newLines 是 [] → ""。两者不再混淆。
    const blankContext = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n \n*** End Patch";
    const entries = diffEntries(
      buildToolDiffContent("ApplyPatch", { patch_text: blankContext }, { cwd: CWD }),
    );
    expect(entries[0]!.oldText).toBe("\n");
    expect(entries[0]!.newText).toBe("\n");
  });

  it("64KiB 截断：超限的 newText 按 UTF-8 字节切并标 _meta.zcode.truncated", () => {
    // 字面量锁定需求里的 64KiB：引用被测常量会让「常量被改小」的变异存活。
    const LIMIT = 64 * 1024;
    expect(ACP_DIFF_TEXT_MAX_BYTES).toBe(LIMIT);
    const big = "a".repeat(LIMIT + 100);
    const entries = diffEntries(
      buildToolDiffContent("Write", { file_path: "/abs/big.txt", content: big }, { cwd: CWD }),
    );
    expect(entries).toHaveLength(1);
    expect(Buffer.byteLength(entries[0]!.newText, "utf8")).toBe(LIMIT);
    expect(entries[0]!._meta).toEqual({ zcode: { truncated: true } });
    // 恰好等于上限时不截断、不带 _meta。
    const exact = "b".repeat(LIMIT);
    const exactEntries = diffEntries(
      buildToolDiffContent("Write", { file_path: "/abs/exact.txt", content: exact }, { cwd: CWD }),
    );
    expect(exactEntries[0]!.newText.length).toBe(LIMIT);
    expect(exactEntries[0]!).not.toHaveProperty("_meta");
  });

  it("64KiB 截断：多字节字符不被切开（按码点切）", () => {
    const LIMIT = 64 * 1024;
    // 「你」是 3 字节：上限 + 1 字节时只能保留 64KiB 内完整的码点个数。
    const text = "你".repeat(Math.floor(LIMIT / 3) + 10);
    const entries = diffEntries(
      buildToolDiffContent("Write", { file_path: "/abs/zh.txt", content: text }, { cwd: CWD }),
    );
    const newText = entries[0]!.newText;
    expect(Buffer.byteLength(newText, "utf8")).toBeLessThanOrEqual(LIMIT);
    expect(newText.endsWith("你")).toBe(true);
    expect(entries[0]!._meta).toEqual({ zcode: { truncated: true } });
  });

  it("旧文本超限也标截断（Edit 的 oldText 单条判定）", () => {
    const LIMIT = 64 * 1024;
    const big = "x".repeat(LIMIT + 1);
    const entries = diffEntries(
      buildToolDiffContent(
        "Edit",
        { file_path: "/abs/a.ts", old_string: big, new_string: "small" },
        { cwd: CWD },
      ),
    );
    expect(entries[0]!.newText).toBe("small");
    expect(Buffer.byteLength(entries[0]!.oldText!, "utf8")).toBe(LIMIT);
    expect(entries[0]!._meta).toEqual({ zcode: { truncated: true } });
  });

  it("其它工具与畸形输入不产出 diff 且不抛错", () => {
    expect(buildToolDiffContent("Bash", { command: "ls" }, { cwd: CWD })).toEqual([]);
    expect(buildToolDiffContent("Read", { file_path: "/a" }, { cwd: CWD })).toEqual([]);
    expect(buildToolDiffContent("Edit", undefined, { cwd: CWD })).toEqual([]);
    expect(buildToolDiffContent("Edit", { file_path: 7, new_string: "x" }, { cwd: CWD })).toEqual(
      [],
    );
    expect(buildToolDiffContent("Edit", { file_path: "/a.ts" }, { cwd: CWD })).toEqual([]);
    expect(
      buildToolDiffContent("Write", { file_path: "/a.ts", content: 42 }, { cwd: CWD }),
    ).toEqual([]);
    expect(buildToolDiffContent("Write", { file_path: "rel.ts", content: "x" })).toEqual([]);
  });
});
