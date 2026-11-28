/**
 * 「agent 用浏览器时自动打开面板」的判定（docs spec 第六轮修复 B2，第七轮修订）。
 *
 * 纯函数：边沿记忆由调用方持有（WebBrowserControlAutoReveal 放进 useRef），因此面板
 * 激活态翻转、收起、切 tab、新建任务都不会重置边沿——修复前边沿是 effect 内的局部
 * 变量，effect 随面板激活态重建后把 5 分钟窗口内的旧活动再次当成新边沿，表现为
 * 「点头部按钮收起后数秒又弹回」。
 *
 * 规则（按序）：
 * 1. 没有活动时间戳：不动作。
 * 2. 活动时间戳不严格大于已知值：不动作（同一活动只评估一次）。
 * 3. 新边沿：先推进已知值（边沿一经评估即消费——后台会话/非当前会话的活动不弹，
 *    也不会在用户之后切到该会话时补弹），再同时满足以下三条才返回要展开的会话：
 *    - 不是首帧（已知值非 null）：首帧只对齐，刷新/进工作区不因历史活动自开；
 *    - 面板当前未激活（用户已在看，无需再弹）；
 *    - 活动仍在窗口内，且活动会话就是当前会话。
 */
export interface WebBrowserControlAutoRevealMemory {
  /** 已对齐的最近活动时间戳（server 时钟）；null = 尚未对齐。 */
  knownActivityAt: number | null;
}

interface WebBrowserControlAgentActivitySnapshot {
  active: boolean;
  lastActivityAt: number | null;
  sessionId: string | null;
}

export function applyWebBrowserControlAgentActivity(params: {
  memory: WebBrowserControlAutoRevealMemory;
  activity: WebBrowserControlAgentActivitySnapshot;
  /** 当前会话（任务）id；草稿态为 null。 */
  activeTaskId: string | null;
  /** web-browser-control tab 当前是否为激活的 Side Pane 标签。 */
  panelActive: boolean;
}): {
  /** 推进后的边沿记忆；调用方必须写回，否则同一活动会被重复评估。 */
  memory: WebBrowserControlAutoRevealMemory;
  /** 需要自动展开时为活动所属会话 id；不展开为 null。 */
  revealSessionId: string | null;
} {
  const { memory, activity, activeTaskId, panelActive } = params;
  const { lastActivityAt, sessionId } = activity;
  if (lastActivityAt === null) return { memory, revealSessionId: null };
  if (memory.knownActivityAt !== null && lastActivityAt <= memory.knownActivityAt) {
    return { memory, revealSessionId: null };
  }
  const aligned = memory.knownActivityAt !== null;
  const shouldReveal =
    aligned && !panelActive && activity.active && sessionId !== null && sessionId === activeTaskId;
  return {
    memory: { knownActivityAt: lastActivityAt },
    revealSessionId: shouldReveal ? sessionId : null,
  };
}
