import { describe, expect, it, mock } from "bun:test";
import { MultiNodeToken, makeService, NodeToken, nodeInject } from "../../api";
import { injectDefer } from "../../utils/defer";
import { Injector } from "../../utils/injector";
import { NodeContainer } from "../container";
import { LifecycleRef } from "../lifecycle";

describe.each([true, false])("root bindings (instant: %s)", (instant) => {
  it.each([true, false])(
    "resolves root self regardless of registration order (self first: %s)",
    (first) => {
      const Service = makeService(class Logger {});
      const local = new NodeToken<object>("local");
      const normal = new NodeToken<object>("normal");
      const providers = [
        local.withFactory(() => nodeInject(Service, { self: true })),
        normal.withFactory(() => nodeInject(Service)),
      ];
      const root = new NodeContainer({ instant });
      root.provide(first ? providers : providers.reverse());
      root.bootstrap();
      expect(root.get(local)).toBe(root.get(normal));
      expect(root.get(local)).toBe(root.get(Service));
      root.destroy();
    },
  );

  it.each([{ self: true }, { skipSelf: true }])(
    "shares implicit root singletons for %o",
    (options) => {
      const service = new NodeToken<object>("service", {
        singleton: true,
        factory: () => ({}),
      });
      const host = new NodeToken<object>("host");
      const root = new NodeContainer({ instant });
      root.bootstrap();
      const direct = root.get(service, options);
      expect(root.produce(() => nodeInject(service, options))).toBe(direct);
      expect(root.produce(() => injectDefer(service, options))()).toBe(direct);
      root.destroy();

      const fresh = new NodeContainer({ instant });
      fresh.provide(host.withFactory(() => nodeInject(service, options)));
      fresh.bootstrap();
      expect(fresh.get(host)).toBe(fresh.get(service));
      fresh.destroy();
    },
  );

  it("uses the explicit root singleton for skipSelf even when a child overrides it", () => {
    const service = new NodeToken<number>("service", {
      singleton: true,
      factory: () => 0,
    });
    const host = new NodeToken<number>("host");
    const root = new NodeContainer({ instant });
    const child = root.child({ instant });
    const reader = host.withFactory(() => nodeInject(service, { skipSelf: true }));
    root.provide([service.withValue(42), reader]);
    child.provide([service.withValue(7), reader]);
    root.bootstrap();
    expect(root.get(host)).toBe(42);
    expect(child.get(host)).toBe(42);
    expect(child.get(service, { self: true })).toBe(7);
    root.destroy();
  });

  it("resolves multi aliases through ancestors without installing a local default", () => {
    const plain = new NodeToken<number>("plain");
    const fallback = new NodeToken<number>("fallback", { factory: () => 7 });
    const group = new MultiNodeToken<number>("group");
    const root = new NodeContainer({ instant });
    const middle = root.child({ instant });
    const child = middle.child({ instant });
    const override = middle.child({ instant });
    root.provide([plain.withValue(11), fallback.withValue(42)]);
    child.provide([group.withAlias(plain), group.withAlias(fallback)]);
    override.provide([fallback.withValue(9), group.withAlias(fallback)]);
    root.bootstrap();
    expect(child.get(group)).toEqual([11, 42]);
    expect(child.get(fallback)).toBe(42);
    expect(child.get(fallback, { self: true, optional: true })).toBeNull();
    expect(override.get(group)).toEqual([9]);
    root.destroy();
  });

  it("rejects an unimplemented declaration at bootstrap and allows a corrected retry", () => {
    const empty = new NodeToken<number>("empty");
    const host = new NodeToken<number>("host");
    const root = new NodeContainer({ instant });
    root.provide([empty, host.withFactory(() => nodeInject(empty))]);
    expect(() => root.bootstrap()).toThrow(/\[i400\]/);
    root.provide(empty.withValue(42));
    root.bootstrap();
    expect(root.get(host)).toBe(42);
    root.destroy();
  });

  it("reuses the pooled dependency after a late singleton throws twice", () => {
    const root = new NodeContainer({ instant });
    const gate = new NodeToken<boolean>("gate");
    const dispose = mock();
    const disposeLate = mock();
    const service = new NodeToken("shared", {
      singleton: true,
      factory: () => {
        const ref = nodeInject(LifecycleRef);
        if (nodeInject(gate) === true) ref.beforeDestroy(() => dispose());
        return {};
      },
    });
    let fail = true;
    const late = new NodeToken("late", {
      singleton: true,
      factory: () => {
        const shared = nodeInject(service);
        const ref = nodeInject(LifecycleRef);
        if (nodeInject(gate) === true) {
          ref.beforeDestroy(() => disposeLate());
          if (fail) throw new Error("retry");
        }
        return shared;
      },
    });
    root.provide(gate.withValue(true));
    root.bootstrap();
    expect(() => root.get(late)).toThrow("retry");
    const first = root.get(service);
    expect(() => root.get(late)).toThrow("retry");
    fail = false;
    expect(root.get(late)).toBe(first);
    expect(root.get(service)).toBe(first);
    expect(dispose).not.toHaveBeenCalled();
    expect(disposeLate).toHaveBeenCalledTimes(2);
    root.destroy();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(disposeLate).toHaveBeenCalledTimes(3);
  });
});

describe("failed lazy construction", () => {
  it("keeps a callback re-registered by a successful nested lookup", () => {
    const root = new NodeContainer({ instant: false });
    const service = new NodeToken<number>("service");
    const cleanup = mock();
    root.provide(
      service.withFactory(() => {
        nodeInject(LifecycleRef).beforeDestroy(cleanup);
        return 1;
      }),
    );
    cleanup.mockClear();
    root.bootstrap();
    expect(() =>
      root.produce(() => {
        nodeInject(LifecycleRef).beforeDestroy(cleanup)();
        root.get(service);
        throw new Error("outer");
      }),
    ).toThrow("outer");
    expect(cleanup).not.toHaveBeenCalled();
    root.destroy();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("cleans up if middleware rejects the result and preserves the original error", () => {
    const root = new NodeContainer({ instant: false });
    const service = new NodeToken<number>("service");
    const cleanup = mock();
    let fail = true;
    root.registerMiddleware((params, next) => {
      const result = next(params);
      if (params.token === service && fail) throw new Error("middleware");
      return result;
    });
    root.provide(
      service.withFactory(() => {
        nodeInject(LifecycleRef).beforeDestroy(cleanup);
        return 1;
      }),
    );
    cleanup.mockClear();
    root.bootstrap();
    cleanup.mockImplementationOnce(() => {
      throw new Error("cleanup");
    });
    expect(() => root.get(service)).toThrow("middleware");
    expect(cleanup).toHaveBeenCalledTimes(1);
    fail = false;
    expect(root.get(service)).toBe(1);
    root.destroy();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it.each(["single", "multi", "produce"])(
    "unwinds only the failed %s attempt, including its child",
    (kind) => {
      const root = new NodeContainer({ instant: false });
      const gate = new NodeToken<boolean>("gate");
      const service = new NodeToken<object>("service");
      const host = new NodeToken<number>("host");
      const group = new MultiNodeToken<number>("group");
      const events: string[] = [];
      let fail = true;
      let child: ReturnType<NodeContainer["child"]> | undefined;
      let shared!: object;
      const factory = () => {
        const ref = nodeInject(LifecycleRef);
        const injector = nodeInject(Injector);
        if (nodeInject(gate) === true) {
          ref.beforeDestroy(() => events.push("first"));
          shared = injector.get(service);
          const unsub = ref.beforeDestroy(() => events.push("cancelled"));
          unsub();
          child = injector.spawnChild();
          ref.beforeDestroy(() => events.push(child?.destroyed ? "closed" : "open"));
          if (fail) throw new Error("failed");
        }
        return 1;
      };
      root.provide([
        gate.withValue(true),
        service.withFactory(() => {
          const ref = nodeInject(LifecycleRef);
          if (nodeInject(gate) === true) ref.beforeDestroy(() => events.push("shared"));
          return {};
        }),
        host.withFactory(factory),
        group.withFactory(factory),
      ]);
      root.bootstrap();
      const read = () =>
        kind === "single"
          ? root.get(host)
          : kind === "multi"
            ? root.get(group)[0]
            : root.produce(factory);
      expect(() => read()).toThrow("failed");
      expect(events).toEqual(["closed", "first"]);
      expect(child?.destroyed).toBe(true);
      expect(root.get(service)).toBe(shared);
      fail = false;
      expect(read()).toBe(1);
      expect(child?.destroyed).toBe(false);
      root.destroy();
      expect(events).toEqual(["closed", "first", "closed", "first", "shared"]);
    },
  );
});
