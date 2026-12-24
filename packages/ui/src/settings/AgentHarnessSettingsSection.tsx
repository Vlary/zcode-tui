import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { startUserAction } from "@/lib/userActionTelemetry.js";
import {
  agentHarnessErrorMeta,
  type AgentHarnessListEntry,
  type AgentHarnessTestResult,
} from "@/settings/agentHarnessAdmin.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import {
  AgentHarnessEditorDialog,
  AgentHarnessTestResultView,
} from "@/settings/AgentHarnessEditorDialog.js";
import { useAgentHarnessAdmin } from "@/settings/useAgentHarnessAdmin.js";

/**
 * 「Agent Harness」设置分区（Web standalone 部署专属）：管理外部 agent 的接入
 * 配置（列表 / 新建 / 编辑 / 启用禁用 / 测试连接 / 删除），数据面是
 * /api/agent-harness 的管理接口（packages/server/src/agent-harness/harnessAdminHttp.ts）。
 *
 * manage === "needs-token" 时整区只读：不渲染任何写入口（添加/编辑/删除/测试/
 * 开关），列表也是收窄视图（无 command、envKeys 为空数组）。
 */
type RowTestState = { status: "testing" } | { status: "done"; result: AgentHarnessTestResult };

function commandSummaryOf(
  entry: AgentHarnessListEntry,
  formatArgsCount: (count: number) => string,
): string {
  // 脱敏视图只有 command；收窄视图（needs-token）没有 command，此时只显示 id。
  const basename = entry.command?.split("/").pop();
  if (basename === undefined || basename === "") return entry.id;
  return `${basename} · ${formatArgsCount(entry.argCount)}`;
}

function AgentHarnessRow({
  entry,
  testState,
  toggling,
  onToggle,
  onEdit,
  onTest,
  onDelete,
}: {
  entry: AgentHarnessListEntry;
  testState: RowTestState | undefined;
  toggling: boolean;
  onToggle: (entry: AgentHarnessListEntry, next: boolean) => void;
  onEdit: (entry: AgentHarnessListEntry) => void;
  onTest: (entry: AgentHarnessListEntry) => void;
  onDelete: (entry: AgentHarnessListEntry) => void;
}) {
  const { intl } = useZCodeIntl();
  const format = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const testing = testState?.status === "testing";
  const result = testState?.status === "done" ? testState.result : undefined;
  return (
    <SettingsRow
      label={entry.name}
      controlLayout="wide"
      description={
        <div className="space-y-1">
          <div>{entry.id}</div>
          <div>
            {commandSummaryOf(entry, (count) =>
              format("settings.agentHarness.row.argsCount", { count }),
            )}
          </div>
          {entry.authMethods !== null && entry.authMethods.length > 0 ? (
            // 最近一次成功握手的登录方式（test 连接 / 运行时握手登记；无登记不显示）。
            <div className="space-y-0.5 break-words" data-testid={`agent-harness-auth-${entry.id}`}>
              {entry.authMethods.map((method, methodIndex) => (
                <div key={`${methodIndex}-${method.name}`}>
                  {method.description !== undefined
                    ? format("settings.agentHarness.loginMethod", {
                        name: method.name,
                        description: method.description,
                      })
                    : format("settings.agentHarness.loginMethod.nameOnly", { name: method.name })}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      }
      control={
        // 动作区一行放下（开关 + 编辑/测试连接/删除）：默认 192px 控件列装不下 ~240px
        // 的动作组，删除按钮会折到第二行；wide 列（280px）+ 不换行 + 整组不收缩消除折行。
        <div className="flex flex-nowrap items-center justify-end gap-2 whitespace-nowrap [&>*]:shrink-0">
          <Switch
            data-testid={`agent-harness-enabled-${entry.id}`}
            aria-label={format("settings.agentHarness.title")}
            checked={entry.enabled}
            disabled={toggling}
            onCheckedChange={(checked) => onToggle(entry, checked)}
          />
          <Button
            size="sm"
            variant="outline"
            data-testid={`agent-harness-edit-${entry.id}`}
            onClick={() => onEdit(entry)}
          >
            {format("settings.agentHarness.edit")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-testid={`agent-harness-test-${entry.id}`}
            disabled={testing}
            onClick={() => onTest(entry)}
          >
            {testing
              ? format("settings.agentHarness.testing")
              : format("settings.agentHarness.test")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            data-testid={`agent-harness-delete-${entry.id}`}
            onClick={() => onDelete(entry)}
          >
            {format("settings.agentHarness.delete")}
          </Button>
        </div>
      }
      detail={
        result === undefined ? undefined : (
          <AgentHarnessTestResultView
            result={result}
            testId={`agent-harness-test-result-${entry.id}`}
          />
        )
      }
    />
  );
}

export function AgentHarnessSettingsSection() {
  const { intl } = useZCodeIntl();
  const { state, refresh, upsert, remove, test } = useAgentHarnessAdmin();
  const requestConfirmation = useConfirmDialog();
  /** 每行的测试连接状态（testing → done）；键是 harness id。 */
  const [testStates, setTestStates] = useState<Record<string, RowTestState>>({});
  const [togglingId, setTogglingId] = useState<string | undefined>(undefined);
  const [editorOpen, setEditorOpen] = useState(false);
  /** null = 新建；{ id } = 编辑该条目。 */
  const [editing, setEditing] = useState<{ id: string } | null>(null);

  const format = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );

  const handleToggle = useCallback(
    async (entry: AgentHarnessListEntry, next: boolean) => {
      const trace = startUserAction({
        featureId: "settings.agentHarness",
        action: "toggle_enabled",
        trigger: "switch",
      });
      setTogglingId(entry.id);
      try {
        await upsert({ id: entry.id, enabled: next });
        trace.complete({
          resultSource: "platform_result",
          stateAfter: next ? "enabled" : "disabled",
        });
        await refresh();
      } catch (error) {
        const { status, message } = agentHarnessErrorMeta(error);
        logger.warn("[agent-harness-settings] 切换启用状态失败", { status, message });
        toast(format("settings.agentHarness.error.requestFailed", { message }), {
          durationMs: 6000,
        });
        trace.fail({ failureStage: "agent_harness_toggle_enabled" });
        await refresh();
      } finally {
        setTogglingId(undefined);
      }
    },
    [upsert, refresh, format],
  );

  const handleTest = useCallback(
    async (entry: AgentHarnessListEntry) => {
      const trace = startUserAction({
        featureId: "settings.agentHarness",
        action: "test_connection",
        trigger: "button",
      });
      setTestStates((prev) => ({ ...prev, [entry.id]: { status: "testing" } }));
      try {
        // 按 id 测：env 值只在服务端可见，已保存的 harness 只能用已保存配置测。
        const result = await test({ id: entry.id });
        setTestStates((prev) => ({ ...prev, [entry.id]: { status: "done", result } }));
        if (result.ok) {
          trace.complete({ resultSource: "platform_result" });
        } else {
          trace.fail({ failureStage: "agent_harness_test" });
        }
      } catch (error) {
        const { status, message } = agentHarnessErrorMeta(error);
        logger.warn("[agent-harness-settings] 测试连接失败", { status, message });
        setTestStates((prev) => ({
          ...prev,
          [entry.id]: { status: "done", result: { ok: false, durationMs: 0, error: message } },
        }));
        trace.fail({ failureStage: "agent_harness_test" });
      }
    },
    [test],
  );

  const handleDelete = useCallback(
    async (entry: AgentHarnessListEntry) => {
      const confirmed = await requestConfirmation({
        confirmVariant: "destructive",
        confirmLabel: format("settings.agentHarness.delete"),
        title: format("settings.agentHarness.deleteConfirm.title"),
        description: format("settings.agentHarness.deleteConfirm.body", { name: entry.name }),
      });
      if (!confirmed) return;
      const trace = startUserAction({
        featureId: "settings.agentHarness",
        action: "delete",
        trigger: "button",
      });
      try {
        const response = await remove(entry.id);
        trace.complete({ resultSource: "platform_result" });
        toast(format("settings.agentHarness.deleted"), { durationMs: 6000 });
        if (response.requiresRestart) {
          toast(format("settings.agentHarness.restartRequired"), { durationMs: 6000 });
        }
        await refresh();
      } catch (error) {
        const { status, message } = agentHarnessErrorMeta(error);
        logger.warn("[agent-harness-settings] 删除失败", { status, message });
        toast(format("settings.agentHarness.error.requestFailed", { message }), {
          durationMs: 6000,
        });
        trace.fail({ failureStage: "agent_harness_delete" });
      }
    },
    [requestConfirmation, format, remove, refresh],
  );

  const handleEdit = useCallback((entry: AgentHarnessListEntry) => {
    setEditing({ id: entry.id });
    setEditorOpen(true);
  }, []);

  const handleAdd = useCallback(() => {
    setEditing(null);
    setEditorOpen(true);
  }, []);

  const handleSaved = useCallback(
    (requiresRestart: boolean) => {
      toast(
        requiresRestart
          ? format("settings.agentHarness.savedRestart")
          : format("settings.agentHarness.saved"),
        { durationMs: 6000 },
      );
      void refresh();
    },
    [format, refresh],
  );

  if (state.kind === "loading") {
    return (
      <div className="text-ui-base text-foreground-subtle" data-testid="settings-agent-harness">
        {format("settings.agentHarness.loading")}
      </div>
    );
  }

  if (state.kind === "unavailable") {
    return (
      <div className="space-y-3" data-testid="settings-agent-harness">
        <SettingsGroupCard>
          <SettingsRow
            label={format("settings.agentHarness.title")}
            description={
              state.reason === "not-configured"
                ? format("settings.agentHarness.notConfigured")
                : format("settings.agentHarness.requestFailed")
            }
            control={
              state.reason === "request-failed" ? (
                <Button size="sm" variant="outline" onClick={() => void refresh()}>
                  {format("settings.agentHarness.retry")}
                </Button>
              ) : (
                <span />
              )
            }
          />
        </SettingsGroupCard>
      </div>
    );
  }

  const list = state.list;

  if (list.manage !== "allowed") {
    // 只读视图：服务端没有明确说「允许」（needs-token，或 manage 字段缺失/未知）就不渲染任何
    // 写入口——写入口按安全默认收口，而不是让服务端的 403 来兜底；说明文案按来源归类给原因与办法。
    // sourceKind 也按白名单收口：缺失或未知值回退 unknown，否则文案键会落空、界面显示整串键名。
    const reasonId = `settings.agentHarness.needsToken.reason.${
      list.sourceKind === "loopback" || list.sourceKind === "remote" ? list.sourceKind : "unknown"
    }`;
    return (
      <div className="space-y-3" data-testid="settings-agent-harness">
        <SettingsGroupCard>
          <SettingsRow
            label={format("settings.agentHarness.needsToken.title")}
            description={
              <div className="space-y-1">
                <div>{format(reasonId)}</div>
                <div>{format("settings.agentHarness.needsToken.fixToken")}</div>
                <div>{format("settings.agentHarness.needsToken.fixLan")}</div>
              </div>
            }
            control={<span />}
          />
        </SettingsGroupCard>
        {list.harnesses.length > 0 ? (
          <SettingsGroupCard>
            {list.harnesses.map((entry) => (
              <SettingsRow
                key={entry.id}
                label={entry.name}
                description={entry.id}
                control={
                  <span className="text-ui-base text-foreground-subtle">
                    {entry.enabled
                      ? format("settings.agentHarness.enabled")
                      : format("settings.agentHarness.disabled")}
                  </span>
                }
              />
            ))}
          </SettingsGroupCard>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="settings-agent-harness">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-ui-base text-foreground-subtle">
          {format("settings.agentHarness.status.enabledCount", { count: list.enabledCount })}
          {" · "}
          {format("settings.agentHarness.status.instances", { count: list.workspaceInstances })}
        </div>
        <Button size="sm" data-testid="agent-harness-add" onClick={handleAdd}>
          {format("settings.agentHarness.add")}
        </Button>
      </div>
      {/* 只有「已启用的配置尚未在本进程生效」才提示重启：还没添加任何 harness 时不显示。 */}
      {list.active || list.enabledCount === 0 ? null : (
        <div className="rounded-lg bg-warning-surface px-3 py-2 text-ui-base text-warning-surface-foreground">
          {format("settings.agentHarness.restartRequired")}
        </div>
      )}
      {list.harnesses.length === 0 ? (
        <SettingsGroupCard>
          <div className="space-y-2 px-4 py-6">
            <div className="text-ui-base font-medium text-foreground">
              {format("settings.agentHarness.empty")}
            </div>
            <div className="text-ui-base text-foreground-subtle">
              {format("settings.agentHarness.emptyHint")}
            </div>
            <div>
              <Button size="sm" onClick={handleAdd}>
                {format("settings.agentHarness.add")}
              </Button>
            </div>
          </div>
        </SettingsGroupCard>
      ) : (
        <SettingsGroupCard>
          {list.harnesses.map((entry) => (
            <AgentHarnessRow
              key={entry.id}
              entry={entry}
              testState={testStates[entry.id]}
              toggling={togglingId === entry.id}
              onToggle={(target, next) => void handleToggle(target, next)}
              onEdit={handleEdit}
              onTest={(target) => void handleTest(target)}
              onDelete={(target) => void handleDelete(target)}
            />
          ))}
        </SettingsGroupCard>
      )}
      <AgentHarnessEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        editing={editing}
        onSaved={handleSaved}
      />
    </div>
  );
}
