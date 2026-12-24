import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  GlobeIcon,
  LoaderIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import { Button } from "@zcode/ui/button";
import { useZCodeIntl } from "@zcode/ui";
import { normalizeBrowserControlAddressInput } from "./client.js";
import { useWebBrowserControlPanelState } from "./useWebBrowserControlPanelState.js";

/**
 * Web（standalone server）Agent 浏览器控制面板：右侧 Side Pane 的 web-browser-control
 * tab 内容宿主。经 Root.webBrowserControlPane 注入（packages/web/src/main.tsx），
 * 桌面 Electron webview 面板不受影响。
 *
 * 视图模型（一期）：server 无头浏览器截图流（object-contain 缩放，不改写 Agent 的
 * 固定 1280x720 逻辑 viewport——评审修订「viewport」），交互经 POST
 * /api/browser-control/command 白名单方法驱动同一 browser context。
 * 工具栏为面板内自建精简版（评审修订「工具栏复用」：不复用桌面的 BrowserToolbar，
 * 避免改动其 webview 语义与遥测）。
 */
export function WebBrowserControlPanel({ visible }: { visible: boolean }): React.JSX.Element {
  const { intl } = useZCodeIntl();
  const panel = useWebBrowserControlPanelState({ visible });
  const [addressDraft, setAddressDraft] = useState("");
  // 截图 natural 尺寸（CSS 像素）：用于断言坐标换算不变量（修复 A3，见下方 mismatch 警告）。
  const [imageNaturalSize, setImageNaturalSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);

  const status = panel.status;
  const available = status?.enabled === true && status.available === true;
  const tabs = status?.tabs ?? [];
  const activeTabId =
    panel.selectedTabId ?? tabs.find((tab) => tab.active)?.tabId ?? tabs.at(-1)?.tabId ?? null;
  // 按钮态来自最近一次命令响应的 state（观察轮询不回传 state，见 hook 注释）。
  const canGoBack = panel.pageState?.canGoBack ?? false;
  const canGoForward = panel.pageState?.canGoForward ?? false;
  const addressValue =
    addressDraft ||
    (panel.pageState?.url || status?.currentUrl || "").replace(/^[a-z]+:\/\//iu, "");

  /**
   * 坐标换算不变量断言（修复 A3）：ManagedCdp context 未设 deviceScaleFactor
   * （Playwright 默认 1），因此截图 natural 像素 == viewport CSS px。一旦未来有人
   * 给 context 加 deviceScaleFactor>1（提清晰度），点击坐标会按倍数静默偏移——
   * 这里用 getState/navigate 响应的 viewport 尺寸与截图 natural 尺寸做可见比对，
   * mismatch 时 footer 告警，不再复现「命令 ok 但页面无反应」的误判模式。
   */
  const viewportMismatch =
    imageNaturalSize !== null &&
    panel.pageState?.viewportWidth !== undefined &&
    panel.pageState.viewportHeight !== undefined &&
    (imageNaturalSize.width !== panel.pageState.viewportWidth ||
      imageNaturalSize.height !== panel.pageState.viewportHeight);

  /**
   * 视口坐标换算：img 按 object-contain 缩放，需先把指针位置从显示矩形还原到页面
   * 自然坐标系。Agent viewport 固定（1280x720），naturalWidth/Height 即页面 CSS px。
   */
  const resolveViewportPoint = useCallback((clientX: number, clientY: number) => {
    const image = imageRef.current;
    if (!image || !image.naturalWidth || !image.naturalHeight) return null;
    const rect = image.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
    const offsetX = (rect.width - image.naturalWidth * scale) / 2;
    const offsetY = (rect.height - image.naturalHeight * scale) / 2;
    const x = (clientX - rect.left - offsetX) / scale;
    const y = (clientY - rect.top - offsetY) / scale;
    return {
      x: Math.max(0, Math.min(Math.round(x), image.naturalWidth - 1)),
      y: Math.max(0, Math.min(Math.min(Math.round(y), image.naturalHeight - 1))),
    };
  }, []);

  const handleSurfaceClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      // 无 tab 时无法寻址，静默丢弃；footer 的 noTabs 提示承担可见性（修复 A2）。
      if (!activeTabId) return;
      const point = resolveViewportPoint(event.clientX, event.clientY);
      if (!point) return;
      void panel.sendCommand({ method: "click", x: point.x, y: point.y, tabId: activeTabId });
    },
    [activeTabId, panel, resolveViewportPoint],
  );

  // React 17+ 的 onWheel 在根代理上是 passive listener，preventDefault 无效；
  // 滚动必须转成 cuaScroll 并阻止面板自身滚动，因此用非 passive 的原生监听。
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !visible || !activeTabId) return;
    const handleWheel = (event: WheelEvent) => {
      const point = resolveViewportPoint(event.clientX, event.clientY);
      if (!point) return;
      event.preventDefault();
      void panel.sendCommand({
        method: "cuaScroll",
        x: point.x,
        y: point.y,
        scrollX: event.deltaX,
        scrollY: event.deltaY,
        tabId: activeTabId,
      });
    };
    surface.addEventListener("wheel", handleWheel, { passive: false });
    return () => surface.removeEventListener("wheel", handleWheel);
  }, [activeTabId, panel, resolveViewportPoint, visible]);

  const handleSurfaceKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!activeTabId) return;
      // IME 组合期间不逐键转发（评审修订「输入映射」），组合提交由地址栏或后续
      // 文本输入路径承担；这里避免把拼音中间态当作按键发给页面。
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      const key = event.key;
      if (["Shift", "Control", "Alt", "Meta", "CapsLock", "Dead"].includes(key)) return;
      const modifiers = [
        event.altKey ? "Alt" : null,
        event.ctrlKey || event.metaKey ? "ControlOrMeta" : null,
        event.shiftKey ? "Shift" : null,
      ].filter((item): item is "Alt" | "ControlOrMeta" | "Shift" => item !== null);
      event.preventDefault();
      if (modifiers.length > 0) {
        // 修饰组合键保留逐键顺序（cuaKeypress 契约），不能压成末键 + bitmask。
        void panel.sendCommand({
          method: "cuaKeypress",
          keys: [...modifiers, key],
          tabId: activeTabId,
        });
        return;
      }
      if (key.length === 1) {
        void panel.sendCommand({ method: "type", text: key, tabId: activeTabId });
        return;
      }
      void panel.sendCommand({ method: "press", key, tabId: activeTabId });
    },
    [activeTabId, panel],
  );

  const handleAddressSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      // 地址导航是显式开页动作：无选中 tab 时允许隐式 ensureTab（server 白名单内）。
      const url = normalizeBrowserControlAddressInput(addressDraft);
      if (!url) {
        setAddressDraft("");
        return;
      }
      setAddressDraft("");
      void panel.sendCommand({
        method: "navigate",
        url,
        ...(activeTabId ? { tabId: activeTabId } : {}),
      });
    },
    [activeTabId, addressDraft, panel],
  );

  const disabled = !panel.commandsEnabled;

  // 工具栏后退/前进按钮态需要页面 state；观察轮询不回传 state（保活语义，见 hook 注释），
  // 因此在面板可见且锁定查看 tab 时做一次性 getState——每个 (session,tab) 只发一次，
  // 不是轮询，不会让无人值守面板持续续命。
  const stateProbeKey =
    visible && panel.commandsEnabled && activeTabId
      ? `${status?.sessionId ?? ""}:${activeTabId}`
      : null;
  const stateProbeDoneRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!stateProbeKey || stateProbeDoneRef.current.has(stateProbeKey)) return;
    stateProbeDoneRef.current.add(stateProbeKey);
    void panel.sendCommand({ method: "getState", tabId: activeTabId! });
  }, [activeTabId, panel, stateProbeKey]);

  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-col bg-background"
      aria-label={intl.formatMessage({ id: "sidePane.webBrowserControl" })}
      data-web-browser-control-panel="true"
    >
      <form className="flex h-12 shrink-0 items-center gap-1 px-2" onSubmit={handleAddressSubmit}>
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          aria-label={intl.formatMessage({ id: "browser.back" })}
          disabled={disabled || !canGoBack || !activeTabId}
          onClick={() =>
            activeTabId && void panel.sendCommand({ method: "back", tabId: activeTabId })
          }
        >
          <ChevronLeftIcon className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          aria-label={intl.formatMessage({ id: "browser.forward" })}
          disabled={disabled || !canGoForward || !activeTabId}
          onClick={() =>
            activeTabId && void panel.sendCommand({ method: "forward", tabId: activeTabId })
          }
        >
          <ChevronRightIcon className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          aria-label={intl.formatMessage({ id: "browser.reload" })}
          disabled={disabled || !activeTabId}
          onClick={() =>
            activeTabId && void panel.sendCommand({ method: "reload", tabId: activeTabId })
          }
        >
          <RefreshCwIcon className="size-4" />
        </Button>
        <div className="relative min-w-0 flex-1">
          <input
            type="text"
            value={addressValue}
            onChange={(event) => setAddressDraft(event.target.value)}
            placeholder={intl.formatMessage({ id: "webBrowserControl.addressPlaceholder" })}
            spellCheck={false}
            data-testid="web-browser-control-address"
            className="h-8 w-full rounded-full border border-border bg-surface px-3 text-ui-sm text-foreground outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
          />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          aria-label={intl.formatMessage({ id: "webBrowserControl.newTab" })}
          disabled={disabled}
          onClick={() => void panel.sendCommand({ method: "newTab" })}
        >
          <PlusIcon className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          aria-label={intl.formatMessage({ id: "webBrowserControl.refresh" })}
          disabled={!available}
          onClick={panel.refresh}
        >
          <LoaderIcon className="size-4" />
        </Button>
      </form>

      {tabs.length > 0 ? (
        <div
          className="flex shrink-0 flex-wrap gap-1 border-b border-border/50 px-2 pb-1.5"
          aria-label={intl.formatMessage({ id: "webBrowserControl.tabs" })}
        >
          {tabs.map((tab) => (
            <button
              key={tab.tabId}
              type="button"
              title={tab.url}
              className={
                tab.tabId === activeTabId
                  ? "max-w-full truncate rounded-md border border-primary/60 bg-primary/10 px-2 py-0.5 text-ui-xs text-foreground"
                  : "max-w-full truncate rounded-md border border-border px-2 py-0.5 text-ui-xs text-foreground-subtle hover:bg-accent"
              }
              onClick={() => panel.selectTab(tab.tabId)}
            >
              {tab.title || tab.url || tab.tabId}
            </button>
          ))}
        </div>
      ) : null}

      <div
        ref={surfaceRef}
        role="presentation"
        tabIndex={0}
        aria-label={intl.formatMessage({ id: "sidePane.webBrowserControl" })}
        onClick={handleSurfaceClick}
        onKeyDown={handleSurfaceKeyDown}
        className="relative min-h-0 min-w-0 flex-1 cursor-default overflow-hidden bg-background outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        data-web-browser-control-surface="true"
      >
        {panel.screenshotDataUrl ? (
          <img
            ref={imageRef}
            src={panel.screenshotDataUrl}
            alt={panel.pageState?.title || status?.title || ""}
            onLoad={(event) => {
              // 记录 natural 尺寸供坐标不变量断言（修复 A3，见 viewportMismatch）。
              const image = event.currentTarget;
              setImageNaturalSize({
                width: image.naturalWidth,
                height: image.naturalHeight,
              });
            }}
            className="pointer-events-none size-full object-contain"
            data-testid="web-browser-control-screenshot"
            draggable={false}
          />
        ) : (
          <div className="flex size-full flex-col items-center justify-center gap-3 p-6 text-center">
            <GlobeIcon className="size-12 text-foreground opacity-30" />
            <p className="max-w-sm text-ui-sm text-foreground-subtle">
              {panel.statusError
                ? `${intl.formatMessage({ id: "webBrowserControl.unavailable" })}: ${panel.statusError}`
                : status && !status.enabled
                  ? (status.degradedReason ??
                    intl.formatMessage({ id: "webBrowserControl.notEnabled" }))
                  : status && !status.available
                    ? (status.degradedReason ??
                      intl.formatMessage({ id: "webBrowserControl.unavailable" }))
                    : available
                      ? intl.formatMessage({ id: "webBrowserControl.empty" })
                      : intl.formatMessage({ id: "webBrowserControl.loading" })}
            </p>
          </div>
        )}
      </div>

      <footer className="flex shrink-0 flex-col gap-0.5 border-t border-border/50 px-2 py-1.5">
        {panel.pageState?.url || status?.currentUrl ? (
          <p
            className="truncate text-ui-xs text-muted-foreground"
            title={panel.pageState?.url ?? status?.currentUrl}
          >
            {panel.pageState?.url ?? status?.currentUrl}
          </p>
        ) : null}
        {panel.screenshotError ? (
          <p className="text-ui-xs text-destructive">
            {intl.formatMessage({ id: "webBrowserControl.screenshotFailed" })}:{" "}
            {panel.screenshotError}
          </p>
        ) : null}
        {panel.commandError ? (
          <p className="text-ui-xs text-destructive">
            {intl.formatMessage({ id: "webBrowserControl.commandRejected" })}: {panel.commandError}
          </p>
        ) : null}
        {available && !status?.sessionId ? (
          <p className="text-ui-xs text-muted-foreground">
            {intl.formatMessage({ id: "webBrowserControl.noSession" })}
          </p>
        ) : null}
        {/* 修复 A2：「有会话但 tabs 为空」时 click/wheel/keydown 三条交互路径都会静默
            return（无 tab 无法寻址）；footer 常驻提示，避免被误判为「点击不生效」。 */}
        {available && status?.sessionId && tabs.length === 0 ? (
          <p className="text-ui-xs text-muted-foreground">
            {intl.formatMessage({ id: "webBrowserControl.noTabs" })}
          </p>
        ) : null}
        {/* 修复 A3：坐标换算不变量被打破（截图 natural 尺寸 != 页面 viewport）时告警。 */}
        {viewportMismatch ? (
          <p className="text-ui-xs text-destructive">
            {intl.formatMessage({ id: "webBrowserControl.viewportMismatch" })}
          </p>
        ) : null}
      </footer>
    </section>
  );
}
