import {
  zCloseSessionResponse,
  zCreateElicitationRequest,
  zDeleteSessionResponse,
  zForkSessionResponse,
  zInitializeResponse,
  zListSessionsResponse,
  zLoadSessionResponse,
  zNewSessionResponse,
  zPromptResponse,
  zRequestPermissionRequest,
  zResumeSessionResponse,
  zSessionNotification,
  zSetSessionConfigOptionResponse,
  zSetSessionModeResponse,
  zSessionUpdate,
} from "../../../../../../node_modules/@agentclientprotocol/sdk/dist/schema/zod.gen.js";

// ============================================================
// ACP 桥「出站形状契约」旁路录制器
// ============================================================
// 桥 → 客户端方向的每一帧都过一遍 SDK 自带的 zod schema（dist/schema/
// zod.gen.js），把形状违例收集起来而不是让流失败。装法是接在 NDJSON 字节流上
// 的 TransformStream 旁路：按行切分、JSON.parse 观测一份，原字节原样转发。
//
// 两个事实决定了实现形态：
// 1) SDK 的 schema 是宽容的（.catch(fallback) 吞非法项、strip 未知键），所以
//    parse 成功只是及格线；另做一层「顶层键集白名单」捕捉多余的键（SDK 会静默
//    strip，客户端不报错，但形状已偏离契约）。
// 2) 响应帧（{ id, result }）不带方法名：客户端 → 桥方向同样旁路录制，先建
//    id → method 表，再选择对应的 zXxxResponse 校验 result。

export type WireDirection = "outbound" | "inbound";
export type WireFrameKind = "notification" | "request" | "response" | "error";

export interface WireShapeViolation {
  /** 违例类别：schema = parse 失败；extraKeys = 顶层多余键。 */
  category: "schema" | "extraKeys";
  /** 帧的方向：outbound = 桥 → 客户端，inbound = 客户端 → 桥。 */
  direction: WireDirection;
  /** JSON-RPC 帧种类。 */
  frame: WireFrameKind;
  /** 方法名（响应帧取 id → method 表里的那一项，查不到记 "<unknown>"）。 */
  method: string;
  /** session/update 通知的 sessionUpdate 种类（其它帧为 undefined）。 */
  kind?: string;
  /** 覆盖矩阵键：方法名，或 `方法:kind` / `方法:error`。 */
  key: string;
  /** 违例说明：zod issues（`path: message`）或非 JSON 行提示。 */
  issues: string[];
  /** extraKeys 违例时多出来的键。 */
  extraKeys?: string[];
  /** 原始帧 JSON，截断到 500 字符。 */
  raw: string;
}

export interface WireShapeUnverified {
  direction: WireDirection;
  frame: WireFrameKind;
  method: string;
  kind?: string;
  key: string;
  /** 为什么没校验：无 schema 可校验 / 找不到对应方法 / 键集层处理不了。 */
  reason: string;
  raw: string;
}

export interface WireShapeStats {
  violations: WireShapeViolation[];
  unverified: WireShapeUnverified[];
  /** 实际跑过 schema parse 的帧数（桥 → 客户端方向）。 */
  checkedCount: number;
  /** 覆盖统计：覆盖矩阵键 → 通过 schema 校验的次数。 */
  coverage: Map<string, number>;
  /** 错误响应统计：`错误码 方法名` → 次数。 */
  errorResponses: Map<string, number>;
  /** 键集白名单层实际生效过的 schema 名（报告里说明覆盖范围用）。 */
  keySetCheckedSchemas: Set<string>;
}

/** zod v4 schema 的最小结构（跨测试注入 / zod.gen.js 共用）。 */
export interface ZodLike {
  safeParse(
    value: unknown,
  ): { success: true; data: unknown } | { success: false; error: { issues: unknown[] } };
  _zod?: { def?: unknown };
}

interface SchemaEntry {
  schema: ZodLike;
  name: string;
}

/** 桥 → 客户端方向的通知：Method → schema。没有导出 schema 的方法不进表。 */
const NOTIFICATION_SCHEMAS: Record<string, SchemaEntry> = {
  "session/update": {
    schema: zSessionNotification as unknown as ZodLike,
    name: "zSessionNotification",
  },
};

/** 桥 → 客户端方向的请求：Method → schema。 */
const REQUEST_SCHEMAS: Record<string, SchemaEntry> = {
  "session/request_permission": {
    schema: zRequestPermissionRequest as unknown as ZodLike,
    name: "zRequestPermissionRequest",
  },
  "elicitation/create": {
    schema: zCreateElicitationRequest as unknown as ZodLike,
    name: "zCreateElicitationRequest",
  },
};

/** 桥注册的 ACP 方法 → 响应 schema（响应帧经 id → method 表回查后用它校验）。 */
const RESPONSE_SCHEMAS: Record<string, SchemaEntry> = {
  initialize: { schema: zInitializeResponse as unknown as ZodLike, name: "zInitializeResponse" },
  "session/new": {
    schema: zNewSessionResponse as unknown as ZodLike,
    name: "zNewSessionResponse",
  },
  "session/load": {
    schema: zLoadSessionResponse as unknown as ZodLike,
    name: "zLoadSessionResponse",
  },
  "session/resume": {
    schema: zResumeSessionResponse as unknown as ZodLike,
    name: "zResumeSessionResponse",
  },
  "session/prompt": { schema: zPromptResponse as unknown as ZodLike, name: "zPromptResponse" },
  "session/set_mode": {
    schema: zSetSessionModeResponse as unknown as ZodLike,
    name: "zSetSessionModeResponse",
  },
  "session/set_config_option": {
    schema: zSetSessionConfigOptionResponse as unknown as ZodLike,
    name: "zSetSessionConfigOptionResponse",
  },
  "session/list": {
    schema: zListSessionsResponse as unknown as ZodLike,
    name: "zListSessionsResponse",
  },
  "session/fork": {
    schema: zForkSessionResponse as unknown as ZodLike,
    name: "zForkSessionResponse",
  },
  "session/delete": {
    schema: zDeleteSessionResponse as unknown as ZodLike,
    name: "zDeleteSessionResponse",
  },
  "session/close": {
    schema: zCloseSessionResponse as unknown as ZodLike,
    name: "zCloseSessionResponse",
  },
};

const RAW_LIMIT = 500;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function truncateRaw(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > RAW_LIMIT ? `${text.slice(0, RAW_LIMIT)}…` : text;
}

/** zod issue 的 path 与 message 拼成一行（根级 issue 只有 message）。 */
function formatIssue(issue: unknown): string {
  const record = asRecord(issue);
  const path = Array.isArray(record?.path) ? record.path.join(".") : "";
  const message = typeof record?.message === "string" ? record.message : "invalid";
  return path ? `${path}: ${message}` : message;
}

function defOf(schema: unknown): Record<string, unknown> | undefined {
  return asRecord(asRecord(schema)?._zod?.def);
}

function objectKeysOf(schema: unknown): string[] | undefined {
  const def = defOf(schema);
  if (def?.type !== "object") return undefined;
  const shape = typeof def.shape === "function" ? (def.shape as () => unknown)() : def.shape;
  const record = asRecord(shape);
  return record ? Object.keys(record) : undefined;
}

/**
 * 取 schema 可接受的「顶层键集」——只对 object 与「object 的 intersection」可解；
 * 包装层（optional / nullable / default / catch / readonly）逐层剥开；union 需要
 * 调用方先按判别字段选中分支。解不了就返回 undefined（调用方跳过这层，不硬凑）。
 */
export function objectKeySet(schema: unknown): string[] | undefined {
  const def = defOf(schema);
  if (!def) return undefined;
  if (def.type === "object") return objectKeysOf(schema);
  if (def.type === "intersection") {
    const left = objectKeySet(def.left);
    const right = objectKeySet(def.right);
    if (!left || !right) return undefined;
    return [...left, ...right.filter((key) => !left.includes(key))];
  }
  if (
    def.type === "optional" ||
    def.type === "nullable" ||
    def.type === "default" ||
    def.type === "prefault" ||
    def.type === "catch" ||
    def.type === "readonly"
  ) {
    return objectKeySet(def.innerType);
  }
  return undefined;
}

/**
 * session/update 的键集：zSessionUpdate 是「载荷.and({ sessionUpdate: 字面量 })」的
 * union，按帧里的 sessionUpdate 选分支后再取键集（选不中 / 分支不可解返回 undefined）。
 */
function sessionUpdateKeySet(kind: string): string[] | undefined {
  const def = defOf(zSessionUpdate);
  if (def?.type !== "union" || !Array.isArray(def.options)) return undefined;
  for (const option of def.options) {
    const keys = objectKeySet(option);
    if (!keys) continue;
    const optionDef = defOf(option);
    const tagObject = optionDef?.type === "intersection" ? optionDef.right : option;
    const tagKeys = objectKeysOf(tagObject);
    if (!tagKeys?.includes("sessionUpdate")) continue;
    // z.literal 的合法值集合在 internals 上（core/schemas.d.ts `values`），不在 def。
    const tagShape = asRecord(
      typeof defOf(tagObject)?.shape === "function"
        ? (defOf(tagObject)!.shape as () => unknown)()
        : defOf(tagObject)?.shape,
    );
    const tagSchema = tagShape?.sessionUpdate as { _zod?: { values?: unknown } } | undefined;
    const values = tagSchema?._zod?.values;
    if (values instanceof Set && values.has(kind)) return keys;
  }
  return undefined;
}

/** 帧里的 sessionUpdate 种类（不是 session/update 时返回 undefined）。 */
function updateKindOf(method: string, params: unknown): string | undefined {
  if (method !== "session/update") return undefined;
  const inner = asRecord(asRecord(params)?.update)?.sessionUpdate;
  return typeof inner === "string" ? inner : undefined;
}

export interface WireShapeRecorder {
  stats(): WireShapeStats;
  /** 桥 → 客户端方向的旁路（readable 交给下一跳；字节原样）。 */
  outboundTap(): TransformStream<Uint8Array, Uint8Array>;
  /** 客户端 → 桥方向的旁路（只用来建 id → method 表）。 */
  inboundTap(): TransformStream<Uint8Array, Uint8Array>;
  /** 直接喂一帧（自证用例用）：按方向与帧形状记录违例。 */
  observe(direction: WireDirection, frame: unknown): void;
  /** 覆盖矩阵键集（断言用）。 */
  coverageKeys(): string[];
  /** 该覆盖键是否被校验通过过。 */
  covered(key: string): boolean;
}

export function createWireShapeRecorder(): WireShapeRecorder {
  const violations: WireShapeViolation[] = [];
  const unverified: WireShapeUnverified[] = [];
  const coverage = new Map<string, number>();
  const errorResponses = new Map<string, number>();
  const keySetCheckedSchemas = new Set<string>();
  /** 客户端 → 桥方向：id → method（出站响应帧回查方法用）。 */
  const requestMethods = new Map<string, string>();
  let checkedCount = 0;

  const bump = (key: string): void => {
    coverage.set(key, (coverage.get(key) ?? 0) + 1);
  };

  type Base = Pick<WireShapeViolation, "direction" | "frame" | "method" | "key" | "kind">;

  const addViolation = (
    base: Base,
    frame: unknown,
    detail: Pick<WireShapeViolation, "category" | "issues"> & { extraKeys?: string[] },
  ): void => {
    violations.push({ ...base, ...detail, raw: truncateRaw(frame) });
  };

  const addUnverified = (base: Base, frame: unknown, reason: string): void => {
    unverified.push({ ...base, reason, raw: truncateRaw(frame) });
  };

  /**
   * 校验一个 params / result：先跑 schema parse，再做键集白名单（顶层；session/update
   * 额外校验 update 体）。`_meta` 是 JSON-RPC 扩展位，任何层级都允许。返回 true 表示
   * 这一帧通过（计入覆盖）。
   */
  const checkValue = (
    entry: SchemaEntry,
    value: unknown,
    base: Base,
    frame: unknown,
    nested?: { value: unknown; keys: string[] | undefined; schemaName: string },
  ): boolean => {
    const parsed = entry.schema.safeParse(value);
    if (!parsed.success) {
      addViolation(base, frame, {
        category: "schema",
        issues: parsed.error.issues.map(formatIssue),
      });
      return false;
    }
    const shapeKeys = objectKeySet(entry.schema);
    if (!shapeKeys) return true; // union / 非 object：键集层解不了，跳过。
    keySetCheckedSchemas.add(entry.name);
    let ok = true;
    const record = asRecord(value);
    if (record) {
      const extraKeys = Object.keys(record).filter(
        (key) => key !== "_meta" && !shapeKeys.includes(key),
      );
      if (extraKeys.length > 0) {
        addViolation(base, frame, { category: "extraKeys", issues: [], extraKeys });
        ok = false;
      }
    }
    if (nested && nested.keys) {
      keySetCheckedSchemas.add(nested.schemaName);
      const nestedRecord = asRecord(nested.value);
      if (nestedRecord) {
        const extraKeys = Object.keys(nestedRecord)
          .filter((key) => key !== "_meta" && !nested.keys!.includes(key))
          .map((key) => `update.${key}`);
        if (extraKeys.length > 0) {
          addViolation(base, frame, { category: "extraKeys", issues: [], extraKeys });
          ok = false;
        }
      }
    }
    return ok;
  };

  const observe = (direction: WireDirection, frame: unknown): void => {
    const record = asRecord(frame);
    if (!record) return; // 非对象帧（批次等）不在本契约范围：SDK 也不发批次。
    const method = typeof record.method === "string" ? record.method : undefined;
    const idText =
      typeof record.id === "string" || typeof record.id === "number"
        ? String(record.id)
        : undefined;
    const hasResult = Object.hasOwn(record, "result");
    const hasError = Object.hasOwn(record, "error");

    // 客户端 → 桥：只维护 id → method 表（入站形状由其它测试负责）。
    if (direction === "inbound") {
      if (method !== undefined && idText !== undefined) requestMethods.set(idText, method);
      return;
    }

    // 桥 → 客户端：错误响应 { id, error }。
    if (method === undefined && hasError) {
      const requestMethod =
        idText !== undefined ? (requestMethods.get(idText) ?? "<unknown>") : "<unknown>";
      const base: Base = {
        direction,
        frame: "error",
        method: requestMethod,
        key: `${requestMethod}:error`,
      };
      const error = asRecord(record.error);
      const issues: string[] = [];
      if (typeof error?.code !== "number" || !Number.isFinite(error.code)) {
        issues.push(`error.code is not a finite number (${truncateRaw(error?.code)})`);
      }
      if (typeof error?.message !== "string") {
        issues.push(`error.message is not a string (${truncateRaw(error?.message)})`);
      }
      if (issues.length > 0) {
        addViolation(base, frame, { category: "schema", issues });
        return;
      }
      const key = `${String(error?.code)} ${requestMethod}`;
      errorResponses.set(key, (errorResponses.get(key) ?? 0) + 1);
      bump(base.key);
      return;
    }

    // 桥 → 客户端：响应 { id, result }。
    if (method === undefined && hasResult) {
      const requestMethod =
        idText !== undefined ? (requestMethods.get(idText) ?? "<unknown>") : "<unknown>";
      const base: Base = {
        direction,
        frame: "response",
        method: requestMethod,
        key: requestMethod,
      };
      const entry = RESPONSE_SCHEMAS[requestMethod];
      if (!entry) {
        addUnverified(base, frame, `no response schema for ${requestMethod}`);
        return;
      }
      checkedCount += 1;
      if (checkValue(entry, record.result, base, frame)) bump(base.key);
      return;
    }

    if (method === undefined) {
      addUnverified(
        { direction, frame: "notification", method: "<unknown>", key: "<unknown>" },
        frame,
        "frame has neither method nor result/error",
      );
      return;
    }

    const kind = updateKindOf(method, record.params);
    const base: Base = {
      direction,
      frame: idText !== undefined ? "request" : "notification",
      method,
      key: kind ? `${method}:${kind}` : method,
      ...(kind !== undefined ? { kind } : {}),
    };

    // 桥 → 客户端：请求 { id, method, params }。
    if (idText !== undefined) {
      const entry = REQUEST_SCHEMAS[method];
      if (!entry) {
        addUnverified(base, frame, `no request schema for ${method}`);
        return;
      }
      checkedCount += 1;
      if (checkValue(entry, record.params, base, frame)) bump(base.key);
      return;
    }

    // 桥 → 客户端：通知 { method, params }。
    const entry = NOTIFICATION_SCHEMAS[method];
    if (!entry) {
      addUnverified(base, frame, `no notification schema for ${method}`);
      return;
    }
    checkedCount += 1;
    // session/update 的 update 体单独再过一遍键集（union 分支按 sessionUpdate 选中）。
    const nested =
      method === "session/update" && kind !== undefined
        ? {
            value: asRecord(record.params)?.update,
            keys: sessionUpdateKeySet(kind),
            schemaName: `zSessionUpdate(${kind})`,
          }
        : undefined;
    if (checkValue(entry, record.params, base, frame, nested)) bump(base.key);
  };

  /** NDJSON 旁路：按行切、观测一份、原字节转发。 */
  const tap = (direction: WireDirection): TransformStream<Uint8Array, Uint8Array> => {
    const decoder = new TextDecoder();
    let pending = "";
    const consumeLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // 桥或客户端都不应写出非 JSON 行：记成违例（不是「无 schema 可校验」）。
        violations.push({
          category: "schema",
          direction,
          frame: "notification",
          method: "<unparsable>",
          key: "<unparsable>",
          issues: ["line is not valid JSON"],
          raw: trimmed.length > RAW_LIMIT ? `${trimmed.slice(0, RAW_LIMIT)}…` : trimmed,
        });
        return;
      }
      observe(direction, parsed);
    };
    return new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk); // 先转发：观测绝不改变流里的字节。
        pending += decoder.decode(chunk, { stream: true });
        let newline = pending.indexOf("\n");
        while (newline >= 0) {
          consumeLine(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          newline = pending.indexOf("\n");
        }
      },
      flush() {
        pending += decoder.decode();
        if (pending) consumeLine(pending);
        pending = "";
      },
    });
  };

  return {
    stats: () => ({
      violations: [...violations],
      unverified: [...unverified],
      checkedCount,
      coverage: new Map(coverage),
      errorResponses: new Map(errorResponses),
      keySetCheckedSchemas: new Set(keySetCheckedSchemas),
    }),
    outboundTap: () => tap("outbound"),
    inboundTap: () => tap("inbound"),
    observe,
    coverageKeys: () => [...coverage.keys()].sort(),
    covered: (key: string) => (coverage.get(key) ?? 0) > 0,
  };
}

/** 把违例列表格式化成断言信息（测试失败时完整打印）。 */
export function formatViolations(violations: WireShapeViolation[]): string {
  return violations
    .map((violation, index) => {
      const kindText = violation.kind ? ` kind=${violation.kind}` : "";
      const extra = violation.extraKeys ? ` extraKeys=${violation.extraKeys.join(",")}` : "";
      return [
        `#${index + 1} [${violation.category}] ${violation.direction}/${violation.frame} ${violation.method}${kindText}${extra}`,
        ...violation.issues.map((issue) => `    issue: ${issue}`),
        `    raw: ${violation.raw}`,
      ].join("\n");
    })
    .join("\n");
}
