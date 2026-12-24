// createLocalServices 的 wrapAgentService 钩子回归：
// - 不传钩子：ServiceCollection 里的 IZCodeAgentService 就是原对象（任选方法断言透传）；
// - 传钩子：拿到的是钩子返回值，且钩子收到的是原 service（可调用）。
// - 以 service 身份为键的进程内登记表对包装层的解包（见文件后半）。
// 真实 createServerHostServices 装配（隔离 ZCODE_DATA_BASE_DIR + 预置 credential-secret，
// 同 packages/server/test/standaloneServerPrepareSession.test.ts）。
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IZCodeAgentService } from "@zcode/services";

vi.setConfig({ testTimeout: 60_000 });

const dataBaseDir = await mkdtemp(path.join(tmpdir(), "zcode-wrap-agent-hook-"));
process.env.ZCODE_DATA_BASE_DIR = dataBaseDir;

const {
  createServerHostServices,
  disposeServiceResourcesAndWait,
  getInProcessZCodeAgentIdleRuntimeReclaimer,
  getInProcessZCodeAgentSubscriptionRouteJanitor,
  getPluginUserOptionsReader,
} = await import("@zcode/services/node");
const servicesModule = await import("@zcode/services");
const IZCodeAgentService = servicesModule.IZCodeAgentService;
const { ZCODE_AGENT_SERVICE_UNWRAP } = servicesModule;
type ServiceCollection = servicesModule.ServiceCollection;

let withoutHook: ServiceCollection | undefined;
let withHook: ServiceCollection | undefined;
/** 钩子返回「声明式」包装（生产路由层的形态）：对解包 symbol 声明内层，其余透传。 */
let withDeclaringHook: ServiceCollection | undefined;
let hookReceived: IZCodeAgentService | undefined;
let hookReturnedSentinel: unique symbol | undefined;

beforeAll(async () => {
  await mkdir(path.join(dataBaseDir, ".zcode", "v2"), { recursive: true });
  await writeFile(path.join(dataBaseDir, ".zcode", "v2", "credential-secret"), "x".repeat(40), {
    mode: 0o600,
  });
  // hello 透传需要 builtin provider release 可读：写最小合法 release（空 rules）。
  await writeFile(
    path.join(dataBaseDir, "builtin-providers.json"),
    JSON.stringify({
      schemaVersion: 1,
      revision: 0,
      config: {
        providerConfigRules: { templateRules: [], providerRules: [] },
        modelConfigRules: {
          modelRules: [],
          modelApiRules: [],
          providerSiteRules: [],
          templateModelRules: [],
          builtinProviderModelRules: [],
        },
      },
    }),
    "utf8",
  );
  const common = {
    sourceServerId: "wrap-hook-test-server",
    zcodeBuiltinProviderConfigFilePath: path.join(dataBaseDir, "builtin-providers.json"),
  };
  withoutHook = (await createServerHostServices({ ...common })).services;
  withHook = (
    await createServerHostServices({
      ...common,
      wrapAgentService: (agentService) => {
        hookReceived = agentService;
        // 钩子收到的必须是原 service：抽两个方法确认可调用（函数）。
        expect(typeof agentService.helloConversationV4).toBe("function");
        expect(typeof agentService.listSessions).toBe("function");
        const sentinel = Symbol("wrapped-agent-service");
        hookReturnedSentinel = sentinel;
        return new Proxy(agentService, {
          get(target, property) {
            if (property === "__wrapSentinel") return sentinel;
            return Reflect.get(target, property, target);
          },
        }) as IZCodeAgentService;
      },
    })
  ).services;
  withDeclaringHook = (
    await createServerHostServices({
      ...common,
      wrapAgentService: (agentService) =>
        new Proxy(agentService, {
          get(target, property) {
            return property === ZCODE_AGENT_SERVICE_UNWRAP
              ? target
              : Reflect.get(target, property, target);
          },
        }) as IZCodeAgentService,
    })
  ).services;
});

afterAll(async () => {
  if (withoutHook) await disposeServiceResourcesAndWait(withoutHook);
  if (withHook) await disposeServiceResourcesAndWait(withHook);
  if (withDeclaringHook) await disposeServiceResourcesAndWait(withDeclaringHook);
});

describe("wrapAgentService 钩子（createLocalServices additive）", () => {
  it("不传钩子：get(IZCodeAgentService) 是原对象行为（hello/listSessions 可透传）", async () => {
    const service = withoutHook!.get(IZCodeAgentService)!;
    expect(service).toBeDefined();
    const hello = await service.helloConversationV4();
    expect(hello.kind).toBe("hello");
    expect(typeof hello.serverTime).toBe("number");
    const sessions = await service.listSessions({ workspacePath: dataBaseDir });
    expect(Array.isArray(sessions)).toBe(true);
  });

  it("传钩子：拿到钩子返回值，且钩子收到的是原 service", () => {
    const service = withHook!.get(IZCodeAgentService)!;
    expect(hookReturnedSentinel).toBeDefined();
    // ServiceCollection 注册的就是钩子返回值：sentinel 经 Proxy 标记可观测。
    expect((service as unknown as { __wrapSentinel?: symbol }).__wrapSentinel).toBe(
      hookReturnedSentinel,
    );
    expect(hookReceived).toBeDefined();
    expect(hookReceived!.helloConversationV4).toBeTypeOf("function");
  });

  it("钩子返回值仍具备原 service 的完整语义（hello 透传）", async () => {
    const service = withHook!.get(IZCodeAgentService)!;
    const hello = await service.helloConversationV4();
    expect(hello.kind).toBe("hello");
  });
});

// 以 service 对象身份为键的进程内登记表（敏感设置读取 / 空闲回收 / 连接路由清理）登记的是
// createZCodeAgentService 返回的原对象；取用方拿到的可能是包装层。回归形态：server 配置了
// Agent Harness 路由层之后空闲回收器查不到，日志 no in-process reclaimer，agent 进程永不回收。
describe("进程内登记表对包装层的解包", () => {
  const base = (): IZCodeAgentService => withoutHook!.get(IZCodeAgentService)!;
  /** withHook 的夹具就是纯透传包装（未知属性走 Reflect.get）：symbol 落到内层的同名属性上。 */
  const passthrough = (): IZCodeAgentService => withHook!.get(IZCodeAgentService)!;
  /** 声明式包装层：对解包 symbol 返回 inner()（延迟求值，可构成环），其余属性透传 target。 */
  const declareWrap = (target: IZCodeAgentService, inner: () => unknown): IZCodeAgentService =>
    new Proxy(target, {
      get(object, property) {
        return property === ZCODE_AGENT_SERVICE_UNWRAP
          ? inner()
          : Reflect.get(object, property, object);
      },
    }) as IZCodeAgentService;
  const lookups = [
    getInProcessZCodeAgentIdleRuntimeReclaimer,
    getInProcessZCodeAgentSubscriptionRouteJanitor,
  ];

  it("原对象可查；纯透传的包装层查不到（回归形态）；声明式包装层查到同一条目", () => {
    for (const lookup of lookups) {
      const entry = lookup(base());
      expect(entry).toBeDefined();
      expect(lookup(passthrough())).toBeUndefined();
      // 声明式包装层即使包着透传层，只要对 symbol 声明原对象就能查到同一条目。
      expect(lookup(declareWrap(passthrough(), base))).toBe(entry);
    }
  });

  it("第三张登记表（敏感设置读取）：node.ts 装配时经声明式包装层查得到；纯透传包装层解不了（约定边界）", () => {
    // 回归形态：node.ts 把钩子返回值传给 getInProcessPluginUserOptionsReader，包装层不解包就
    // 查不到条目，pluginUserOptionsReaders 不会登记。生产路由层是声明式的（withDeclaringHook）；
    // withHook 那种纯透传包装按约定不在解包范围内。
    expect(getPluginUserOptionsReader(withoutHook!)).toBeDefined();
    expect(getPluginUserOptionsReader(withDeclaringHook!)).toBeDefined();
    expect(getPluginUserOptionsReader(withHook!)).toBeUndefined();
  });

  it("多层声明逐层解开、最外层套纯透传不影响；自身、环、null、非对象、超深都到头即停且不抛错", () => {
    const lookup = getInProcessZCodeAgentIdleRuntimeReclaimer;
    const expected = lookup(base());
    /** 纯透传包装（同 withHook 夹具）：未知属性转发到 target，对 symbol 不声明。 */
    const passThroughOf = (target: IZCodeAgentService): IZCodeAgentService =>
      new Proxy(target, {
        get(object, property) {
          return Reflect.get(object, property, object);
        },
      }) as IZCodeAgentService;
    // 声明 → 声明 → 声明 → base；最外面再套纯透传（连接作用域、RPC 封堵就是这种）：沿链到达。
    const l1 = declareWrap(base(), base);
    const l2 = declareWrap(l1, () => l1);
    const l3 = declareWrap(l2, () => l2);
    expect(lookup(passThroughOf(l3))).toBe(expected);
    // 约定的边界：声明层的内层若是纯透传层（声明 → 透传 → base），读取落到透传层就到头——包装层
    // 要么直接包原对象，要么自己也对该 symbol 声明内层。（夹在两个声明层之间的透传层不受影响：
    // 它对未知属性走 Reflect.get，读取会继续转发到内层声明。）
    const innerPassthrough = passThroughOf(base());
    expect(lookup(declareWrap(innerPassthrough, () => innerPassthrough))).toBeUndefined();
    // 声明层返回自身：停在这一层，不死循环。
    let self: IZCodeAgentService = base();
    self = declareWrap(base(), () => self);
    // 两层环：a → b → a。
    let a: IZCodeAgentService = base();
    const b = declareWrap(base(), () => a);
    a = declareWrap(base(), () => b);
    for (const wrapped of [
      self,
      a,
      declareWrap(base(), () => null),
      declareWrap(base(), () => 42),
      declareWrap(base(), () => "x"),
    ]) {
      expect(() => lookup(wrapped)).not.toThrow();
      expect(lookup(wrapped)).toBeUndefined();
    }
    // 超过 8 层的嵌套停在半路：查不到，但不抛错。
    let tooDeep: IZCodeAgentService = base();
    for (let index = 0; index < 10; index += 1) {
      const inner = tooDeep;
      tooDeep = declareWrap(inner, () => inner);
    }
    expect(() => lookup(tooDeep)).not.toThrow();
    expect(lookup(tooDeep)).toBeUndefined();
  });
});
