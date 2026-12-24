/**
 * acp-server 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const acpServerModule = {
  id: "acp-server",
  // fork：端点装配引用 agent service 的类型（账户模型配置同步 / 凭据头解析的注入）。
  requires: ["acp-bridge", "shared", "services"],
  provides: ["acp-server"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
