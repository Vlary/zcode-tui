import { EyeIcon } from "lucide-react";
import { WorkspaceEditorButtonGroup } from "@/WorkspaceEditorButtonGroup.js";
import { WorkspaceSidePaneToggleButton } from "@/WorkspaceSidePaneToggleButton.js";
import { WorkspaceTerminalToggleButton } from "@/WorkspaceTerminalToggleButton.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { WINDOWS_CAPTION_CONTROL_CLASS } from "@/windowCaptionControls.js";
import type { WorkspaceHeaderActionSectionProps } from "@/WorkspaceHeaderSections/shared.js";
import { WorkspaceHelpMenuButton } from "@/WorkspaceHelpMenuButton.js";
import { ConversationShareMenu } from "@/ConversationShareMenu.js";
import { DesktopWindowControls } from "@/DesktopWindowControls.js";

export type { WorkspaceHeaderActionSectionProps } from "@/WorkspaceHeaderSections/shared.js";

/**
 * 会话头部「Agent 浏览器」直达按钮（docs spec 第六轮修复 B1/B3）。
 *
 * Web（standalone server）壳专用：三件套 props 齐备才渲染；点击 toggle Web Agent
 * 浏览器控制面板——未激活时打开并激活，已激活时收起，active 态高亮，对齐终端按钮的
 * 交互模式。桌面 Electron webview 浏览器面板（browser tab）不使用本按钮。
 * 组件内联在本文件（architecture policy：packages/ui/src 根目录不收新文件）。
 */
function WorkspaceWebBrowserControlToggleButton({
  active,
  onToggle,
  useWindowsCaptionSpacing = false,
}: {
  active: boolean;
  onToggle: () => void;
  useWindowsCaptionSpacing?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const label = intl.formatMessage({ id: "webBrowserControl.toggle" });

  return (
    <ControlHintTooltip title={label} side="bottom">
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        aria-label={label}
        aria-pressed={active}
        className={cn(
          "text-foreground hover:bg-hover hover:text-foreground [app-region:no-drag]",
          useWindowsCaptionSpacing && WINDOWS_CAPTION_CONTROL_CLASS,
          active && "!bg-selected text-foreground",
        )}
        onClick={onToggle}
      >
        <EyeIcon className="size-4" />
      </Button>
    </ControlHintTooltip>
  );
}

export function WorkspaceHeaderActionSection({
  variant = "task",
  activeTaskId,
  user,
  readOnlyReason,
  activeTaskMeta,
  workspaceAbsPath,
  workspaceIdentity,
  remoteTarget,
  isWebRemoteControl = false,
  isDesktop,
  isTerminalOpen,
  isSidePaneOpen,
  onToggleTerminal,
  onToggleSidePane,
  toggleSidePaneShortcutLabel,
  webBrowserControlAvailable,
  webBrowserControlActive,
  onToggleWebBrowserControl,
  onSelectedEditorChange,
  simplifyForNarrowRemote = false,
  hideHelpMenu = false,
  showWindowControls = false,
  useWindowsCaptionSpacing = false,
}: WorkspaceHeaderActionSectionProps) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center [app-region:no-drag]",
        // Windows header 内容区有 p-2，普通工具栏按钮 hover 只覆盖 32px 高度。
        // 标题栏按钮需要抵消这层垂直内边距，和原生窗控/右侧菜单保持同一个 48px hover 面。
        useWindowsCaptionSpacing ? "-my-2 h-12 gap-0" : "gap-0.5",
      )}
    >
      {variant === "task" ? (
        <WorkspaceEditorButtonGroup
          disabledReason={readOnlyReason}
          workspaceAbsPath={workspaceAbsPath}
          workspaceIdentity={workspaceIdentity}
          remoteTarget={remoteTarget}
          onSelectedEditorChange={onSelectedEditorChange}
        />
      ) : null}
      {/* 分享发布接口依赖登录态；未登录时隐藏入口，避免用户打开后只能得到鉴权失败。 */}
      {/* harness 会话的存储与分享预检链路未适配（预检读不到 ZCode 会话日志身份），入口一并隐藏。 */}
      {activeTaskId &&
      user &&
      isDesktop !== false &&
      !isWebRemoteControl &&
      !activeTaskMeta?.harness &&
      remoteTarget?.kind !== "server" ? (
        <ConversationShareMenu
          taskId={activeTaskId}
          useWindowsCaptionSpacing={useWindowsCaptionSpacing}
        />
      ) : null}
      {!simplifyForNarrowRemote ? (
        <>
          {!hideHelpMenu ? <WorkspaceHelpMenuButton isDesktop={Boolean(isDesktop)} /> : null}
          {/* Bugfix: 远程控制移动端头部空间过窄，终端入口在这里会和核心操作争抢宽度。 */}
          <WorkspaceTerminalToggleButton
            isTerminalOpen={isTerminalOpen}
            onToggleTerminal={onToggleTerminal}
            disabledReason={readOnlyReason}
            useWindowsCaptionSpacing={useWindowsCaptionSpacing}
          />
          {/* Web Agent 浏览器控制面板直达入口（修复 B1）：三件套齐备才渲染，
              桌面/远控壳不传即隐藏；toggle 语义与 active 高亮见上方组件注释。 */}
          {webBrowserControlAvailable && onToggleWebBrowserControl ? (
            <WorkspaceWebBrowserControlToggleButton
              active={Boolean(webBrowserControlActive)}
              onToggle={onToggleWebBrowserControl}
              useWindowsCaptionSpacing={useWindowsCaptionSpacing}
            />
          ) : null}
        </>
      ) : null}
      {/* 远程控制移动端只保留图标，避免 diff 数字把按钮撑宽导致标题拥挤。 */}
      {!isSidePaneOpen ? (
        <WorkspaceSidePaneToggleButton
          isSidePaneOpen={isSidePaneOpen}
          onToggleSidePane={onToggleSidePane}
          shortcutLabel={toggleSidePaneShortcutLabel}
          useWindowsCaptionSpacing={useWindowsCaptionSpacing}
        />
      ) : null}
      {showWindowControls && !isSidePaneOpen ? <DesktopWindowControls /> : null}
    </div>
  );
}
