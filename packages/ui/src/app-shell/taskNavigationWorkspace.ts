import { parseRemoteWorkspaceIdentity } from "@zcode/shared";
import { isBaseWorkspaceHostIdentity } from "@/store/remoteWorkspaceSessionStore.js";

export type TaskNavigationWorkspaceResult =
  | { accepted: true; openedLocalTab: boolean }
  | { accepted: false; reason: "remote_attachment_missing" };

/**
 * Web 直连独立 Server 上，任务的 workspaceIdentity 是否只是 server 的本机身份键。
 *
 * 判定沿用 docs/specs/web-standalone-local-host-semantics.md Q5：identity 的 host 命中
 * `baseWorkspaceHostIds`（由 /api/server-info 下发的初始工作区身份注册）即属于 base 直连宿主。
 * 另外要求 identity 内嵌路径与任务 workspacePath 自洽（与 server 归一钩子同一写法），防止
 * 同 host 下路径不一致的身份被按任务路径补开 tab。桌面端不注册 base host，恒为 false。
 */
export function isLocalServerWorkspaceIdentity(params: {
  workspaceIdentity: string;
  workspacePath: string;
  baseWorkspaceHostIds: readonly string[] | undefined;
}): boolean {
  if (!isBaseWorkspaceHostIdentity(params.workspaceIdentity, params.baseWorkspaceHostIds))
    return false;
  const parsed = parseRemoteWorkspaceIdentity(params.workspaceIdentity);
  return parsed?.kind === "server" && parsed.workspacePath === params.workspacePath;
}

export function ensureTaskNavigationWorkspace(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  activateTabByPath: (workspacePath: string, options?: { workspaceIdentity?: string }) => boolean;
  /**
   * 补开本地 workspace tab。第二参是本次补开应携带的 identity：仅 Web 直连独立 Server 的
   * 本机身份键会走到这里（见下方分支），其余情形与原先一致只按路径补开。
   */
  addLocalWorkspaceTab: (workspacePath: string, workspaceIdentity?: string) => void;
  /**
   * Web 直连独立 Server 注册的 base 直连宿主 id（`useRemoteWorkspaceSessionStore`）。
   * 桌面 / 远控不传：带 identity 且未命中 tab 时维持上游 fail-closed，行为逐字不变。
   */
  baseWorkspaceHostIds?: readonly string[];
}): TaskNavigationWorkspaceResult {
  const workspaceIdentity = params.workspaceIdentity?.trim();
  if (
    params.activateTabByPath(
      params.workspacePath,
      workspaceIdentity ? { workspaceIdentity } : undefined,
    )
  ) {
    return { accepted: true, openedLocalTab: false };
  }

  if (workspaceIdentity) {
    // 远程 workspace 的 identity 只表达隔离身份，不能据此重建 SSH/WSL/Docker
    // attachment。当前窗口没有匹配 tab 时必须 fail-closed，避免创建无法连接的伪远程 tab。
    //
    // 例外（2026-11-23，workspace-identity-unification §7）：Web 直连独立 Server 上
    // `remote:server:<id>:<path>` 只是 server 的本机身份键，不是待重建的远程 attachment。
    // 任务库 identity 全部回填后，刷新/首次打开时只有初始工作区有 tab，其余工作区的任务
    // 全部落入这条 fail-closed（toast「目标项目当前未连接」）。这里按本地 tab 补开，
    // 且必须带上该 identity：会话视图与任务归属都按 identity scope 解析，纯路径 tab 承接不了。
    if (
      !params.baseWorkspaceHostIds ||
      !isLocalServerWorkspaceIdentity({
        workspaceIdentity,
        workspacePath: params.workspacePath,
        baseWorkspaceHostIds: params.baseWorkspaceHostIds,
      })
    ) {
      return { accepted: false, reason: "remote_attachment_missing" };
    }
    params.addLocalWorkspaceTab(params.workspacePath, workspaceIdentity);
    return { accepted: true, openedLocalTab: true };
  }

  // Automations 是跨项目列表，运行历史所属的本地 workspace 可能已经关闭。
  // 只尝试 activate 的话，失败后仍关闭 Automations，最终留在当前项目的旧会话。
  params.addLocalWorkspaceTab(params.workspacePath);
  return { accepted: true, openedLocalTab: true };
}
