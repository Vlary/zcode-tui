import { useEffect, useRef } from "react";
import { fetchBrowserControlAgentActivity } from "./client.js";
import {
  applyWebBrowserControlAgentActivity,
  type WebBrowserControlAutoRevealMemory,
} from "./webBrowserControlAutoRevealDecision.js";

/**
 * 「agent 用浏览器时自动打开面板」联动宿主（docs spec 第六轮修复 B2，第七轮修订）。
 *
 * 联动原版桌面 browserNavigationRequest 的 reveal 语义，映射到 Web 的
 * web-browser-control 面板；桌面 browserView* 路径不受影响。
 *
 * - 探测源：GET /api/browser-control/agent-activity（server 只在 executor.list/execute
 *   被 agent 真实驱动时点亮 active；面板交互命令与每条消息前的 ambient 收集不算；
 *   探测零副作用）；
 * - 触发条件（判定见 webBrowserControlAutoRevealDecision）：活动时间戳严格大于已对齐的
 *   已知值、活动会话就是当前会话、面板当前未激活；首帧只对齐不弹；
 * - 边沿记忆放在 ref、effect 只依赖 enabled：面板收起/切 tab/新建任务不重置边沿；
 *   面板激活期间照常探测并消费边沿，用户收起后不会因刚看过的活动再弹回；
 * - 每个会话至多自动展开一次，由宿主的 onReveal（useAppPanels 的
 *   handleAutoRevealWebBrowserControl）去重；用户手动收起后同会话不再自动弹开。
 */
const AGENT_ACTIVITY_POLL_INTERVAL_MS = 10_000;

export function WebBrowserControlAutoReveal(options: {
  /** 面板宿主是否注入（Web standalone 壳）；false 时不探测。 */
  enabled: boolean;
  /** web-browser-control tab 当前是否为激活的 Side Pane 标签。 */
  active: boolean;
  /** 当前会话（任务）id；只对当前会话的 agent 浏览器活动自动展开，草稿态为 null。 */
  activeTaskId: string | null;
  /** 触发自动展开：打开并激活 web-browser-control 面板（宿主负责会话内去重）。 */
  onReveal: (sessionId: string) => void;
}): null {
  const { enabled, active, activeTaskId, onReveal } = options;
  // 回调与读取项都经 ref 取最新值，避免 effect 因身份变化重挂而丢失边沿记忆。
  const onRevealRef = useRef(onReveal);
  onRevealRef.current = onReveal;
  const activeRef = useRef(active);
  activeRef.current = active;
  const activeTaskIdRef = useRef(activeTaskId);
  activeTaskIdRef.current = activeTaskId;
  // 面板常开修复（2026-11-23）：已知活动时间戳必须跨 effect 存活。此前是 effect 内的
  // 局部布尔边沿，effect 依赖 [active, enabled]，面板激活态一翻转就重建并重置——
  // server 5 分钟窗口内的旧活动被再次当成新边沿，「收起即弹回」「首帧因历史活动自开」。
  const memoryRef = useRef<WebBrowserControlAutoRevealMemory>({ knownActivityAt: null });

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let disposed = false;
    const probe = async () => {
      try {
        const activity = await fetchBrowserControlAgentActivity(controller.signal);
        if (disposed || controller.signal.aborted) return;
        const decision = applyWebBrowserControlAgentActivity({
          memory: memoryRef.current,
          activity,
          activeTaskId: activeTaskIdRef.current,
          panelActive: activeRef.current,
        });
        memoryRef.current = decision.memory;
        if (decision.revealSessionId !== null) onRevealRef.current(decision.revealSessionId);
      } catch {
        // 探测失败（网络抖动/端点缺席）静默重试，不向用户报错。
      }
    };
    void probe();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void probe();
    }, AGENT_ACTIVITY_POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [enabled]);

  return null;
}
