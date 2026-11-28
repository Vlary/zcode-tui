import {
  DEFAULT_ZCODE_ENDPOINT_ORIGIN,
  ZCODE_VERSION,
  buildHelpAppConfigUrl,
  createHelpAppConfigReader,
  resolveOptionalZCodeAuthorization,
  resolveHelpAppConfig,
  toZhOrEnLocale,
  type Locale,
  type ZCodeJwtTokenResolver,
} from "@zcode/shared";
import { BrowserOAuthCredentialRepo } from "#src/auth/browserOAuthCredentialRepo.js";
import localDefaultAppConfig from "../../../config/default.json" with { type: "json" };

interface ResolveWebCommunityUrlOptions {
  fetchImpl?: typeof fetch;
  localConfig?: unknown;
  endpointOrigin?: string;
  resolveZcodeJwtToken?: ZCodeJwtTokenResolver;
}

/** 本机 server 的同源转发路由（packages/server/src/http.ts 的 GET /api/client-configs）。 */
const SAME_ORIGIN_CLIENT_CONFIG_PATH = "/api/client-configs";

const readHelpConfig = createHelpAppConfigReader({
  fetchImpl: (input, init) => fetch(input, init),
});

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/**
 * 只有「局域网明文 HTTP 页面」需要改走同源代理：浏览器直连官方域是跨源简单请求，
 * 官方 API 不回 ACAO 时会被 CORS 拦。localhost 与 HTTPS 保持原直连路径与其回退语义不变。
 */
function shouldPreferSameOriginProxy(): boolean {
  const location = typeof window === "undefined" ? undefined : window.location;
  if (!location) return false;
  return location.protocol === "http:" && !isLoopbackHostname(location.hostname);
}

function buildSameOriginHelpConfigUrl(version: string): string | undefined {
  const origin = typeof window === "undefined" ? undefined : window.location.origin;
  if (!origin) return undefined;
  const url = new URL(SAME_ORIGIN_CLIENT_CONFIG_PATH, origin);
  url.searchParams.set("app_version", version);
  return url.toString();
}

async function readFirstAvailable(readers: Array<() => Promise<unknown>>): Promise<unknown> {
  for (const read of readers) {
    try {
      return await read();
    } catch {
      // 远端不可用时继续尝试下一通道；全部失败后由调用方回退内置配置。
    }
  }
  return undefined;
}

export async function resolveWebHelpConfig(options: ResolveWebCommunityUrlOptions = {}) {
  const env = import.meta.env;
  const endpoint =
    options.endpointOrigin ??
    (env?.VITE_ZCODE_BASE_URL?.trim() ||
      env?.VITE_ZCODE_ENDPOINT_ORIGIN?.trim() ||
      DEFAULT_ZCODE_ENDPOINT_ORIGIN);
  // 服务端拒绝 platform=web；浏览器省略可选平台参数，避免伪装桌面系统。
  const directUrl = buildHelpAppConfigUrl(endpoint, ZCODE_VERSION);
  const reader = options.fetchImpl
    ? createHelpAppConfigReader({ fetchImpl: options.fetchImpl })
    : readHelpConfig;
  // 可选配置读取不能顺带清理过期或残缺的登录态；恢复/登出仍由原认证入口处理。
  const authorization = await resolveOptionalZCodeAuthorization(
    options.resolveZcodeJwtToken ?? (() => new BrowserOAuthCredentialRepo().loadZCodeJwtToken()),
  );
  const readDirect = () =>
    reader(directUrl, authorization ? { Authorization: authorization } : undefined);

  const proxyUrl = buildSameOriginHelpConfigUrl(ZCODE_VERSION);
  let remote: unknown;
  if (proxyUrl && shouldPreferSameOriginProxy()) {
    // 局域网明文 HTTP：先走本机 server 的同源代理，代理不可用时再回退到原有直连路径。
    remote = await readFirstAvailable([() => reader(proxyUrl), readDirect]);
  } else {
    // localhost / HTTPS / 非浏览器环境维持原行为：只走直连，失败即回退内置配置。
    remote = await readFirstAvailable([readDirect]);
  }
  return resolveHelpAppConfig(remote, options.localConfig ?? localDefaultAppConfig);
}

export async function resolveWebCommunityUrl(
  locale: Locale,
  options: ResolveWebCommunityUrlOptions = {},
): Promise<string | undefined> {
  // 社区链接只配置中英；非中文界面语言走英文链接。
  return (await resolveWebHelpConfig(options)).community_urls?.[toZhOrEnLocale(locale)];
}
