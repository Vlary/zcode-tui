import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACP_USAGE_LOG_ENV,
  EMPTY_TURN_USAGE_DETAIL,
  createUsageLogSidecar,
  extractTurnUsageDetail,
  resolveUsageLogTarget,
} from "../src/acp/usage-log.js";
import { connectBridge } from "./helpers/acp-bridge-harness.js";

// ZCODE_ACP_USAGE_LOG 逐 turn 用量旁路：纯函数（字段映射 / 路径校验 / id 序号）
// + 端到端（connectBridge + fake-app-server 夹具，走真实 NDJSON wire 与 spawn）。
// 行形状是 ClawBench 用量提取器认的 snake_case 键，形状回归必须锁死。

describe("extractTurnUsageDetail: 字段映射与宽松读取", () => {
  it("真实 wire（ModelUsageSummary）全字段 → snake_case 明细逐字映射", () => {
    expect(
      extractTurnUsageDetail({
        source: "provider",
        modelRequestCount: 1,
        inputTokens: 120,
        outputTokens: 34,
        totalTokens: 154,
        cacheReadTokens: 56,
        cacheWriteTokens: 7,
        reasoningTokens: 12,
        webSearchRequests: 0,
        webFetchRequests: 0,
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 34,
      cacheReadTokens: 56,
      cacheWriteTokens: 7,
      reasoningTokens: 12,
      totalTokens: 154,
    });
  });

  it("ZCodeUsage 别名（cachedInputTokens / cachedWriteInputTokens）兜底", () => {
    expect(
      extractTurnUsageDetail({
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        cachedInputTokens: 11,
        cachedWriteInputTokens: 12,
      }),
    ).toMatchObject({ cacheReadTokens: 11, cacheWriteTokens: 12 });
  });

  it("主名与别名同时存在时优先真实 wire 的主名（cacheReadTokens）", () => {
    expect(
      extractTurnUsageDetail({
        cachedInputTokens: 100,
        cacheReadTokens: 999,
        cachedWriteInputTokens: 200,
        cacheWriteTokens: 888,
      }),
    ).toMatchObject({ cacheReadTokens: 999, cacheWriteTokens: 888 });
  });

  it("缺省 / 非对象 / 非数字 / NaN / 字符串数字 → 0（wire 字段全部 optional）", () => {
    expect(extractTurnUsageDetail(undefined)).toEqual(EMPTY_TURN_USAGE_DETAIL);
    expect(extractTurnUsageDetail(null)).toEqual(EMPTY_TURN_USAGE_DETAIL);
    expect(extractTurnUsageDetail("nope")).toEqual(EMPTY_TURN_USAGE_DETAIL);
    expect(extractTurnUsageDetail([1, 2])).toEqual(EMPTY_TURN_USAGE_DETAIL);
    expect(
      extractTurnUsageDetail({ inputTokens: "12", outputTokens: Number.NaN, totalTokens: 5 }),
    ).toMatchObject({ inputTokens: 0, outputTokens: 0, totalTokens: 5 });
  });
});

describe("resolveUsageLogTarget: 路径校验", () => {
  it("未设 / 空串 / 纯空白 → 禁用（reason=unset）", () => {
    for (const raw of [undefined, "", "   "]) {
      expect(resolveUsageLogTarget(raw)).toEqual({ enabled: false, reason: "unset" });
    }
  });

  it("绝对路径 → 启用", () => {
    expect(resolveUsageLogTarget("/tmp/usage.ndjson")).toEqual({
      enabled: true,
      path: "/tmp/usage.ndjson",
    });
  });

  it("相对路径 → 禁用（reason=relative，带原始值供告警）", () => {
    for (const raw of ["usage.ndjson", "./logs/usage.ndjson", "../usage.ndjson"]) {
      expect(resolveUsageLogTarget(raw)).toEqual({
        enabled: false,
        reason: "relative",
        raw: raw.trim(),
      });
    }
  });
});

describe("createUsageLogSidecar: 行形状与失败收口", () => {
  const dirs: string[] = [];
  const tempFile = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "zcode-usage-log-"));
    dirs.push(dir);
    return join(dir, "usage.ndjson");
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("未启用：recordTurn 不落盘、不告警、不建文件", () => {
    const path = tempFile();
    const warnings: string[] = [];
    const sidecar = createUsageLogSidecar({
      warn: (message) => warnings.push(message),
      rawEnvValue: "",
    });
    sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL);
    expect(existsSync(path)).toBe(false);
    expect(warnings).toEqual([]);
  });

  it("相对路径：告警一次且不建文件", () => {
    const warnings: string[] = [];
    const sidecar = createUsageLogSidecar({
      warn: (message) => warnings.push(message),
      rawEnvValue: `relative-${Date.now()}.ndjson`,
    });
    sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL);
    sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(ACP_USAGE_LOG_ENV);
    expect(warnings[0]).toContain("absolute");
  });

  it("一行 NDJSON：id=call_id=<sessionId>#<n>，snake_case 用量与 ISO timestamp", () => {
    const path = tempFile();
    const sidecar = createUsageLogSidecar({
      warn: () => {},
      rawEnvValue: path,
      now: () => new Date("2026-11-30T00:00:00.000Z"),
    });
    sidecar.recordTurn("sess_x", "end_turn", {
      inputTokens: 120,
      outputTokens: 34,
      cacheReadTokens: 56,
      cacheWriteTokens: 7,
      reasoningTokens: 12,
      totalTokens: 154,
    });
    sidecar.recordTurn("sess_x", "cancelled", EMPTY_TURN_USAGE_DETAIL);
    sidecar.recordTurn("sess_y", "end_turn", EMPTY_TURN_USAGE_DETAIL);

    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!)).toEqual({
      type: "usage",
      id: "sess_x#1",
      call_id: "sess_x#1",
      timestamp: "2026-11-30T00:00:00.000Z",
      session_id: "sess_x",
      stop_reason: "end_turn",
      usage: {
        input_tokens: 120,
        output_tokens: 34,
        cache_read_tokens: 56,
        cache_write_tokens: 7,
        reasoning_tokens: 12,
        total_tokens: 154,
      },
    });
    // 序号按 sessionId 独立从 1 起：同会话递增、新会话重新从一开始。
    expect(JSON.parse(lines[1]!).call_id).toBe("sess_x#2");
    expect(JSON.parse(lines[1]!).stop_reason).toBe("cancelled");
    expect(JSON.parse(lines[2]!).call_id).toBe("sess_y#1");
  });

  it("写入失败：告警一次并永久禁用（后续 turn 不再尝试、不抛错）", () => {
    const warnings: string[] = [];
    const sidecar = createUsageLogSidecar({
      warn: (message) => warnings.push(message),
      rawEnvValue: join(tmpdir(), `zcode-missing-dir-${Date.now()}`, "nested", "usage.ndjson"),
    });
    expect(() => sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL)).not.toThrow();
    expect(() => sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL)).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(ACP_USAGE_LOG_ENV);
  });

  it("无读端的 FIFO：立即失败、不阻塞、告警一次并禁用", () => {
    const dir = mkdtempSync(join(tmpdir(), "zcode-usage-fifo-"));
    dirs.push(dir);
    const fifo = join(dir, "usage.fifo");
    // 只创建、不打开读端：同步 open(O_WRONLY) 无 O_NONBLOCK 时会永久阻塞。
    execFileSync("mkfifo", [fifo]);
    const warnings: string[] = [];
    const sidecar = createUsageLogSidecar({
      warn: (message) => warnings.push(message),
      rawEnvValue: fifo,
    });
    const startedAt = Date.now();
    expect(() => sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL)).not.toThrow();
    // 关键断言：调用立即返回（阻塞的实现会卡死在本行，由 vitest 超时兜住）。
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(ACP_USAGE_LOG_ENV);
    // 已禁用：第二次不再尝试、不再告警。
    sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL);
    expect(warnings).toHaveLength(1);
  });

  it("/dev/full（写入 ENOSPC）：告警一次并禁用，不抛错", () => {
    const warnings: string[] = [];
    const sidecar = createUsageLogSidecar({
      warn: (message) => warnings.push(message),
      rawEnvValue: "/dev/full",
    });
    expect(() => sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL)).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(ACP_USAGE_LOG_ENV);
  });

  it("warn 自己抛错也不影响 recordTurn（旁路故障不得打断 finalizeTurn）", () => {
    const sidecar = createUsageLogSidecar({
      warn: () => {
        throw new Error("stderr is gone");
      },
      rawEnvValue: "/dev/full",
    });
    expect(() => sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL)).not.toThrow();
    // 告警已发出（计数置位），后续 turn 静默。
    expect(() => sidecar.recordTurn("s1", "end_turn", EMPTY_TURN_USAGE_DETAIL)).not.toThrow();
  });
});

describe("ZCODE_ACP_USAGE_LOG 端到端（connectBridge + fake-app-server）", () => {
  const dirs: string[] = [];
  const tempFile = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "zcode-usage-e2e-"));
    dirs.push(dir);
    return join(dir, "usage.ndjson");
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    delete process.env[ACP_USAGE_LOG_ENV];
  });

  const readLines = (path: string): Array<Record<string, unknown>> =>
    existsSync(path)
      ? readFileSync(path, "utf8")
          .trimEnd()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];

  it("一个 turn → 恰一行，字段符合约定形状（含全量用量明细）", async () => {
    const path = tempFile();
    process.env[ACP_USAGE_LOG_ENV] = path;
    const harness = connectBridge({ scenario: "usage-detail" });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "go");

    const lines = readLines(path);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    // 夹具的 usage 是真实 wire 形状（ModelUsageSummary，cacheReadTokens /
    // cacheWriteTokens）。这里逐字段断言缓存值非零：若实现只认 ZCodeUsage 的
    // cachedInputTokens 命名，cache_read_tokens/cache_write_tokens 会退化成 0
    // 而整条断言依旧通过——必须单独锁住这两个数。
    expect(line).toMatchObject({
      type: "usage",
      id: `${sessionId}#1`,
      call_id: `${sessionId}#1`,
      session_id: sessionId,
      stop_reason: "end_turn",
      usage: {
        input_tokens: 120,
        output_tokens: 34,
        cache_read_tokens: 56,
        cache_write_tokens: 7,
        reasoning_tokens: 12,
        total_tokens: 154,
      },
    });
    const usage = line.usage as Record<string, number>;
    expect(usage.cache_read_tokens).toBe(56);
    expect(usage.cache_write_tokens).toBe(7);
    expect(typeof line.timestamp).toBe("string");
    expect(Number.isNaN(Date.parse(String(line.timestamp)))).toBe(false);
    harness.bridge.dispose();
  });

  it("两个 turn → 两行，call_id 序号为 1、2", async () => {
    const path = tempFile();
    process.env[ACP_USAGE_LOG_ENV] = path;
    const harness = connectBridge({ scenario: "usage-detail" });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "first");
    await harness.prompt(sessionId, "second");

    const lines = readLines(path);
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => line.call_id)).toEqual([`${sessionId}#1`, `${sessionId}#2`]);
    harness.bridge.dispose();
  });

  it("未设置环境变量 → 不创建文件", async () => {
    const path = tempFile();
    delete process.env[ACP_USAGE_LOG_ENV];
    const harness = connectBridge({ scenario: "usage-detail" });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "go");
    expect(existsSync(path)).toBe(false);
    harness.bridge.dispose();
  });

  it("相对路径 → 告警一次且不创建文件", async () => {
    const relative = `usage-relative-${Date.now()}.ndjson`;
    process.env[ACP_USAGE_LOG_ENV] = relative;
    const warnings: string[] = [];
    const harness = connectBridge({ scenario: "usage-detail", onLog: (m) => warnings.push(m) });
    const sessionId = await harness.sessionIdPromise;
    await harness.prompt(sessionId, "go");
    expect(existsSync(join(process.cwd(), relative))).toBe(false);
    expect(warnings.some((message) => message.includes(ACP_USAGE_LOG_ENV))).toBe(true);
    harness.bridge.dispose();
  });

  it("turn.failed → 0 行", async () => {
    const path = tempFile();
    process.env[ACP_USAGE_LOG_ENV] = path;
    const harness = connectBridge({ scenario: "fail" });
    const sessionId = await harness.sessionIdPromise;
    await expect(harness.prompt(sessionId, "go")).rejects.toThrow(/turn failed|model unavailable/u);
    expect(readLines(path)).toHaveLength(0);
    harness.bridge.dispose();
  });

  it("cancelled 的 turn → 一行且 stop_reason 为 cancelled", async () => {
    const path = tempFile();
    process.env[ACP_USAGE_LOG_ENV] = path;
    const harness = connectBridge({ scenario: "cancel-on-stop" });
    const sessionId = await harness.sessionIdPromise;
    const promptPromise = harness.prompt(sessionId, "long task");
    // cancel-on-stop 场景：session/cancel → 桥发 session/stop → 夹具回
    // turn.completed(resultType=cancelled)。取消前让请求先落到 app-server。
    await new Promise((resolve) => setTimeout(resolve, 150));
    await harness.cancel(sessionId);
    const result = await promptPromise;
    expect(result.stopReason).toBe("cancelled");

    const lines = readLines(path);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ stop_reason: "cancelled", session_id: sessionId });
    harness.bridge.dispose();
  });
});
