/**
 * Agent Harness 管理面的访问判定（阶段 2b-3，纯函数、无 IO）。
 *
 * 为什么需要：harness 配置文件等同于任意命令执行凭据——配置的 command 会以 server
 * 进程身份、带着配置的 env 被 spawn；因此增删改与测试连接接口不能沿用「无 token
 * 部署下完全开放」的模型。判定规则（定死，按序短路）：
 * 1) server 配置了 auth token → allowed（via "token"）：全局中间件已对全部 /api/*
 *    校验过 token（http.ts 的 authToken 中间件），请求能走到管理接口即已通过校验；
 * 2) 未配 token 时请求来自 loopback → allowed（via "loopback"）：本机用户对 server
 *    进程已有同等权限（可改其 env、可读其配置文件），管理接口不构成额外提权；
 * 3) 显式 opt-in（allowLan，env ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN=1/true/on/yes）
 *    → allowed（via "lan"）：部署者明知无 token 仍开放局域网管理的自担风险开关；
 * 4) 其余 → needs-token：写接口回 403，提示配置访问令牌 / 从本机访问 / 显式 opt-in。
 *
 * 放行依据（via）供 http 层叠加第二道门禁（复审 N2）：仅凭「loopback」放行的写请求
 * 还要求 Host 头指向本机名（isLoopbackHostHeader）——c.req.url 由 Host 头派生，攻击
 * 者伪造 Host 后 Origin/Sec-Fetch 门禁与 loopback 判定都会被绕过（DNS rebinding /
 * 恶意页面以同域 Origin 直 POST）。有 token 或 allowLan 放行时不做 Host 限制（那两
 * 种情况下访问者本已被授权）。
 *
 * "loopback-only" 本阶段不产生（保留给「显式只允许本机」的扩展）。
 *
 * 反向代理注意（本阶段定死不处理）：server 前有代理时拿到的 remoteAddress 是代理
 * 地址（常见恰为 loopback），经代理的请求会被当本机请求放行。不信任 X-Forwarded-For
 * （客户端可任意伪造，把可伪造的请求头用于安全判定本身就是一个漏洞）；要安全地经
 * 代理管理，请给 server 配 auth token（规则 1 优先且与来源地址无关）。
 *
 * 部署事实（复审 N5）：容器端口映射部署（-p 宿主:容器）下，宿主经 127.0.0.1 访问，
 * 容器内 server 看到的来源是网桥网关地址（非 loopback）——「从本机访问」这条出路在
 * 这类部署里不可达，needs-token 文案如实说明（HARNESS_MANAGE_NEEDS_TOKEN_MESSAGE），
 * GET 响应的 sourceKind 供 UI 解释为什么被拒。
 */

/** 单次放行的依据（access = "allowed" 时必有）。 */
export type HarnessManageAccessVia = "token" | "loopback" | "lan";

/**
 * 管理面访问判定结果。access 是对外 manage 字段的取值（"allowed" | "needs-token"，
 * UI 契约不变）；via 是放行依据，仅供 http 层叠加 Host 白名单等内部判定。
 */
export interface HarnessManageAccessResult {
  access: "allowed" | "needs-token";
  via?: HarnessManageAccessVia;
}

/** allowLan 的 opt-in env（entry-http 读取后以布尔注入，本模块只做值解析）。 */
export const HARNESS_MANAGE_ALLOW_LAN_ENV = "ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN";

/**
 * loopback 集合：IPv4 本机、IPv6 本机、IPv4-mapped IPv6 本机。Node 在 IPv6 监听上
 * 收到的 IPv4 连接 remoteAddress 是 ::ffff:x.x.x.x 形式，因此第三项必须显式列出。
 */
const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** 地址字符串是否为 loopback（undefined/空串——unix socket 等拿不到地址的形态——视为非 loopback）。 */
export function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  return LOOPBACK_ADDRESSES.has(address.trim());
}

/**
 * Host 头白名单（复审 N2，仅用于「凭 loopback 放行」的写请求）：Host 头的**主机名
 * 部分**必须是 localhost / 127.0.0.1 / [::1] / ::1（端口任意；大小写不敏感）。Host
 * 缺失或主机名是其它值（如攻击者控制的域名）→ false。解析规则：方括号形态取到 ]
 * 为止；多个冒号视为裸 IPv6（无端口）；否则最后一个冒号后是端口。
 */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined) return false;
  const value = host.trim().toLowerCase();
  if (value === "") return false;
  let hostname: string;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return false;
    hostname = value.slice(0, end + 1); // 保留方括号：[::1]
  } else if ((value.match(/:/g)?.length ?? 0) > 1) {
    hostname = value; // 裸 IPv6（如 ::1）没有端口段。
  } else {
    const colon = value.lastIndexOf(":");
    hostname = colon === -1 ? value : value.slice(0, colon);
  }
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

/** 请求来源归类（GET /api/agent-harness 的 sourceKind；UI 解释为什么被拒）。 */
export type HarnessRequestSourceKind = "loopback" | "remote" | "unknown";

/** remoteAddress → sourceKind：拿不到地址（unix socket 等）归 unknown。 */
export function classifyRequestSource(address: string | undefined): HarnessRequestSourceKind {
  if (address === undefined) return "unknown";
  return isLoopbackRemoteAddress(address) ? "loopback" : "remote";
}

/** allowLan 的 env 值解析：1 / true / on / yes（大小写不敏感、容忍首尾空白）为开。 */
export function parseHarnessManageAllowLan(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}

export interface HarnessManageAccessInput {
  /** server 是否配置了 auth token（配了则全局中间件已校验，到这里即已通过）。 */
  hasAuthToken: boolean;
  /** 请求方地址（remoteAddress；拿不到——unix socket 等——按非 loopback 处理）。 */
  remoteAddress: string | undefined;
  /** env ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN=1 的显式 opt-in。 */
  allowLan: boolean;
}

/** 管理面访问判定（写接口的门禁；读接口不需要通过判定，但响应里要带 manage 字段）。 */
export function resolveHarnessManageAccess(
  input: HarnessManageAccessInput,
): HarnessManageAccessResult {
  if (input.hasAuthToken) return { access: "allowed", via: "token" };
  if (isLoopbackRemoteAddress(input.remoteAddress)) return { access: "allowed", via: "loopback" };
  if (input.allowLan) return { access: "allowed", via: "lan" };
  return { access: "needs-token" };
}

/**
 * 403 响应的固定文案（needs-token 时向调用方说明全部出路；复审 N5 如实说明：
 * 「从本机访问」在容器端口映射部署下不可达——宿主经 127.0.0.1 访问，容器内看到的是
 * 网桥网关地址，会被判定为远程）。
 */
export const HARNESS_MANAGE_NEEDS_TOKEN_MESSAGE =
  "请求来自非本机地址（容器端口映射部署下，从宿主访问也会被视为远程）；" +
  "请给 server 配置访问令牌（环境变量 ZCODE_SERVER_AUTH_TOKEN），或设置 " +
  "ZCODE_AGENT_HARNESS_MANAGE_ALLOW_LAN=1 明确允许局域网内任何人管理 harness" +
  "（注意：harness 配置等同于以 server 进程身份执行任意命令）";
