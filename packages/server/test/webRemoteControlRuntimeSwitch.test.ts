// Web 远程控制被控端运行时开关（webRemoteControlRuntimeSwitch）单测。
// 用 mock 的 startRelay / handle.stop / toPairingInfo 覆盖开关语义：关闭先翻转本地
// 状态再停 relay、开启先停旧 handle 再重启、同值幂等、并发串行化、两类失败路径。
// 被测模块的缺省 toPairingInfo 来自 ./index.js（会传递拉起 http.js → @zcode/services
// 全量依赖）；单测全部注入 toPairingInfo，这里 mock 掉 index.js 切断依赖链。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebRemoteControlDeviceRelayHandle } from "../src/web-remote/index.js";
import type { WebRemoteControlPairingInfo } from "../src/http.js";
import { createWebRemoteControlRuntimeSwitch } from "../src/web-remote/webRemoteControlRuntimeSwitch.js";

vi.mock("../src/web-remote/index.js", () => ({
  toWebRemoteControlPairingInfo: () => {
    throw new Error("default toPairingInfo must not be used in unit tests");
  },
}));

function makeHandle(
  label: string,
  calls: string[],
  overrides?: { qrUrl?: string; stop?: (reason: string) => Promise<void> },
): WebRemoteControlDeviceRelayHandle {
  return {
    status: "started",
    config: {
      endpointOrigin: "https://endpoint.example",
      relayWsUrl: "wss://relay.example",
      remoteControlUrl: "https://endpoint.example/remote/v4",
    },
    deviceMid: `mid-${label}`,
    deviceName: `zcode-server@${label}`,
    getStatus: () => ({
      status: "running",
      sessionId: `sid-${label}`,
      deviceMid: `mid-${label}`,
      ...(overrides?.qrUrl ? { qrUrl: overrides.qrUrl } : {}),
    }),
    stop: overrides?.stop ?? (async (reason) => void calls.push(`stop(${label}):${reason}`)),
  };
}

function makeToPairingInfo(): (
  handle: WebRemoteControlDeviceRelayHandle,
) => WebRemoteControlPairingInfo {
  return (handle) => {
    const device = handle.getStatus();
    return {
      enabled: true,
      status: "waiting-terminal",
      ...(device.qrUrl ? { qrUrl: device.qrUrl } : {}),
      deviceName: handle.deviceName,
      relayWsUrl: handle.config.relayWsUrl,
    };
  };
}

describe("createWebRemoteControlRuntimeSwitch", () => {
  let calls: string[];
  let log: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    calls = [];
    log = vi.fn();
  });

  it("初始 read() 透传 handle 配对信息并带 canToggle/runtimeEnabled=true", () => {
    const handle = makeHandle("a", calls, { qrUrl: "https://qr.example/1" });
    const toPairingInfo = vi.fn(makeToPairingInfo());
    const sw = createWebRemoteControlRuntimeSwitch({
      startRelay: vi.fn(),
      initialHandle: handle,
      toPairingInfo,
      log,
    });
    expect(sw.read()).toEqual({
      enabled: true,
      status: "waiting-terminal",
      qrUrl: "https://qr.example/1",
      deviceName: "zcode-server@a",
      relayWsUrl: "wss://relay.example",
      canToggle: true,
      runtimeEnabled: true,
    });
    expect(toPairingInfo).toHaveBeenCalledWith(handle);
    expect(log).not.toHaveBeenCalled();
  });

  it("setEnabled(false) 停 relay 并回关闭态（不含 qrUrl）", async () => {
    const handle = makeHandle("a", calls, { qrUrl: "https://qr.example/1" });
    const sw = createWebRemoteControlRuntimeSwitch({
      startRelay: vi.fn(),
      initialHandle: handle,
      toPairingInfo: makeToPairingInfo(),
      log,
    });
    const info = await sw.setEnabled(false);
    expect(calls).toEqual(["stop(a):disabled from phone pairing switch"]);
    expect(info).toEqual({
      enabled: false,
      status: "off",
      canToggle: true,
      runtimeEnabled: false,
    });
    expect(info).not.toHaveProperty("qrUrl");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("disabled"));
  });

  it("关闭后 setEnabled(true) 先停旧 handle 再 startRelay，read 透传新 handle", async () => {
    const first = makeHandle("a", calls, { qrUrl: "https://qr.example/1" });
    const second = makeHandle("b", calls, { qrUrl: "https://qr.example/2" });
    const startRelay = vi.fn(async () => {
      calls.push("startRelay");
      return second;
    });
    const sw = createWebRemoteControlRuntimeSwitch({
      startRelay,
      initialHandle: first,
      toPairingInfo: makeToPairingInfo(),
      log,
    });
    await sw.setEnabled(false);
    const info = await sw.setEnabled(true);
    expect(calls).toEqual([
      "stop(a):disabled from phone pairing switch",
      "stop(a):restart",
      "startRelay",
    ]);
    expect(info).toEqual({
      enabled: true,
      status: "waiting-terminal",
      qrUrl: "https://qr.example/2",
      deviceName: "zcode-server@b",
      relayWsUrl: "wss://relay.example",
      canToggle: true,
      runtimeEnabled: true,
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("enabled"));
  });

  it("重复设置同值不调用 stop / startRelay", async () => {
    const handle = makeHandle("a", calls);
    const startRelay = vi.fn(async () => handle);
    const sw = createWebRemoteControlRuntimeSwitch({
      startRelay,
      initialHandle: handle,
      toPairingInfo: makeToPairingInfo(),
      log,
    });
    const opened = await sw.setEnabled(true);
    expect(calls).toEqual([]);
    expect(opened.runtimeEnabled).toBe(true);
    await sw.setEnabled(false);
    await sw.setEnabled(false);
    expect(calls).toEqual(["stop(a):disabled from phone pairing switch"]);
    expect(startRelay).not.toHaveBeenCalled();
  });

  it("并发两次 setEnabled 串行：第二次在第一次完成后才执行", async () => {
    let releaseFirstStop: (() => void) | undefined;
    let firstStopCalls = 0;
    const first = makeHandle("a", calls, {
      stop: () => {
        firstStopCalls += 1;
        calls.push(`stop(a)#${firstStopCalls}`);
        if (firstStopCalls === 1) {
          return new Promise<void>((resolve) => {
            releaseFirstStop = () => {
              calls.push("stop(a)#1.resolved");
              resolve();
            };
          });
        }
        return Promise.resolve();
      },
    });
    const second = makeHandle("b", calls, { qrUrl: "https://qr.example/2" });
    const startRelay = vi.fn(async () => {
      calls.push("startRelay");
      return second;
    });
    const sw = createWebRemoteControlRuntimeSwitch({
      startRelay,
      initialHandle: first,
      toPairingInfo: makeToPairingInfo(),
      log,
    });
    const firstToggle = sw.setEnabled(false);
    const secondToggle = sw.setEnabled(true);
    // 第一次 stop 仍挂起时，第二次必须停在串行化等待上，不得触碰 startRelay。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(startRelay).not.toHaveBeenCalled();
    releaseFirstStop?.();
    await Promise.all([firstToggle, secondToggle]);
    expect(calls).toEqual(["stop(a)#1", "stop(a)#1.resolved", "stop(a)#2", "startRelay"]);
    expect(sw.read()).toEqual({
      enabled: true,
      status: "waiting-terminal",
      qrUrl: "https://qr.example/2",
      deviceName: "zcode-server@b",
      relayWsUrl: "wss://relay.example",
      canToggle: true,
      runtimeEnabled: true,
    });
  });

  it("同一 inflight 上有两个等待者：relay 只重启一次", async () => {
    let releaseFirstStop: (() => void) | undefined;
    let firstStopCalls = 0;
    const first = makeHandle("a", calls, {
      stop: () => {
        firstStopCalls += 1;
        calls.push(`stop(a)#${firstStopCalls}`);
        if (firstStopCalls === 1) {
          return new Promise<void>((resolve) => {
            releaseFirstStop = () => {
              calls.push("stop(a)#1.resolved");
              resolve();
            };
          });
        }
        return Promise.resolve();
      },
    });
    const second = makeHandle("b", calls, { qrUrl: "https://qr.example/2" });
    const startRelay = vi.fn(async () => {
      calls.push("startRelay");
      return second;
    });
    const sw = createWebRemoteControlRuntimeSwitch({
      startRelay,
      initialHandle: first,
      toPairingInfo: makeToPairingInfo(),
      log,
    });
    // 关闭在途时，两个「开启」同时到达并等在同一个 inflight 上。
    const disable = sw.setEnabled(false);
    const enableA = sw.setEnabled(true);
    const enableB = sw.setEnabled(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(startRelay).not.toHaveBeenCalled();
    releaseFirstStop?.();
    const [, afterA, afterB] = await Promise.all([disable, enableA, enableB]);
    // 两个等待者恢复后只允许一个去重启；另一个发现状态已是开启，按幂等返回。
    expect(startRelay).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["stop(a)#1", "stop(a)#1.resolved", "stop(a)#2", "startRelay"]);
    expect(afterA).toEqual(afterB);
    expect(sw.read().runtimeEnabled).toBe(true);
  });

  it("startRelay 抛错：setEnabled(true) reject，read 保持关闭态", async () => {
    const handle = makeHandle("a", calls);
    const startRelay = vi.fn(async () => {
      throw new Error("relay restart failed");
    });
    const sw = createWebRemoteControlRuntimeSwitch({
      startRelay,
      initialHandle: handle,
      toPairingInfo: makeToPairingInfo(),
      log,
    });
    await sw.setEnabled(false);
    await expect(sw.setEnabled(true)).rejects.toThrow("relay restart failed");
    expect(sw.read()).toEqual({
      enabled: false,
      status: "off",
      canToggle: true,
      runtimeEnabled: false,
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("enable failed"));
  });

  it("stop 抛错：setEnabled(false) 仍然 resolve 为关闭态（不向上抛）", async () => {
    const handle = makeHandle("a", calls, {
      stop: async () => {
        calls.push("stop(a):throw");
        throw new Error("stop failed");
      },
    });
    const sw = createWebRemoteControlRuntimeSwitch({
      startRelay: vi.fn(),
      initialHandle: handle,
      toPairingInfo: makeToPairingInfo(),
      log,
    });
    const info = await sw.setEnabled(false);
    expect(calls).toEqual(["stop(a):throw"]);
    expect(info).toEqual({
      enabled: false,
      status: "off",
      canToggle: true,
      runtimeEnabled: false,
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("stop on disable failed"));
  });
});
