import { useCallback, useEffect, useState } from "react";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { startUserAction } from "@/lib/userActionTelemetry.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * ACP（Agent Client Protocol）接入设置分区（Web standalone 部署专属）。
 *
 * 状态所有者是 server 进程内的部署 env（ZCODE_SERVER_ACP）+ 运行时开关：
 * 本分区只读展示 GET /api/acp/info 的实时状态，开关经 POST /api/acp/enabled
 * 翻转 server 进程内状态，不写任何本地持久化偏好——重启后以部署 env 为准
 *（说明文案已注明）。fetch 模式沿用 PhonePairingDialog 的相对路径请求。
 */

/** GET /api/acp/info 的响应契约（packages/server/src/acp/serverAcp.ts 同款）。 */
interface AcpSettingsInfo {
  enabled: boolean;
  configured: boolean;
  authRequired: boolean;
  endpoint: string;
  bundleConfigured: boolean;
  activeConnections: number;
}

type AcpInfoState =
  | { kind: "loading" }
  | { kind: "ready"; info: AcpSettingsInfo }
  | { kind: "unavailable" };

function resolveWsEndpointUrl(endpoint: string): string {
  if (typeof window === "undefined") return endpoint;
  // 用页面 origin 推导（而非写死 host:3030）：容器映射 <host-port>:3030 部署下，
  // 页面地址才是客户端真正可达的地址。
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${window.location.host}${endpoint}`;
}

export function AcpSettingsSection() {
  const { intl } = useZCodeIntl();
  const [state, setState] = useState<AcpInfoState>({ kind: "loading" });
  const [toggling, setToggling] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/acp/info", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const info = (await response.json()) as AcpSettingsInfo;
      setState({ kind: "ready", info });
    } catch (error) {
      logger.warn("[acp-settings] 读取 ACP 端点状态失败", {
        error: error instanceof Error ? error.message : String(error),
      });
      setState({ kind: "unavailable" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleEnabledChange = useCallback(
    async (next: boolean) => {
      const trace = startUserAction({
        featureId: "settings.acp",
        action: "toggle_acp_endpoint",
        trigger: "switch",
      });
      setToggling(true);
      try {
        const response = await fetch("/api/acp/enabled", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: next }),
        });
        if (!response.ok) {
          // 未装配（env 未开）/跨站拒绝：把 server 的指引文案带给用户。
          const payload = (await response.json().catch(() => undefined)) as
            | { error?: unknown }
            | undefined;
          const message =
            typeof payload?.error === "string"
              ? payload.error
              : intl.formatMessage({ id: "settings.acp.toggle.denied" });
          toast(message, { durationMs: 6000 });
          trace.fail({ failureStage: "acp_endpoint_toggle" });
          await refresh();
          return;
        }
        const info = (await response.json()) as AcpSettingsInfo;
        setState({ kind: "ready", info });
        toast(
          intl.formatMessage({
            id: next ? "settings.acp.toggle.enabledToast" : "settings.acp.toggle.disabledToast",
          }),
        );
        trace.complete({
          resultSource: "platform_result",
          stateAfter: next ? "enabled" : "disabled",
        });
      } catch (error) {
        trace.fail({ failureStage: "acp_endpoint_toggle" });
        logger.error("[acp-settings] 切换 ACP 端点失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        toast(intl.formatMessage({ id: "settings.acp.toggle.denied" }));
      } finally {
        setToggling(false);
      }
    },
    [intl, refresh],
  );

  if (state.kind === "loading") {
    return (
      <div className="text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "settings.acp.loading" })}
      </div>
    );
  }

  if (state.kind === "unavailable") {
    return (
      <div className="space-y-3">
        <SettingsGroupCard>
          <SettingsRow
            label={intl.formatMessage({ id: "settings.acp.title" })}
            description={intl.formatMessage({ id: "settings.acp.unavailable" })}
            control={
              <Switch
                aria-label={intl.formatMessage({ id: "settings.acp.title" })}
                checked={false}
                disabled
                onCheckedChange={() => {}}
              />
            }
          />
        </SettingsGroupCard>
      </div>
    );
  }

  const info = state.info;
  const wsUrl = resolveWsEndpointUrl(info.endpoint || "/ws/acp");

  return (
    <div className="space-y-5">
      <section className="space-y-3">
        <SettingsGroupCard>
          <SettingsRow
            label={intl.formatMessage({ id: "settings.acp.control.title" })}
            description={intl.formatMessage({ id: "settings.acp.control.description" })}
            control={
              <Switch
                aria-label={intl.formatMessage({ id: "settings.acp.control.title" })}
                checked={info.enabled}
                disabled={toggling}
                onCheckedChange={(checked) => void handleEnabledChange(checked)}
              />
            }
            detail={
              <div className="space-y-1 text-ui-base text-foreground-subtle">
                <div>
                  {intl.formatMessage({ id: "settings.acp.status.connections" })}:{" "}
                  {info.activeConnections}
                </div>
                {info.enabled && !info.bundleConfigured ? (
                  <div className="text-warning">
                    {intl.formatMessage({ id: "settings.acp.status.bundleMissing" })}
                  </div>
                ) : null}
                <div>{intl.formatMessage({ id: "settings.acp.runtimeNote" })}</div>
              </div>
            }
          />
        </SettingsGroupCard>
      </section>

      <section className="space-y-3">
        <div className="text-ui-base font-medium text-foreground-subtle">
          {intl.formatMessage({ id: "settings.acp.connect.section" })}
        </div>
        <SettingsGroupCard>
          <SettingsRow
            label={intl.formatMessage({ id: "settings.acp.connect.title" })}
            description={intl.formatMessage({ id: "settings.acp.connect.description" })}
            controlLayout="wide"
            control={<span />}
            detail={
              <div className="space-y-2">
                <code className="block break-all rounded-md bg-surface px-3 py-2 text-ui-base">
                  {wsUrl}
                </code>
                <div className="text-ui-base text-foreground-subtle">
                  {info.authRequired
                    ? intl.formatMessage({ id: "settings.acp.connect.tokenRequired" })
                    : intl.formatMessage({ id: "settings.acp.connect.noToken" })}
                </div>
                <div className="text-ui-base text-foreground-subtle">
                  {intl.formatMessage({ id: "settings.acp.connect.capabilities" })}
                </div>
              </div>
            }
          />
          {/* 命令行方式由客户端在本机直接拉起 zcode acp（stdio NDJSON），不经过本 server，
              因此无论 ACP 开关开没开都展示，也不读 info 的任何字段。 */}
          <SettingsRow
            label={intl.formatMessage({ id: "settings.acp.connect.stdio.title" })}
            description={intl.formatMessage({ id: "settings.acp.connect.stdio.description" })}
            controlLayout="wide"
            control={<span />}
            detail={
              <div className="space-y-2">
                <code className="block break-all rounded-md bg-surface px-3 py-2 text-ui-base">
                  {intl.formatMessage({ id: "settings.acp.connect.stdio.command" })}
                </code>
                <div className="text-ui-base text-foreground-subtle">
                  {intl.formatMessage({ id: "settings.acp.connect.stdio.note" })}
                </div>
              </div>
            }
          />
        </SettingsGroupCard>
      </section>
    </div>
  );
}
