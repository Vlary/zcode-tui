// ============================================================
// zcode 权限反向请求 <-> ACP session/request_permission 的选项投影与应答解析
// ============================================================
// 从 index.ts 拆出的纯函数部分（单测可达 + 桥主体行数控制）。

/** app-server 下发的权限选项（zcodePermissionOptionSchema 的宽松读取形状）。 */
export interface ZcodePermissionOptionWire {
  optionId?: string;
  name?: string;
  kind?: string;
  response?: unknown;
}

/** 桥发给 ACP 客户端的选项投影（optionId 精确透传，展示 kind 按闭集映射）。 */
export interface AcpPermissionRequestOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once";
}

/** zcode 权限选项 kind（bootstrap permission-options.ts）到 ACP 闭集的投影。 */
function toAcpPermissionOptionKind(
  kind: string | undefined,
): "allow_once" | "allow_always" | "reject_once" {
  if (kind === "deny") return "reject_once";
  // allow_always（allow_project）保留「记住决定」语义；allow_session/缺省按一次允许
  // 呈现，会话免确认语义由 option.response 原样回传，不在客户端展示层展开。
  if (kind === "allow_always" || kind === "allow_project") return "allow_always";
  return "allow_once";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 建立 optionId→原始 option 的映射并投影为 ACP 客户端选项。
 * optionId 优先读 wire 的 optionId（zcodePermissionOptionSchema 恒有），name 仅作
 * 兼容回退；旧实现只读 option.name 导致 optionId 永远落 "allow"，客户端选定后
 * 无法回选真实应答。
 */
export function buildAcpPermissionOptions(
  options: readonly ZcodePermissionOptionWire[] | undefined,
): { optionById: Map<string, ZcodePermissionOptionWire>; request: AcpPermissionRequestOption[] } {
  const optionById = new Map<string, ZcodePermissionOptionWire>();
  for (const option of options ?? []) {
    const optionId =
      typeof option.optionId === "string" && option.optionId.length > 0
        ? option.optionId
        : option.name;
    if (optionId) optionById.set(optionId, option);
  }
  return {
    optionById,
    request: Array.from(optionById.entries()).map(([optionId, option]) => ({
      optionId,
      name: option.name ?? optionId,
      kind: toAcpPermissionOptionKind(option.kind),
    })),
  };
}

/**
 * 客户端应答（RequestPermissionResponse）→ 回给 app-server 的 result/error。
 * - selected：原样回选 option.response（保留 escalate/modify 的 decision 与
 *   allow_project 的 permissionUpdates；不按字符串猜测 decision）；
 * - cancelled/未知形态：保守 deny（绝不回退 allow）；
 * - optionId 不在下发集合：error -32602（不猜测）。
 */
export function resolveAcpPermissionResponse(
  clientResponse: unknown,
  optionById: Map<string, ZcodePermissionOptionWire>,
):
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; error: { code: number; message: string } } {
  const outcome = isRecord(clientResponse) ? (clientResponse.outcome as unknown) : undefined;
  const selectedOptionId =
    isRecord(outcome) && outcome.outcome === "selected" && typeof outcome.optionId === "string"
      ? outcome.optionId
      : undefined;
  if (!selectedOptionId) {
    return {
      ok: true,
      result: { decision: "deny", reason: "Permission cancelled by the ACP client" },
    };
  }
  const selected = optionById.get(selectedOptionId);
  if (!isRecord(selected?.response)) {
    return {
      ok: false,
      error: {
        code: -32602,
        message: `zcode acp: unknown permission optionId ${selectedOptionId}`,
      },
    };
  }
  return { ok: true, result: selected.response };
}
