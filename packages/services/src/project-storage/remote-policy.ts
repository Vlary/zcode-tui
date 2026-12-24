import { isAbsolute, relative } from "node:path";
import type { VirtualProject } from "#src/project-storage/contract.js";

/**
 * 持库宿主的装配级身份范围：owner 是 standalone server（浏览器直连的独立 Server）时，
 * 所有直连客户端就是持库宿主本体，不套「被远程桌面连」的远端存储限制。
 */
export interface HostOwnerScope {
  standaloneServer?: boolean;
}

/**
 * 判定一次 project 请求是否按「持库宿主本地」执行（不路由远程 Host、不套远端约束）。
 *
 * route() / prepareSession / 远端断言三处共用同一判定，避免同一请求在路由层被视为
 * 本地、在会话准备层又被判为 remoteOwner 的语义割裂（Web 直连新建任务因此被拒）。
 *
 * 安全边界（放行依据只能是装配事实，不能被请求中的 hostId 绕过）：
 * - hostId 缺省或 "local"：客户端显式声明本机语义，任何装配都放行（与 route() 原语义一致）。
 * - hostId === ownerHostId：仅当 owner 以 standalone-server 装配（ownerScope 背书）才放行。
 *   该装配的 owner 非 local 且全部客户端为直连浏览器，持库宿主与请求方是同一主体；
 *   而上游「source-server 被桌面远程连」的桌面控制端连接的是 stdio Host
 *   （stdioServices 不注入 projectStorageHostId，owner 恒为 local），永远不会进入
 *   owner≠local 的装配——因此不存在「桌面侧请求伪装成本地」的绕过面。
 */
export function isLocalHostRequest(
  ownerHostId: string | undefined,
  requestHostId: string | undefined,
  ownerScope?: HostOwnerScope,
): boolean {
  if (!requestHostId || requestHostId === "local") return true;
  if (!ownerHostId || ownerHostId === "local") return false;
  return requestHostId === ownerHostId && ownerScope?.standaloneServer === true;
}

/** 远端限制必须依据持库宿主，不能让请求中的 hostId 或 addMissingRoot 绕过。 */
export function assertRemoteProjectRoots(
  ownerHostId: string | undefined,
  roots: readonly string[],
  previous?: VirtualProject,
  ownerScope?: HostOwnerScope,
): void {
  // standalone server 的 owner 虽是 server 身份（非 "local"），但它就是持库宿主本体：
  // 单 root / root 不可变限制保护的是「控制端把项目挂到被控端」的场景，此处不适用。
  if (!ownerHostId || ownerHostId === "local" || ownerScope?.standaloneServer) return;
  if (roots.length !== 1) throw new Error("project.remote-single-root-required");
  if (previous && (previous.roots.length !== 1 || previous.roots[0]?.rootPath !== roots[0]))
    throw new Error("project.remote-root-immutable");
}

/**
 * 新建、移动和恢复共用约束；固定执行配置也不能给远端会话增加第二个目录。
 * cwd 只能是项目 root，或者该 root 映射到任务受管 worktree 后的路径（docs/git/worktree.md §6.6.1、§3.13）：
 * `<worktreeRoot>/<root 相对源仓库的路径>`。worktree 中的路径由 Host 在预留时写入，这里只核对它确实
 * 位于该任务的 worktree 根内，不接受其他目录。
 */
export function assertRemoteTaskDirectories(
  ownerHostId: string | undefined,
  project: VirtualProject | null | undefined,
  cwd: string,
  additionalDirectories: readonly string[] = [],
  ownerScope?: HostOwnerScope,
  worktreeRoot?: string | null,
): void {
  // 同 assertRemoteProjectRoots：standalone server 持库宿主本体的直连请求不套远端约束，
  // 否则 Web 直连新建任务的首发落库（reserveCreatedTask）会被误判 remote-project-required。
  if (!ownerHostId || ownerHostId === "local" || ownerScope?.standaloneServer) return;
  if (!project) throw new Error("project.remote-project-required");
  assertRemoteProjectRoots(
    ownerHostId,
    project.roots.map((root) => root.rootPath),
    undefined,
    ownerScope,
  );
  if (additionalDirectories.length) throw new Error("project.remote-single-root-required");
  if (project.roots[0]?.rootPath === cwd) return;
  // 与 project-repository 的 worktree 放置校验使用同一判定。
  const relativeCwd = worktreeRoot ? relative(worktreeRoot, cwd) : "..";
  if (!relativeCwd.startsWith("..") && !isAbsolute(relativeCwd)) return;
  throw new Error("project.cwd-not-in-roots");
}
