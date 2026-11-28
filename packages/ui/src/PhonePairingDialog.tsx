import { useEffect, useRef, useState, type ReactNode } from "react";
import QRCode from "qrcode";
import { LoaderCircle, Smartphone, TriangleAlertIcon } from "lucide-react";
import type { WebRemoteControlFailure } from "@zcode/shared";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { getFailureDescription } from "@/web-remote-control/domain/presentation.js";

/**
 * GET /api/web-remote-control/pairing 的响应。Web 前端不依赖 @zcode/server，
 * 按 server/src/http.ts 的 WebRemoteControlPairingInfo 契约同构声明
 * （server-info 的读取在 web main.tsx 也是同样的本地类型方式）。
 * failure 为容错字段：server 侧 error 态未携带时回退到通用文案。
 */
interface PhonePairingInfo {
  enabled: boolean;
  status: "off" | "waiting-terminal" | "paired" | "error";
  qrUrl?: string;
  deviceName?: string;
  relayWsUrl?: string;
  failure?: { reason: string; message?: string };
  /** 被控端已装配、可在运行时开 / 关（server 侧 env 未启用时缺省）。 */
  canToggle?: boolean;
  /** 运行时开关位：false 表示用户已在界面上关闭，被控端已停。 */
  runtimeEnabled?: boolean;
}

/** 配对面板轮询间隔（约 2s）。 */
const PHONE_PAIRING_POLL_INTERVAL_MS = 2000;
const PHONE_PAIRING_QR_WIDTH = 320;

/**
 * Web UI 账户浮层"手机配对"面板：轮询 Server 被控端（device relay）状态，
 * waiting-terminal 渲染配对二维码（qrUrl 由 Server 生成，starting 阶段缺省，
 * 以 loading 占位），paired/error/off 分别展示对应态。
 */
export function PhonePairingDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { intl } = useZCodeIntl();
  const [info, setInfo] = useState<PhonePairingInfo | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [toggling, setToggling] = useState(false);
  // 开关代际：开关请求成功后递增，早于它发出的轮询响应一律丢弃——否则一次晚到的
  // 「仍在运行」会把刚切换出的关闭态盖回去，要再等两轮 hysteresis 才回到关闭态。
  const toggleVersionRef = useRef(0);

  // 运行时开关（与 AcpSettingsSection 的开关写法同构）：成功直接 setInfo 让界面立即
  // 反映，不等下一轮轮询；失败把 server 的 error 文案带给用户。
  const handleToggle = async (next: boolean) => {
    setToggling(true);
    try {
      const response = await fetch("/api/web-remote-control/enabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => undefined)) as
          | { error?: unknown }
          | undefined;
        const message =
          typeof payload?.error === "string"
            ? payload.error
            : intl.formatMessage({ id: "phonePairing.switch.denied" });
        toast(message, { durationMs: 6000 });
        logger.warn("[PhonePairingDialog] 切换手机配对开关失败", `HTTP ${response.status}`);
        return;
      }
      const nextInfo = (await response.json()) as PhonePairingInfo;
      toggleVersionRef.current += 1;
      setInfo(nextInfo);
      toast(
        intl.formatMessage({
          id: next ? "phonePairing.switch.enabledToast" : "phonePairing.switch.disabledToast",
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("[PhonePairingDialog] 切换手机配对开关异常", message);
      toast(intl.formatMessage({ id: "phonePairing.switch.denied" }));
    } finally {
      setToggling(false);
    }
  };

  useEffect(() => {
    if (!open) {
      setInfo(null);
      return;
    }
    let cancelled = false;
    // 修复（2026-11-22 状态抖动勘察）：面板按 2s 盲轮询渲染 server 状态机，瞬时异常
    // （重连窗口/代理抖动/状态过渡）会让「已配对/等待扫码」闪成「未启用/错误」。
    // 对降级态（off / enabled=false / error）加 hysteresis：同一降级态连续确认 2 次
    // 才切换显示；waiting↔paired 保持即时。已在降级态时继续刷新字段（无闪回风险）。
    let pendingDegradedSignature: string | null = null;
    let applied: PhonePairingInfo | null = null;
    const isDegraded = (info: PhonePairingInfo) =>
      !info.enabled || info.status === "off" || info.status === "error";
    const applyInfo = (data: PhonePairingInfo) => {
      applied = data;
      setInfo(data);
    };
    const pollPairingInfo = async () => {
      // 请求发出时的开关代际；响应到达时代际已变说明期间切换过开关，这次响应过期。
      const toggleVersion = toggleVersionRef.current;
      try {
        const response = await fetch("/api/web-remote-control/pairing", { cache: "no-store" });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const data = (await response.json()) as PhonePairingInfo;
        if (cancelled || toggleVersion !== toggleVersionRef.current) return;
        // 明确的「运行时已关闭」是进程内开关位，不是 relay 状态机的瞬时态，不需要
        // hysteresis；否则关闭态下打开面板要多等一轮确认才出现开关。
        if (data.runtimeEnabled === false) {
          pendingDegradedSignature = null;
          applyInfo(data);
          return;
        }
        if (!isDegraded(data)) {
          pendingDegradedSignature = null;
          applyInfo(data);
          return;
        }
        const signature = `${data.enabled}:${data.status}`;
        if (pendingDegradedSignature === signature || (applied !== null && isDegraded(applied))) {
          pendingDegradedSignature = null;
          applyInfo(data);
        } else {
          pendingDegradedSignature = signature;
        }
      } catch (error) {
        // 单次轮询失败保留上一次状态，下一个周期继续重试；从未成功时维持 loading。
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[PhonePairingDialog] 轮询手机配对状态失败", message);
      }
    };
    void pollPairingInfo();
    const intervalId = window.setInterval(() => {
      void pollPairingInfo();
    }, PHONE_PAIRING_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [open]);

  useEffect(() => {
    if (!info?.qrUrl) {
      setQrDataUrl(null);
      return;
    }

    let cancelled = false;
    setQrDataUrl(null);

    void QRCode.toDataURL(info.qrUrl, {
      margin: 1,
      width: PHONE_PAIRING_QR_WIDTH,
    })
      .then((dataUrl: string) => {
        if (!cancelled) {
          setQrDataUrl(dataUrl);
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.error("[PhonePairingDialog] 生成二维码失败", message);
      });

    return () => {
      cancelled = true;
    };
  }, [info?.qrUrl]);

  const deviceNameRow = info?.deviceName ? (
    <div className="text-ui-sm text-foreground-subtle">
      {intl.formatMessage({ id: "phonePairing.device" }, { name: info.deviceName })}
    </div>
  ) : null;

  let pairingContent: ReactNode;
  if (!info) {
    pairingContent = (
      <div className="flex flex-col items-center gap-3 py-6 text-center text-foreground-subtle">
        <LoaderCircle className="size-5 animate-spin" />
        <span>{intl.formatMessage({ id: "common.loading" })}</span>
      </div>
    );
  } else if (info.status === "error") {
    // 优先复用远控失败原因的既有本地化映射；未知 reason 回退 failure.message/通用文案。
    const failureText = info.failure
      ? (getFailureDescription(info.failure as WebRemoteControlFailure, intl.formatMessage) ??
        info.failure.message ??
        intl.formatMessage({ id: "phonePairing.error" }))
      : intl.formatMessage({ id: "phonePairing.error" });
    pairingContent = (
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        <TriangleAlertIcon className="size-8 text-warning opacity-60" />
        <div className="text-ui-base text-foreground">{failureText}</div>
        {deviceNameRow}
      </div>
    );
  } else if (!info.enabled || info.status === "off") {
    pairingContent = (
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        <Smartphone className="size-8 text-foreground-subtle" />
        <div className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({
            id:
              info.runtimeEnabled === false
                ? "phonePairing.switch.offHint"
                : "phonePairing.notEnabled",
          })}
        </div>
      </div>
    );
  } else if (info.status === "paired") {
    pairingContent = (
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        <Smartphone className="size-8 text-foreground-subtle" />
        <div className="text-ui-base font-medium text-foreground">
          {intl.formatMessage({ id: "phonePairing.paired" })}
        </div>
        {deviceNameRow}
      </div>
    );
  } else {
    pairingContent = (
      <div className="flex flex-col items-center gap-4">
        <div className="flex w-full items-center justify-center rounded-xl border border-dashed border-border bg-background-alt p-4">
          {qrDataUrl ? (
            <img
              src={qrDataUrl}
              alt={intl.formatMessage({ id: "phonePairing.qrAlt" })}
              className="size-56 max-w-full rounded-lg bg-white p-3"
            />
          ) : (
            <div className="flex size-56 flex-col items-center justify-center gap-3 text-center text-ui-base text-foreground-subtle">
              <LoaderCircle className="size-5 animate-spin" />
              <span>{intl.formatMessage({ id: "webRemoteControl.generating" })}</span>
            </div>
          )}
        </div>
        {deviceNameRow}
        <div className="text-ui-base text-foreground">
          {intl.formatMessage({ id: "phonePairing.waiting" })}
        </div>
      </div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "phonePairing.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "phonePairing.description" })}
          </DialogDescription>
        </DialogHeader>
        {info?.canToggle ? (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background-alt px-3 py-2">
            <div className="min-w-0">
              <div className="text-ui-base font-medium text-foreground">
                {intl.formatMessage({ id: "phonePairing.switch.label" })}
              </div>
              <div className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "phonePairing.switch.description" })}
              </div>
            </div>
            <Switch
              checked={Boolean(info.runtimeEnabled)}
              disabled={toggling}
              onCheckedChange={(checked) => void handleToggle(checked)}
              aria-label={intl.formatMessage({ id: "phonePairing.switch.label" })}
            />
          </div>
        ) : null}
        {pairingContent}
      </DialogContent>
    </Dialog>
  );
}
