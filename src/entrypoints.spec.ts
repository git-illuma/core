import { describe, expect, it, mock } from "bun:test";

// A separate bundle shares globalThis with the original without replacing its modules.
async function loadCopy(): Promise<typeof import("./index")> {
  const { outputs } = await Bun.build({ entrypoints: [require.resolve("./index")] });
  const url = URL.createObjectURL(outputs[0]);
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

describe("Package Entrypoints", () => {
  describe("Main entrypoint (@illuma/core)", () => {
    it("shares parent resolution and lifecycle across independently loaded copies", async () => {
      const a = await import("./index");
      const b = await loadCopy();
      expect(b.NodeContainer).not.toBe(a.NodeContainer);
      const value = new a.NodeToken<number>("value");
      const all = new a.MultiNodeToken<number>("all");
      const result = new b.NodeToken<unknown>("result");
      const singleton = new b.NodeToken<number>("singleton", {
        singleton: true,
        factory: () => b.nodeInject(value),
      });
      const parent = new a.NodeContainer({ instant: false });
      const child = new b.NodeContainer({ parent, instant: false });
      const leaf = new a.NodeContainer({ parent: child });
      parent.provide([value.withValue(42), all.withValue(1)]);
      child.provide([
        all.withValue(2),
        result.withFactory(() => [
          a.nodeInject(value),
          b.nodeInject(all),
          b.nodeInject(singleton),
        ]),
      ]);
      parent.bootstrap();
      expect(leaf.bootstrapped).toBe(true);
      expect(leaf.get(value)).toBe(42);
      expect(leaf.get(result)).toEqual([42, [1, 2], 42]);
      expect(child.get(all, { self: true })).toEqual([2]);
      expect(parent.get(singleton)).toBe(42);
      parent.destroy();
      expect(child.destroyed).toBe(true);
      expect(leaf.destroyed).toBe(true);
    });

    it("does not inherit an older bundle's scan implementation", async () => {
      const key = Symbol.for("@illuma/core/InjectionContext");
      const globals = globalThis as Record<symbol, unknown>;
      const previous = globals[key];
      const legacy = { scanInto: mock() };
      globals[key] = legacy;
      try {
        const core = await loadCopy();
        const cleanup = mock();
        const c = new core.NodeContainer();
        c.provide(
          new core.NodeToken<number>("test").withFactory(() => {
            core.nodeInject(core.LifecycleRef).beforeDestroy(cleanup);
            return 1;
          }),
        );
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(legacy.scanInto).not.toHaveBeenCalled();
        c.destroy();
      } finally {
        if (previous === undefined) delete globals[key];
        else globals[key] = previous;
      }
    });

    it("should export core API modules", async () => {
      const mainExports = await import("./index");

      // API exports
      expect(mainExports.NodeToken).toBeDefined();
      expect(mainExports.MultiNodeToken).toBeDefined();
      expect(mainExports.NodeBase).toBeDefined();
      expect(mainExports.nodeInject).toBeDefined();
      expect(mainExports.injectDefer).toBeDefined();
      expect(mainExports.NodeInjectable).toBeDefined();
      expect(mainExports.makeInjectable).toBeDefined();
      expect(mainExports.Service).toBeDefined();
      expect(mainExports.makeService).toBeDefined();
      expect(mainExports.Scoped).toBeDefined();
      expect(mainExports.makeScoped).toBeDefined();
      expect(mainExports.isInjectable).toBeDefined();
      expect(mainExports.getInjectableToken).toBeDefined();
      expect(mainExports.registerClassAsInjectable).toBeDefined();

      // Internal token utilities are not part of the public surface
      // @ts-expect-error Accessing internal API for testing
      expect(mainExports.isNodeBase).not.toBeDefined();
      // @ts-expect-error Accessing internal API for testing
      expect(mainExports.extractToken).not.toBeDefined();
      expect(mainExports.Injector).toBeDefined();
      expect(mainExports.LifecycleRef).toBeDefined();
      expect(mainExports.NodeContainer).toBeDefined();
      expect(mainExports.InjectionContext).toBeDefined();
      expect(mainExports.InjectionError).toBeDefined();
      expect(mainExports.ILLUMA_ERR_CODES).toBeDefined();

      // @ts-expect-error Accessing internal API for testing
      expect(mainExports.Illuma).not.toBeDefined();

      // @ts-expect-error Accessing internal API for testing
      expect(mainExports.DiagnosticsDefaultReporter).not.toBeDefined();

      // @ts-expect-error Accessing internal API for testing
      expect(mainExports.enableIllumaDiagnostics).not.toBeDefined();

      // @ts-expect-error Accessing internal API for testing
      expect(mainExports.createTestFactory).not.toBeDefined();
    });
  });

  describe("Testkit entrypoint (@illuma/core/testkit)", () => {
    it("should export testkit utilities", async () => {
      const testkitExports = await import("./testkit");

      expect(testkitExports.createTestFactory).toBeDefined();
      expect(typeof testkitExports.createTestFactory).toBe("function");
    });

    it("should share runtime singletons across separately evaluated entrypoints", async () => {
      const coreExports = await loadCopy();

      const testkitExports = await import("./testkit");

      const token = new coreExports.NodeToken<string>("TOKEN");

      class DecoratedClass {
        public readonly value = coreExports.nodeInject(token);

        public getValue(): string {
          return this.value;
        }
      }

      coreExports.NodeInjectable()(DecoratedClass);

      class ManualClass {
        public readonly value = coreExports.nodeInject(token);

        public getValue(): string {
          return this.value;
        }
      }

      coreExports.makeInjectable(ManualClass);

      for (const target of [DecoratedClass, ManualClass]) {
        const create = testkitExports.createTestFactory({
          target,
          provide: [token.withValue("ok")],
        });

        expect(create().instance.getValue()).toBe("ok");
      }

      class NeedsBuiltins {
        public readonly injector = coreExports.nodeInject(coreExports.Injector);
        public readonly lifecycle = coreExports.nodeInject(coreExports.LifecycleRef);

        public isReady(): boolean {
          return !!this.injector && !!this.lifecycle;
        }
      }

      coreExports.NodeInjectable()(NeedsBuiltins);

      const create = testkitExports.createTestFactory({ target: NeedsBuiltins });
      expect(create().instance.isReady()).toBe(true);
    });
  });

  describe("Plugins entrypoint (@illuma/core/plugins)", () => {
    it("should export plugin modules", async () => {
      const pluginsExports = await import("./plugins");

      expect(pluginsExports.Illuma).toBeDefined();
      expect(pluginsExports.DiagnosticsDefaultReporter).toBeDefined();
      expect(pluginsExports.enableIllumaDiagnostics).toBeDefined();
      expect(typeof pluginsExports.enableIllumaDiagnostics).toBe("function");
    });

    it("should expose token utilities for plugin authors", async () => {
      const pluginsExports = await import("./plugins");

      expect(pluginsExports.isNodeBase).toBeDefined();
      expect(pluginsExports.extractToken).toBeDefined();
      expect(typeof pluginsExports.isNodeBase).toBe("function");
      expect(typeof pluginsExports.extractToken).toBe("function");
    });
  });
});
