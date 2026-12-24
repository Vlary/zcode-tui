import {
  ServiceChannels,
  type ClientConfigReadOptions,
  type ClientConfigSnapshot,
} from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/** 窗口级公开配置读取。业务模块只消费自己的字段，不拥有第二份请求缓存。 */
export interface IClientConfigService {
  getSnapshot(options?: ClientConfigReadOptions): Promise<ClientConfigSnapshot>;
  /**
   * 公开帮助配置（feedback/community）envelope 的原始 JSON 文本。
   *
   * 仅供本机 HTTP 路由 `GET /api/client-configs` 同源转发：局域网明文 HTTP 页面直连
   * 官方域是跨源简单请求，服务端不回 ACAO 就被浏览器拦掉；由 server 侧取数可以复用
   * 与 getSnapshot 相同的运行时 endpoint、出站代理/CA 与缓存边界，且不需要新增协议字段。
   */
  getHelpAppConfigEnvelope(options?: { appVersion?: string }): Promise<string>;
}

export const IClientConfigService = createServiceDescriptor<IClientConfigService>(
  ServiceChannels.ClientConfig,
);
