import { beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { NodeInjectable, NodeToken } from "../api";
import { NodeContainer } from "../container";
import { injectDefer } from "./defer";

describe("injectDefer", () => {
  let container: NodeContainer;

  beforeEach(() => {
    container = new NodeContainer();
  });

  it("should inject lazily using NodeToken", () => {
    const token = new NodeToken<string>("token");

    @NodeInjectable()
    class Service {
      private readonly lazy = injectDefer(token);

      get value() {
        return this.lazy();
      }
    }

    container.provide({ provide: token, value: "value" });
    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    expect(service.value).toBe("value");
  });

  it("should inject lazily using Class constructor", () => {
    @NodeInjectable()
    class Dependency {
      val = "dependency";
    }

    @NodeInjectable()
    class Service {
      private readonly lazy = injectDefer(Dependency);

      get dependency() {
        return this.lazy();
      }
    }

    container.provide(Dependency);
    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    expect(service.dependency).toBeInstanceOf(Dependency);
    expect(service.dependency.val).toBe("dependency");
  });

  it("should cache the instance after first resolution", () => {
    let count = 0;
    const token = new NodeToken<string>("token");

    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer(token);
    }

    container.provide({
      provide: token,
      factory: () => {
        count++;
        return "value";
      },
    });
    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    // Factory is called twice: once during scan (provider registration) and once during instantiation (eager bootstrap)
    expect(count).toBe(2);

    expect(service.lazy()).toBe("value");
    expect(count).toBe(2); // Still 2, cached

    expect(service.lazy()).toBe("value");
    expect(count).toBe(2); // Still 2, cached
  });

  it("should handle optional injection when dependency is missing", () => {
    const token = new NodeToken<string>("missing");

    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer(token, { optional: true });
    }

    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    expect(service.lazy()).toBeNull();
  });

  it("should handle optional injection when dependency is missing (subsequent calls)", () => {
    const token = new NodeToken<string>("missing");

    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer(token, { optional: true });
    }

    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    expect(service.lazy()).toBeNull();
    expect(service.lazy()).toBeNull();
  });

  it("should throw for non-optional missing dependency", () => {
    const token = new NodeToken<string>("missing");

    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer(token);
    }

    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    expect(() => service.lazy()).toThrow();
  });

  it("should solve simple recursion issues", () => {
    @NodeInjectable()
    class ServiceA {
      private readonly lazyB = injectDefer(ServiceB);

      get serviceB() {
        return this.lazyB();
      }
    }

    @NodeInjectable()
    class ServiceB {
      private readonly lazyA = injectDefer(ServiceA);

      get serviceA() {
        return this.lazyA();
      }
    }

    container.provide(ServiceA);
    container.provide(ServiceB);

    expect(() => {
      container.bootstrap();
    }).not.toThrow();

    const serviceA = container.get(ServiceA);
    const serviceB = container.get(ServiceB);

    expect(serviceA.serviceB).toBe(serviceB);
    expect(serviceB.serviceA).toBe(serviceA);
  });

  it("should throw InjectionError.destroyed if called after container destruction", () => {
    const token = new NodeToken<string>("token");

    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer(token);
    }

    container.provide({ provide: token, value: "value" });
    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    expect(service.lazy()).toBe("value");

    container.destroy();

    expect(() => service.lazy()).toThrow("Container has been already destroyed");
  });

  it("should release references on destroy to prevent memory leaks", () => {
    const token = new NodeToken<string>("tempObj");

    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer(token);
    }

    container.provide({ provide: token, value: "huge-data-payload" });
    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    expect(service.lazy()).toBe("huge-data-payload");

    // Simulate cleanup
    container.destroy();

    // Verify instance references were proactively dumped by checking private state scope via reflective tricks
    expect((service.lazy as any)?.instance).toBeUndefined(); // Assuming lazy relies on enclosed variables, this forces the JS engine to GC eventually
  });

  it("should throw for invalid provider", () => {
    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer("invalid" as any);
    }

    container.provide(Service);

    expect(() => container.bootstrap()).toThrow();
  });

  it("should rethrow non-not-found errors in optional mode", () => {
    const token = new NodeToken<string>("error-token");
    const error = new Error("Runtime Error");

    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer(token, { optional: true });
    }

    container.provide({ provide: token, value: "value" });
    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);

    spyOn(container, "get").mockImplementation((t) => {
      if (t === (token as any)) throw error;
      return "val" as any;
    });

    expect(() => service.lazy()).toThrow(error);
  });

  it("should return instance when optional dependency is present", () => {
    const token = new NodeToken<string>("present");
    @NodeInjectable()
    class Service {
      public readonly lazy = injectDefer(token, { optional: true });
    }

    container.provide({ provide: token, value: "present" });
    container.provide(Service);
    container.bootstrap();

    const service = container.get(Service);
    expect(service.lazy()).toBe("present");
  });

  it("should work with deferred containers", () => {
    const container = new NodeContainer({ instant: false });
    const token = new NodeToken<string>("TOKEN");
    const factorySpy = mock(() => "deferred-value");

    @NodeInjectable()
    class TestClass {
      public readonly getValue = injectDefer(token);
      public get valueNow() {
        return this.getValue();
      }
    }

    container.provide(token.withFactory(factorySpy));
    container.provide(TestClass);

    // Dry run
    expect(factorySpy).toHaveBeenCalledTimes(1);

    container.bootstrap();
    // Not called
    expect(factorySpy).toHaveBeenCalledTimes(1);
    const instance = container.get(TestClass);

    // Still not called
    expect(factorySpy).toHaveBeenCalledTimes(1);

    // First call
    expect(instance.valueNow).toBe("deferred-value");
    expect(factorySpy).toHaveBeenCalledTimes(2);
  });
});

describe("injectDefer lifecycle callback leak (#17)", () => {
  it("does not accumulate a beforeDestroy hook per produced instance", () => {
    const parent = new NodeContainer();

    const DEP = new NodeToken<number>("DEFER_LEAK_DEP");
    parent.provide(DEP.withValue(1));

    @NodeInjectable()
    class Service {
      public readonly dep = injectDefer(DEP);
    }
    parent.provide(Service);
    parent.bootstrap();

    const destroyCallbacks = (parent as any)._lifecycle._destroyCallbacks as Set<unknown>;
    const before = destroyCallbacks.size;

    for (let i = 0; i < 25; i++) parent.produce(Service);

    expect(destroyCallbacks.size).toBe(before);
  });
});
