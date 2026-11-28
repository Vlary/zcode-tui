/**
 * acp-bridge 对外契约：调用方要想正确调用就必须知道的一切都写在这里；其余对外不可见。
 * 每个方法注释写清：前置/后置条件、幂等性、发出哪些事件、是否等待持久化。
 */
export type AcpBridgeId = string & { readonly __brand: "AcpBridgeId" };

export interface AcpBridgeContract {
  // TODO(acp-bridge): 一个意图一个方法，不超过 8 个。
}
