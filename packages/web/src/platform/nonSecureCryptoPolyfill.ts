/**
 * 非安全上下文（例如局域网 `http://192.168.x.x`）的 crypto 兜底。
 *
 * 浏览器只在 secure context 暴露 `crypto.randomUUID` 与 `crypto.subtle`：
 * - `randomUUID` 是本地唯一 id 的主要来源，缺失时部分交互会直接抛错；
 * - `subtle` 无法用弱实现替代，这里不伪造，调用点自行做能力检测并显式报错。
 *
 * 约束：
 * 1. 原生能力存在时严格 no-op，localhost/HTTPS 行为完全不变；
 * 2. 只在 `getRandomValues` 可用时补 `randomUUID`，保证补出来的是密码学随机，
 *    不会给 OAuth nonce 等安全用途提供弱随机实现；
 * 3. 两者都缺失时不安装弱 randomUUID，本地 id 由 `@zcode/shared` 的
 *    `createLocalId()` 自行降级，安全调用点必须显式失败。
 */

function createRandomUuidFromBytes(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  // RFC 4122 version 4 / variant 10xx。
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function installNonSecureCryptoFallback(): void {
  const runtimeCrypto = globalThis.crypto;
  if (!runtimeCrypto) return;
  if (typeof runtimeCrypto.randomUUID === "function") return;
  if (typeof runtimeCrypto.getRandomValues !== "function") return;

  try {
    Object.defineProperty(runtimeCrypto, "randomUUID", {
      configurable: true,
      enumerable: false,
      writable: true,
      value: createRandomUuidFromBytes,
    });
  } catch {
    // Crypto 对象不可扩展时保持原样；调用点仍可走 createLocalId() 的降级。
  }
}

installNonSecureCryptoFallback();
