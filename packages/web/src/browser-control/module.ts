/**
 * browser-control-web 模块清单（architecture-governance managed 模块）。
 * 层：ui。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const browserControlWebModule = {
  id: "browser-control-web",
  // requires 补 shared（BrowserCommand/BrowserCommandResult 契约）与 ui（Button/useZCodeIntl
  // 等展示原语）：面板宿主从只读监视升级为 Side Pane 内容后需要这两层依赖。
  requires: ["shared", "ui"],
  provides: ["browser-control-web"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
