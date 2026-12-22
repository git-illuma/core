import { describe, expect, it, mock, spyOn } from "bun:test";
import { MultiNodeToken, NodeInjectable, NodeToken, nodeInject } from "../api";
import { LifecycleRef, NodeContainer } from "../container";
import { InjectionError } from "../errors";
import { Illuma } from "../global";
import { injectAsync, injectEntryAsync, injectGroupAsync } from "./inheritance";
import { Injector } from "./injector";

describe("injectAsync", () => {
  it("should throw when called outside injection context", () => {
    expect(() => injectAsync(() => new NodeToken<string>("test"))).toThrow(
      InjectionError,
    );
  });

  it("infers lazy module selections from the expected getter type", async () => {
    @NodeInjectable()
    class Service {
      readonly value = 42;
    }
    const single = new NodeToken<string>("one", { factory: () => "ok" });
    const multi = new MultiNodeToken<string>("tags");
    const load = () => Promise.resolve({ Service, single, multi });
    const parent = new NodeContainer();
    parent.bootstrap();
    try {
      const getters = parent.produce(() => {
        const service: () => Promise<Service> = injectAsync(() =>
          load().then((m) => m.Service),
        );
        const one: () => Promise<string> = injectAsync(async () =>
          load().then((m) => m.single),
        );
        const opts = { config: [multi.withValue("tag")] };
        const many = injectAsync(() => load().then((m) => m.multi), opts);
        many satisfies () => Promise<string[]>;
        const manual: () => Promise<string[]> = injectAsync(
          () => new Promise((r) => r(multi)),
          opts,
        );
        const explicit = injectAsync<string>(
          async () => new Promise((r) => r(multi)),
          opts,
        );
        explicit satisfies typeof manual;
        const optional = injectAsync(
          () => new Promise((r) => r(multi)),
          opts,
        ) satisfies () => Promise<string[] | undefined>;
        optional satisfies typeof manual;
        const broad = injectAsync(() => multi, opts) satisfies () => Promise<any>;
        // @ts-expect-error A broad context must not erase the token's element type.
        broad satisfies () => Promise<number[]>;
        // @ts-expect-error A single token cannot supply a number.
        const wrong: () => Promise<number> = injectAsync(() =>
          load().then((m) => m.single),
        );
        const pick = Math.random() > 0.5;
        // @ts-expect-error A promise branch cannot change a single value to an array.
        injectAsync<string>(() => (pick ? single : new Promise((r) => r(multi))));
        // @ts-expect-error Both branches must agree on single vs multi.
        injectAsync(() => load().then((m) => (pick ? m.single : m.multi)));
        return { service, one, many, manual, explicit };
      });
      expect(await getters.service()).toBeInstanceOf(Service);
      expect(await getters.one()).toBe("ok");
      expect(await getters.many()).toEqual(["tag"]);
      expect(await getters.manual()).toEqual(["tag"]);
      expect(await getters.explicit()).toEqual(["tag"]);
    } finally {
      parent.destroy();
    }
  });

  it("preserves multi inference when the getter result is a union", async () => {
    const tags = new MultiNodeToken<string>("tags");
    type MaybeAsync = () => string[] | Promise<string[]>;
    type Optional = () => Promise<string[]> | undefined;
    const parent = new NodeContainer();
    parent.bootstrap();
    try {
      const options = { injector: parent.get(Injector), config: [tags.withValue("tag")] };
      const manual: MaybeAsync = injectAsync(() => new Promise((r) => r(tags)), options);
      const optional: Optional = injectAsync(() => new Promise((r) => r(tags)), options);
      const inferred: MaybeAsync = injectAsync(
        async () => new MultiNodeToken("tags"),
        options,
      );
      const inferredOptional: Optional = injectAsync(
        async () => new MultiNodeToken("tags"),
        options,
      );
      expect(await manual()).toEqual(["tag"]);
      expect(await optional()).toEqual(["tag"]);
      expect(await inferred()).toEqual([]);
      expect(await inferredOptional()).toEqual([]);
    } finally {
      parent.destroy();
    }
  });

  it("should inject class dependency", async () => {
    const parent = new NodeContainer();

    @NodeInjectable()
    class TestService {
      public readonly value = "test-service";
    }

    parent.provide(TestService);

    @NodeInjectable()
    class ParentService {
      private readonly _getService = injectAsync(() => TestService);

      public getService() {
        return this._getService();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const service = await parentService.getService();

    expect(service).toBeInstanceOf(TestService);
    expect(service.value).toBe("test-service");
  });

  it("should cache by default", async () => {
    const parent = new NodeContainer();

    @NodeInjectable()
    class TestService {}

    parent.provide(TestService);

    @NodeInjectable()
    class ParentService {
      private readonly _getService = injectAsync(() => TestService);

      public getService() {
        return this._getService();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const service1 = await parentService.getService();
    const service2 = await parentService.getService();

    expect(service1).toBe(service2);
  });

  it("should not cache when withCache is false", async () => {
    const parent = new NodeContainer();

    @NodeInjectable()
    class TestService {}

    parent.provide(TestService);

    @NodeInjectable()
    class ParentService {
      private readonly _getService = injectAsync(() => TestService, {
        withCache: false,
      });

      public getService() {
        return this._getService();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const service1 = await parentService.getService();
    const service2 = await parentService.getService();

    expect(service1).not.toBe(service2);
  });

  it("should throw InjectionError.destroyed if called after container destruction", async () => {
    const parent = new NodeContainer();

    @NodeInjectable()
    class TestService {}

    parent.provide(TestService);

    @NodeInjectable()
    class ParentService {
      public readonly getService = injectAsync(() => TestService);
      public readonly getServiceNoCache = injectAsync(() => TestService, {
        withCache: false,
      });
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);

    // Evaluate cached subcontainer creation
    await parentService.getService();

    parent.destroy();

    expect(() => parentService.getService()).toThrow(
      "Container has been already destroyed",
    );
    expect(() => parentService.getServiceNoCache()).toThrow(
      "Container has been already destroyed",
    );
  });

  it("should apply config to temp container", async () => {
    const parent = new NodeContainer();
    const configToken = new NodeToken<string>("config");

    @NodeInjectable()
    class TestService {
      public readonly config: string;

      constructor() {
        this.config = nodeInject(configToken);
      }
    }

    @NodeInjectable()
    class ParentService {
      private readonly _getService = injectAsync(() => TestService, {
        config: [{ provide: configToken, value: "override-config" }],
      });

      public getService() {
        return this._getService();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const service = await parentService.getService();

    expect(service.config).toBe("override-config");
  });

  it("should allow config to shadow parent container values", async () => {
    const parent = new NodeContainer();
    const configToken = new NodeToken<string>("config");

    @NodeInjectable()
    class TestService {
      public readonly config: string;

      constructor() {
        this.config = nodeInject(configToken);
      }
    }

    parent.provide({ provide: configToken, value: "parent-config" });

    @NodeInjectable()
    class ParentService {
      private readonly _getService = injectAsync(() => TestService, {
        config: [{ provide: configToken, value: "overridden-config" }],
      });

      public getService() {
        return this._getService();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const service = await parentService.getService();

    expect(service.config).toBe("overridden-config");
  });
});

describe("injectGroupAsync", () => {
  it("should work with array providers in sub-container", async () => {
    const parent = new NodeContainer();
    const childTokenA = new NodeToken<string>("childTokenA");
    const childTokenB = new NodeToken<string>("childTokenB");

    @NodeInjectable()
    class ParentService {
      private readonly _getSubContainer = injectGroupAsync(() => [
        { provide: childTokenA, value: "child-value-a" },
        { provide: childTokenB, value: "child-value-b" },
      ]);

      public createSubContainer() {
        return this._getSubContainer();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const subInjector = await parentService.createSubContainer();

    expect(subInjector.get(childTokenA)).toBe("child-value-a");
    expect(subInjector.get(childTokenB)).toBe("child-value-b");
  });

  it("should support nested array providers in sub-container", async () => {
    const parent = new NodeContainer();
    const tokenA = new NodeToken<string>("tokenA");
    const tokenB = new NodeToken<string>("tokenB");
    const tokenC = new NodeToken<string>("tokenC");

    @NodeInjectable()
    class ParentService {
      private readonly _getSubContainer = injectGroupAsync(() => [
        [{ provide: tokenA, value: "value-a" }],
        [{ provide: tokenB, value: "value-b" }, [{ provide: tokenC, value: "value-c" }]],
      ]);

      public createSubContainer() {
        return this._getSubContainer();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const subInjector = await parentService.createSubContainer();

    expect(subInjector.get(tokenA)).toBe("value-a");
    expect(subInjector.get(tokenB)).toBe("value-b");
    expect(subInjector.get(tokenC)).toBe("value-c");
  });

  it("should support mixed array of classes and providers in sub-container", async () => {
    const parent = new NodeContainer();
    const token = new NodeToken<string>("token");

    @NodeInjectable()
    class ChildService {
      public readonly value = "child-service";
    }

    @NodeInjectable()
    class ParentService {
      private readonly _getSubContainer = injectGroupAsync(() => [
        ChildService,
        { provide: token, value: "token-value" },
      ]);

      public createSubContainer() {
        return this._getSubContainer();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const subInjector = await parentService.createSubContainer();

    expect(subInjector.get(ChildService)).toBeInstanceOf(ChildService);
    expect(subInjector.get(ChildService).value).toBe("child-service");
    expect(subInjector.get(token)).toBe("token-value");
  });

  it("should support multi-token providers in array for sub-container", async () => {
    const parent = new NodeContainer();
    const multiToken = new MultiNodeToken<{ name: string }>("MULTI");

    @NodeInjectable()
    class PluginA {
      public readonly name = "plugin-a";
    }

    @NodeInjectable()
    class PluginB {
      public readonly name = "plugin-b";
    }

    @NodeInjectable()
    class ParentService {
      private readonly _getSubContainer = injectGroupAsync(() => [
        { provide: multiToken, alias: PluginA },
        { provide: multiToken, alias: PluginB },
      ]);

      public createSubContainer() {
        return this._getSubContainer();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const subInjector = await parentService.createSubContainer();

    const plugins = subInjector.get(multiToken);
    expect(plugins).toHaveLength(2);
    expect(plugins.map((p) => p.name)).toEqual(
      expect.arrayContaining(["plugin-a", "plugin-b"]),
    );
  });

  it("should cache by default", async () => {
    const parent = new NodeContainer();
    const token = new NodeToken<string>("TOKEN");

    @NodeInjectable()
    class ParentService {
      private readonly _getSubContainer = injectGroupAsync(() => [
        { provide: token, value: "value" },
      ]);

      public createSubContainer() {
        return this._getSubContainer();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const subInjector1 = await parentService.createSubContainer();
    const subInjector2 = await parentService.createSubContainer();

    expect(subInjector1).toBe(subInjector2);
  });

  it("should not cache when withCache is false", async () => {
    const parent = new NodeContainer();
    const token = new NodeToken<string>("TOKEN");

    @NodeInjectable()
    class ParentService {
      private readonly _getSubContainer = injectGroupAsync(
        () => [{ provide: token, value: "value" }],
        { withCache: false },
      );

      public createSubContainer() {
        return this._getSubContainer();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const subInjector1 = await parentService.createSubContainer();
    const subInjector2 = await parentService.createSubContainer();

    expect(subInjector1).not.toBe(subInjector2);
  });

  it("should apply config to sub-container", async () => {
    const parent = new NodeContainer();
    const tokenA = new NodeToken<string>("tokenA");
    const tokenB = new NodeToken<string>("tokenB");

    @NodeInjectable()
    class ChildService {
      private readonly valueA = nodeInject(tokenA);
      private readonly valueB = nodeInject(tokenB);

      public getValueA() {
        return this.valueA;
      }

      public getValueB() {
        return this.valueB;
      }
    }

    @NodeInjectable()
    class ParentService {
      private readonly _getSubContainer = injectGroupAsync(
        () => [{ provide: tokenA, value: "value-a" }, ChildService],
        {
          config: [{ provide: tokenB, value: "value-b" }],
        },
      );

      public createSubContainer() {
        return this._getSubContainer();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const subInjector = await parentService.createSubContainer();
    const childService = subInjector.get(ChildService);

    expect(childService.getValueA()).toBe("value-a");
    expect(childService.getValueB()).toBe("value-b");
  });

  it("should throw error if config duplicate provider tokens", async () => {
    const parent = new NodeContainer();
    const token = new NodeToken<string>("TOKEN");

    @NodeInjectable()
    class ParentService {
      private readonly _getSubContainer = injectGroupAsync(
        () => [{ provide: token, value: "original-value" }],
        {
          config: [{ provide: token, value: "overridden-value" }],
        },
      );

      public createSubContainer() {
        return this._getSubContainer();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);

    await expect(parentService.createSubContainer()).rejects.toThrow(InjectionError);
  });
});

describe("injectEntryAsync", () => {
  it("should throw when called outside injection context", () => {
    expect(() =>
      injectEntryAsync(() => ({
        entrypoint: new NodeToken("test"),
        providers: [],
      })),
    ).toThrow(InjectionError);
  });

  it("should create sub-container and return entrypoint instance", async () => {
    const parent = new NodeContainer();
    const token = new NodeToken<string>("token");

    @NodeInjectable()
    class ParentService {
      private readonly _getEntrypoint = injectEntryAsync(() => ({
        entrypoint: token,
        providers: [{ provide: token, value: "value" }],
      }));

      public getEntrypoint() {
        return this._getEntrypoint();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const result = await parentService.getEntrypoint();

    expect(result).toBe("value");
  });

  it("should support async factory", async () => {
    const parent = new NodeContainer();
    const token = new NodeToken<string>("token");

    @NodeInjectable()
    class ParentService {
      private readonly _getEntrypoint = injectEntryAsync(async () => ({
        entrypoint: token,
        providers: [{ provide: token, value: "async-value" }],
      }));

      public getEntrypoint() {
        return this._getEntrypoint();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const result = await parentService.getEntrypoint();

    expect(result).toBe("async-value");
  });

  it("should create instance with provided deps", async () => {
    const parent = new NodeContainer();
    const token = new NodeToken<string>("token");

    @NodeInjectable()
    class ChildService {
      public readonly value = nodeInject(token);
    }

    @NodeInjectable()
    class ParentService {
      private readonly _getEntrypoint = injectEntryAsync(() => ({
        entrypoint: ChildService,
        providers: [ChildService, { provide: token, value: "value" }],
      }));

      public getEntrypoint() {
        return this._getEntrypoint();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const childService = await parentService.getEntrypoint();

    expect(childService).toBeInstanceOf(ChildService);
    expect(childService.value).toBe("value");
  });

  it("should provide config to sub-container", async () => {
    const parent = new NodeContainer();
    const token = new NodeToken<string>("token");

    @NodeInjectable()
    class ChildService {
      public readonly value = nodeInject(token);
    }

    @NodeInjectable()
    class ParentService {
      private readonly _getEntrypoint = injectEntryAsync(
        () => ({
          entrypoint: ChildService,
          providers: [ChildService],
        }),
        {
          config: [{ provide: token, value: "overridden-value" }],
        },
      );

      public getEntrypoint() {
        return this._getEntrypoint();
      }
    }

    parent.provide(ParentService);
    parent.bootstrap();

    const parentService = parent.get(ParentService);
    const childService = await parentService.getEntrypoint();

    expect(childService.value).toBe("overridden-value");
  });

  it("should reproduce API.md example", async () => {
    const parent = new NodeContainer();

    @NodeInjectable()
    class DatabaseService {
      public query(sql: string) {
        return `Result for ${sql}`;
      }
    }

    const USERS_CONFIG = new NodeToken<{ table: string }>("USERS_CONFIG");

    @NodeInjectable()
    class UserService {
      private readonly db = nodeInject(DatabaseService);
      private readonly config = nodeInject(USERS_CONFIG);

      public getUsers() {
        return this.db.query(`SELECT * FROM ${this.config.table}`);
      }
    }

    @NodeInjectable()
    class AppService {
      private readonly getUserService = injectEntryAsync(() => ({
        entrypoint: UserService,
        providers: [UserService, { provide: USERS_CONFIG, value: { table: "users" } }],
      }));

      public async listUsers() {
        const userService = await this.getUserService();
        return userService.getUsers();
      }
    }

    parent.provide([AppService, DatabaseService]);
    parent.bootstrap();

    const appService = parent.get(AppService);
    const result = await appService.listUsers();

    expect(result).toBe("Result for SELECT * FROM users");
  });

  it("should reproduce ASYNC_INJECTION.md example", async () => {
    const parent = new NodeContainer();
    const logSpy = mock();

    @NodeInjectable()
    class Logger {
      public log(msg: string) {
        logSpy(msg);
      }
    }

    @NodeInjectable()
    class ReportService {
      private readonly logger = nodeInject(Logger);

      generate() {
        this.logger.log("Generating report...");
        return "Report Data";
      }
    }

    @NodeInjectable()
    class AppService {
      private readonly getReportService = injectEntryAsync(() => {
        return Promise.resolve({
          entrypoint: ReportService,
          providers: [ReportService, Logger],
        });
      });

      public async downloadReport() {
        const reportService = await this.getReportService();
        return reportService.generate();
      }
    }

    parent.provide(AppService);
    parent.bootstrap();

    const appService = parent.get(AppService);
    const result = await appService.downloadReport();

    expect(result).toBe("Report Data");
    expect(logSpy).toHaveBeenCalledWith("Generating report...");
  });
});

describe("async injection failure handling (#5 / #29)", () => {
  it("reads the injector once so the load and its lifetime have the same parent", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const injector = parent.get(Injector);
    let reads = 0;
    try {
      const load = injectGroupAsync(() => [], {
        get injector() {
          return ++reads === 1 ? injector : undefined;
        },
      });
      await load();
      expect(reads).toBe(1);
    } finally {
      parent.destroy();
    }
  });

  it.each(["throw", "reject"])(
    "preserves the loader error after cleanup failure (logger: %s)",
    async (mode) => {
      const parent = new NodeContainer();
      parent.bootstrap();
      const failed = new Error("bootstrap hook");
      const cleanup = mock(() => {
        throw new Error("cleanup");
      });
      const reporter = spyOn(Illuma.logger, "error").mockImplementation(() => {
        if (mode === "reject") return Promise.reject(new Error("reporter"));
        throw new Error("reporter");
      });
      const token = new NodeToken<number>("failing child");
      const load = injectGroupAsync(
        () => [
          token.withFactory(() => {
            const lifecycle = nodeInject(LifecycleRef);
            lifecycle.afterBootstrap(() => {
              lifecycle.beforeDestroy(cleanup);
              throw failed;
            });
            return 1;
          }),
        ],
        { injector: parent.get(Injector), withCache: false },
      );
      try {
        await expect(load()).rejects.toBe(failed);
        // Give the runtime a turn to surface unhandled logger rejections.
        await new Promise((resolve) => setTimeout(resolve, 0));
        parent.destroy();
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(reporter).toHaveBeenCalledTimes(1);
      } finally {
        reporter.mockRestore();
      }
    },
  );

  it.each([true, false])(
    "detaches children after a config error (cache: %s)",
    (withCache) => {
      const parent = new NodeContainer();
      parent.bootstrap();
      const injector = parent.get(Injector);
      const hooks = (parent as any)._lifecycle._destroyChildCallbacks as Set<unknown>;
      const initial = hooks.size;
      const token = new NodeToken<number>("duplicate");
      const load = injectGroupAsync(() => [], {
        injector,
        withCache,
        config: [token.withValue(1), token.withValue(2)],
      });
      try {
        for (let i = 0; i < 3; i++) {
          expect(load).toThrow(InjectionError);
          expect(hooks.size).toBe(initial);
        }
      } finally {
        parent.destroy();
      }
    },
  );

  it("evicts a cached rejection so a later call retries with a fresh attempt (#5)", async () => {
    const parent = new NodeContainer();

    @NodeInjectable()
    class TestService {
      public readonly value = "ok";
    }
    parent.provide(TestService);

    let attempt = 0;

    @NodeInjectable()
    class ParentService {
      public readonly load = injectAsync(() => {
        attempt++;
        if (attempt === 1) throw new Error("transient");
        return TestService;
      });
    }
    parent.provide(ParentService);
    parent.bootstrap();

    const ps = parent.get(ParentService);

    await expect(ps.load()).rejects.toThrow("transient");
    // The poisoned attempt must not be cached: a retry succeeds.
    const svc = await ps.load();
    expect(svc).toBeInstanceOf(TestService);
    expect(attempt).toBe(2);
  });

  it("caches a successful result after a failed-then-retried attempt (#5)", async () => {
    const parent = new NodeContainer();

    @NodeInjectable()
    class TestService {}
    parent.provide(TestService);

    let attempt = 0;

    @NodeInjectable()
    class ParentService {
      public readonly load = injectAsync(() => {
        attempt++;
        if (attempt === 1) throw new Error("transient");
        return TestService;
      });
    }
    parent.provide(ParentService);
    parent.bootstrap();

    const ps = parent.get(ParentService);
    await expect(ps.load()).rejects.toThrow("transient");

    const a = await ps.load();
    const b = await ps.load();
    expect(a).toBe(b); // second success is cached
    expect(attempt).toBe(2);
  });

  it("rejects cleanly (no crash) when the parent is destroyed mid-flight (#29)", async () => {
    const parent = new NodeContainer();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    @NodeInjectable()
    class TestService {}
    parent.provide(TestService);

    @NodeInjectable()
    class ParentService {
      public readonly load = injectAsync(async () => {
        await gate;
        return TestService;
      });
    }
    parent.provide(ParentService);
    parent.bootstrap();

    const ps = parent.get(ParentService);
    const pending = ps.load(); // starts the sub-container build, suspends at gate
    parent.destroy(); // tears the sub-container down underneath the factory
    release?.();

    await expect(pending).rejects.toThrow(InjectionError);
  });
});

describe("lifecycle callback leak (#16)", () => {
  it("does not accumulate a beforeDestroy hook per produced instance using injectAsync", () => {
    const parent = new NodeContainer();

    @NodeInjectable()
    class Dep {}
    parent.provide(Dep);

    @NodeInjectable()
    class Service {
      public readonly load = injectAsync(() => Dep);
    }
    parent.provide(Service);
    parent.bootstrap();

    const destroyCallbacks = (parent as any)._lifecycle._destroyCallbacks as Set<unknown>;
    const before = destroyCallbacks.size;

    for (let i = 0; i < 25; i++) parent.produce(Service);

    expect(destroyCallbacks.size).toBe(before);
  });
});

// The runtime contract the (fixed) overloads must encode: a NodeToken
// entrypoint resolves to a single value, a MultiNodeToken entrypoint to an
// array (#15). NOTE: spec files are excluded from tsc, so this guards the
// runtime contract; the overload return TYPES are kept consistent with this.
describe("injectEntryAsync entrypoint kind (#15)", () => {
  it("a NodeToken entrypoint resolves to a single value", async () => {
    const parent = new NodeContainer();
    const SINGLE = new NodeToken<string>("ET_SINGLE_TOK");

    @NodeInjectable()
    class Host {
      public readonly get = injectEntryAsync(() => ({
        entrypoint: SINGLE,
        providers: [SINGLE.withValue("only")],
      }));
    }
    parent.provide(Host);
    parent.bootstrap();

    const result = await parent.get(Host).get();
    expect(Array.isArray(result)).toBe(false);
    expect(result).toBe("only");
  });

  it("a MultiNodeToken entrypoint resolves to an array of all members", async () => {
    const parent = new NodeContainer();
    const MULTI = new MultiNodeToken<string>("ET_MULTI_TOK");

    @NodeInjectable()
    class Host {
      public readonly get = injectEntryAsync(() => ({
        entrypoint: MULTI,
        providers: [MULTI.withValue("a"), MULTI.withValue("b")],
      }));
    }
    parent.provide(Host);
    parent.bootstrap();

    const result = await parent.get(Host).get();
    expect(Array.isArray(result)).toBe(true);
    expect(result).toEqual(["a", "b"]);
  });
});
