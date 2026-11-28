import type { WebRemoteControlPairingInfo } from "../http.js";
import { toWebRemoteControlPairingInfo, type WebRemoteControlDeviceRelayHandle } from "./index.js";

/**
 * Web 远程控制被控端（手机配对）的运行时开关。
 *
 * 状态 owner 是 server 进程内存：开 / 关只翻转本模块状态并启停 device relay，不写
 * 任何持久化偏好——server 重启后以部署 env（ZCODE_WEB_REMOTE_CONTROL）为准。
 * 关闭会断开已配对的手机（manager.stop → stopRuntime → transport.dispose，relay
 * 连接与 workspace bridge 一并回收），且不再接受新的配对；重新开启走一次完整的
 * 重新注册 / 建连流程，生成新的配对码。
 * 注意 /api/server-info 的 webRemoteControl.enabled 仍表达「env 配置启用」，不随本
 * 开关变化（schema 的 connectionStatus 只有 started / auth-required）；运行时开关
 * 状态只经 GET /api/web-remote-control/pairing 的 canToggle / runtimeEnabled 下发
 * 给 Web UI。
 * 写端点与 UI 交互复用 ACP 运行时开关的先例（acp/serverAcp.ts + POST
 * /api/acp/enabled）：部署 env 决定是否装配，运行时开关只改进程内状态。
 */
export interface WebRemoteControlRuntimeSwitch {
  /** 当前配对信息（给 GET /api/web-remote-control/pairing）。 */
  read(): WebRemoteControlPairingInfo;
  /** 运行时开 / 关；并发调用串行化；返回最新配对信息。 */
  setEnabled(next: boolean): Promise<WebRemoteControlPairingInfo>;
}

export function createWebRemoteControlRuntimeSwitch(deps: {
  /** 重新启动被控端（entry-http 注入，参数与首次装配相同）。 */
  startRelay(): Promise<WebRemoteControlDeviceRelayHandle>;
  initialHandle: WebRemoteControlDeviceRelayHandle;
  /** 便于测试注入；缺省用 toWebRemoteControlPairingInfo。 */
  toPairingInfo?(handle: WebRemoteControlDeviceRelayHandle): WebRemoteControlPairingInfo;
  log?(message: string): void;
}): WebRemoteControlRuntimeSwitch {
  const log = deps.log ?? ((message: string) => console.log(message));
  const toPairingInfo = deps.toPairingInfo ?? toWebRemoteControlPairingInfo;
  let handle = deps.initialHandle;
  // 运行时开关位：初值 true（能走到这里说明 env 已启用并完成了首次装配）。
  let runtimeEnabled = true;
  // 串行化开关操作的 in-flight promise（已吞错，await 它不会 reject）。
  let inflight: Promise<void> | null = null;

  const read = (): WebRemoteControlPairingInfo => {
    if (!runtimeEnabled) {
      return { enabled: false, status: "off", canToggle: true, runtimeEnabled: false };
    }
    return { ...toPairingInfo(handle), canToggle: true, runtimeEnabled: true };
  };

  const applyDisabled = async (): Promise<void> => {
    // 先翻转本地状态让 read() 立即反映关闭，再停 relay；stop 失败以本地状态为准
    //（transport 自身有断线退避，最坏情况是旧连接多存活到下次状态机翻转）。
    runtimeEnabled = false;
    try {
      await handle.stop("disabled from phone pairing switch");
    } catch (error) {
      log(
        `[web-remote-control:server] runtime switch: stop on disable failed (state remains disabled): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    log("[web-remote-control:server] runtime switch: disabled (paired phones disconnected)");
  };

  const applyEnabled = async (): Promise<void> => {
    // 开启前先停旧 handle：无论它是否已被显式 stop，都清掉可能残留的连接与定时器。
    try {
      await handle.stop("restart");
    } catch (error) {
      log(
        `[web-remote-control:server] runtime switch: stop before enable failed (continuing restart): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    try {
      handle = await deps.startRelay();
    } catch (error) {
      // 重启失败回关闭态：read() 保持 off，错误向上抛（路由回 500，前端 toast）。
      runtimeEnabled = false;
      log(
        `[web-remote-control:server] runtime switch: enable failed (state remains disabled): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }
    runtimeEnabled = true;
    log("[web-remote-control:server] runtime switch: enabled (device relay restarted)");
  };

  return {
    read,
    async setEnabled(next: boolean): Promise<WebRemoteControlPairingInfo> {
      // 并发调用串行化：等上一次操作落地（它的失败不阻断本次）。多个调用可能同时等在同一个
      // inflight 上，恢复后必须重新检查——否则它们都会认为自己该执行，把 relay 重启两次。
      while (inflight) await inflight;
      if (next === runtimeEnabled) return read();
      const task = next ? applyEnabled() : applyDisabled();
      const tracked = task.then(
        () => undefined,
        () => undefined,
      );
      inflight = tracked;
      try {
        await task;
      } finally {
        // 只清自己装上的那一个：等待者恢复后可能已经装上了新的 inflight。
        if (inflight === tracked) inflight = null;
      }
      return read();
    },
  };
}
