import { useEffect, useRef, useState } from "react";
import { InfoIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * 「所选智能体不可用」提示条（harness 草稿发送前置拦截的可见面）：发送已被 Composer
 * 的 canSend/submit 守卫禁用，本组件只负责告知原因、重试与关闭；独立于会话错误横幅，互不接管。
 * 重试 = 重新拉取 harness 列表（设置页里改回来后不必切标签页或点开下拉）。
 * 重试没有完成信号可等（refresh 返回 void）：点击后进一个短暂的进行中态（按钮禁用、
 * 文案不变），既挡住连点也给出点击已被接收的反馈。
 */
const RETRY_IN_FLIGHT_MS = 800;

export function V4ComposerHarnessUnavailableNotice({
  onDismiss,
  onRetry,
}: {
  onDismiss: () => void;
  onRetry: () => void;
}) {
  const { intl } = useZCodeIntl();
  const [retrying, setRetrying] = useState(false);
  const retryTimerRef = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(retryTimerRef.current);
    },
    [],
  );
  const handleRetry = (): void => {
    if (retrying) return;
    setRetrying(true);
    retryTimerRef.current = window.setTimeout(() => setRetrying(false), RETRY_IN_FLIGHT_MS);
    onRetry();
  };
  return (
    <div
      role="alert"
      className="mb-2 flex w-full flex-wrap items-center gap-2 rounded-xl border-[0.5px] border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 py-2 pl-3 pr-2 text-ui-base text-foreground"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <InfoIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 truncate font-medium">
          {intl.formatMessage({ id: "chat.harness.selectedUnavailable" })}
        </span>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="v4-composer-harness-unavailable-retry"
        disabled={retrying}
        onClick={handleRetry}
      >
        {intl.formatMessage({ id: "common.retry" })}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        data-testid="v4-composer-harness-unavailable-dismiss"
        aria-label={intl.formatMessage({ id: "common.close" })}
        onClick={onDismiss}
      >
        <XIcon className="size-4" />
      </Button>
    </div>
  );
}
