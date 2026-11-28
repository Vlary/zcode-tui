/** 页面只需要稳定标识，不能把包含工作区路径与会话身份的内部键直接下发。 */
export async function pluginUiStateKey(surfaceKey: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    // 非安全上下文没有 WebCrypto subtle：稳定摘要无法替代，显式失败由调用方置 error。
    throw new Error("fault.pluginUi.stateKeyUnavailable");
  }
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(surfaceKey));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
