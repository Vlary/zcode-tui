/**
 * Agent Harness 配置变更的进程内/跨标签页广播（同源窗口间）。
 *
 * 为什么需要：设置页是覆盖层，composer 的 harness 列表读取（useAgentHarnessList）只在
 * 「下拉打开」与「visibilitychange → visible」时刷新——首次配置 harness 后切换器不会
 * 出现，用户必须手动刷新页面。upsert/remove 成功后经这里广播，composer 立即重拉列表。
 *
 * 传输：优先 BroadcastChannel（通道 zcode:agent-harness-config，消息只带标识）。发送端
 * 与订阅端共用模块级一次性解析的传输方式（resolveTransport）——两端各判一次会在「只有
 * 一端构造成功」的极端环境走不同通道导致消息丢失。注意 BroadcastChannel 不把消息投递给
 * 发出消息的那个实例，发送端与接收端必须是不同实例：发送端用模块级惰性单例（复用、
 * 不 close）；订阅端共用一个模块级接收实例（监听器集合，最后一个取消时 close）。
 * 不支持 BroadcastChannel 时回退 window CustomEvent；连 window 都没有（非浏览器）时
 * 两个函数都是空操作。
 */

const CHANNEL_NAME = "zcode:agent-harness-config";
const FALLBACK_EVENT_NAME = "zcode:agent-harness-config-changed";

type Transport = "broadcast" | "window-event";

/** 一次性解析并缓存：BroadcastChannel 可构造（如存储被禁的环境会抛错）才走 broadcast。 */
let resolvedTransport: Transport | undefined;

function resolveTransport(): Transport {
  if (resolvedTransport === undefined) {
    let transport: Transport = "window-event";
    if (typeof BroadcastChannel !== "undefined") {
      try {
        const probe = new BroadcastChannel(CHANNEL_NAME);
        probe.close();
        transport = "broadcast";
      } catch {
        // 构造失败走 CustomEvent 回退。
      }
    }
    resolvedTransport = transport;
  }
  return resolvedTransport;
}

/** 发送端实例：惰性创建、模块级复用（BroadcastChannel 不回投自身，单例即可）。 */
let notifyChannel: BroadcastChannel | undefined;

/** harness 配置变更（upsert/remove 成功）后调用：通知本页与本源其它页面的订阅者。 */
export function notifyAgentHarnessConfigChanged(): void {
  if (typeof window === "undefined") return;
  if (resolveTransport() === "broadcast") {
    notifyChannel ??= new BroadcastChannel(CHANNEL_NAME);
    notifyChannel.postMessage({ type: "changed" });
    return;
  }
  window.dispatchEvent(new CustomEvent(FALLBACK_EVENT_NAME));
}

/** broadcast 模式下所有订阅者共用的接收实例与监听器集合。 */
const broadcastListeners = new Set<() => void>();
let receiveChannel: BroadcastChannel | undefined;

/**
 * 订阅配置变更；返回取消函数（幂等，重复调用无害）。broadcast 模式下订阅者共用上面
 * 的模块级接收实例，最后一个取消时才 close，不留泄漏的监听；window-event 模式各自
 * addEventListener。
 */
export function subscribeAgentHarnessConfigChanged(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  if (resolveTransport() === "broadcast") {
    receiveChannel ??= new BroadcastChannel(CHANNEL_NAME);
    receiveChannel.onmessage = () => {
      for (const listener of broadcastListeners) listener();
    };
    broadcastListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      broadcastListeners.delete(listener);
      if (broadcastListeners.size === 0) {
        receiveChannel?.close();
        receiveChannel = undefined;
      }
    };
  }
  window.addEventListener(FALLBACK_EVENT_NAME, listener);
  return () => {
    window.removeEventListener(FALLBACK_EVENT_NAME, listener);
  };
}
