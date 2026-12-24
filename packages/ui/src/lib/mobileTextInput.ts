import { useEffect, useState } from "react";

const MOBILE_TEXT_INPUT_QUERY = "(max-width: 767px) and (hover: none) and (pointer: coarse)";

/**
 * 窄视口（<768px）media query，全仓唯一断点事实源（DESIGN.md「只加最少断点」）。
 * WorkspaceShellLayout 的移动壳判定、Tailwind max-md: 与本文件的触屏判定共用同一阈值；
 * 此前两处各写一份 767px 常量，收敛到此处导出（FP0）。
 */
export const MOBILE_COMPACT_VIEWPORT_QUERY = "(max-width: 767px)";

function getMediaQueryMatches(query: string): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(query).matches
  );
}

function subscribeMediaQuery(query: string, listener: (matches: boolean) => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    listener(false);
    return () => {};
  }

  const mediaQueryList = window.matchMedia(query);
  const update = () => listener(mediaQueryList.matches);
  update();

  // Bugfix: 部分移动端 WebView / 旧 Safari 仍只支持 addListener。
  // 这里沿用远控 shell 的兼容方式，避免手机端输入框挂载时因监听 API 不存在而崩溃。
  if (typeof mediaQueryList.addEventListener === "function") {
    mediaQueryList.addEventListener("change", update);
    return () => mediaQueryList.removeEventListener("change", update);
  }

  mediaQueryList.addListener(update);
  return () => mediaQueryList.removeListener(update);
}

function getIsMobileTextInputViewport(): boolean {
  return getMediaQueryMatches(MOBILE_TEXT_INPUT_QUERY);
}

/** 窄视口一次性读取（非 hook）：供 useAppPanels 侧栏初值等只需首帧判定的调用方。 */
export function getIsMobileCompactViewport(): boolean {
  return getMediaQueryMatches(MOBILE_COMPACT_VIEWPORT_QUERY);
}

export function subscribeMobileTextInputViewport(listener: (matches: boolean) => void): () => void {
  return subscribeMediaQuery(MOBILE_TEXT_INPUT_QUERY, listener);
}

export function subscribeMobileCompactViewport(listener: (matches: boolean) => void): () => void {
  return subscribeMediaQuery(MOBILE_COMPACT_VIEWPORT_QUERY, listener);
}

export function useIsMobileTextInputViewport(): boolean {
  const [isMobileTextInputViewport, setIsMobileTextInputViewport] = useState(
    getIsMobileTextInputViewport,
  );

  useEffect(() => subscribeMobileTextInputViewport(setIsMobileTextInputViewport), []);

  return isMobileTextInputViewport;
}

export function useIsMobileCompactViewport(): boolean {
  const [isMobileCompactViewport, setIsMobileCompactViewport] = useState(
    getIsMobileCompactViewport,
  );

  useEffect(() => subscribeMobileCompactViewport(setIsMobileCompactViewport), []);

  return isMobileCompactViewport;
}

export function resolveChatEnterSubmits({
  isMobileTextInputViewport,
  preferEnterNewline,
}: {
  isMobileTextInputViewport: boolean;
  preferEnterNewline: boolean;
}): boolean {
  return !(preferEnterNewline && isMobileTextInputViewport);
}

export function resolveChatEnterShortcut({
  enterSubmits,
}: {
  enterSubmits: boolean;
}): "Enter" | undefined {
  return enterSubmits ? "Enter" : undefined;
}

export function shouldAvoidIosInputFocusZoom({
  isMobileTextInputViewport,
}: {
  isMobileTextInputViewport: boolean;
}): boolean {
  // FP5（输入行为泛化）：iOS 聚焦缩放由触屏视口本身触发，与是否远控壳无关；
  // 主界面 Web 在手机窄视口同样需要固定 16px 输入字号，去掉 isWebRemoteControl 门槛。
  return isMobileTextInputViewport;
}

export function resolveMobileInputTextSizeClassName({
  avoidIosInputFocusZoom,
}: {
  avoidIosInputFocusZoom: boolean;
}): "text-ui-base leading-5" | "text-mobile-input-safe leading-6" {
  // Bugfix: iOS Safari / WKWebView 聚焦低于 16px 的可编辑输入区时会自动放大页面。
  // text-ui-lg 会随用户偏好降到 14px，因此手机远控必须使用固定 16px 的平台兼容 token。
  return avoidIosInputFocusZoom ? "text-mobile-input-safe leading-6" : "text-ui-base leading-5";
}
