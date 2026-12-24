import { createOpenInEditorRemoteTarget } from "@zcode/shared";
import { useMemo } from "react";
import {
  isBaseWorkspaceHostIdentity,
  useRemoteWorkspaceSessionStore,
} from "@/store/remoteWorkspaceSessionStore.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab, type WindowTabState, type WorkspaceTabState } from "@/store/tabStore.js";

export interface WorkspaceOpenInEditorScope {
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}

export function resolveWorkspaceOpenInEditorTarget(
  tabs: readonly WindowTabState[],
  scope: WorkspaceOpenInEditorScope,
  baseWorkspaceHostIds?: readonly string[],
) {
  if (!scope.workspacePath) {
    return { isRemoteWorkspace: false, remoteTarget: undefined };
  }

  const requestedIdentity = scope.workspaceIdentity?.trim() || undefined;
  const requestedRemoteSessionId = scope.workspaceRemoteSessionId?.trim() || undefined;
  const workspaceKey = requestedIdentity || scope.workspacePath;
  const matches = tabs.filter((tab): tab is WorkspaceTabState => {
    if (!isWorkspaceTab(tab) || tab.workspacePath !== scope.workspacePath) {
      return false;
    }

    const tabWorkspaceKey = tab.workspaceIdentity?.trim() || tab.workspacePath;
    const tabRemoteSessionId = tab.remoteSessionId?.trim() || undefined;
    return (
      (!requestedIdentity || tabWorkspaceKey === workspaceKey) &&
      (!requestedRemoteSessionId || tabRemoteSessionId === requestedRemoteSessionId)
    );
  });
  // 修复原因：远程文件动作以前只携带 Linux path，renderer 无法判断它属于哪个 SSH/WSL 目标；
  // identity/session 已提供时精确匹配，旧调用仅在工作区匹配唯一时提取既有脱敏目标。
  const matchedTab = matches.length === 1 ? matches[0] : undefined;
  // Web 直连独立 Server 的 identity 是持库宿主自己的本机身份键（remote:server:<id>:<path>），
  // 不是待连接的远程 attachment；命中 base host 时不判为远程 workspace。
  const hasRemoteMatch = matches.some(
    (tab) =>
      Boolean(tab.remoteSessionId || tab.remoteTarget) ||
      Boolean(
        tab.workspaceIdentity &&
          !isBaseWorkspaceHostIdentity(tab.workspaceIdentity, baseWorkspaceHostIds),
      ),
  );
  const remoteTarget = matchedTab?.remoteTarget;
  return {
    isRemoteWorkspace: hasRemoteMatch,
    remoteTarget: remoteTarget ? createOpenInEditorRemoteTarget(remoteTarget) : undefined,
  };
}

export function useWorkspaceOpenInEditorTarget(scope: WorkspaceOpenInEditorScope) {
  const tabs = useOptionalTabStore((state) => state.tabs);
  const baseWorkspaceHostIds = useRemoteWorkspaceSessionStore(
    (state) => state.baseWorkspaceHostIds,
  );

  return useMemo(
    () => resolveWorkspaceOpenInEditorTarget(tabs, scope, baseWorkspaceHostIds),
    [
      baseWorkspaceHostIds,
      scope.workspaceIdentity,
      scope.workspacePath,
      scope.workspaceRemoteSessionId,
      tabs,
    ],
  );
}
