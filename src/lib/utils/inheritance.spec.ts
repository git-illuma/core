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
  it("does not resolve a successful entrypoint again during cache cleanup", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const entrypoint = new NodeToken<object>("entry");
    let reads = 0;
    const value = {
      get then() {
        reads++;
        return undefined;
      },
    };
    const load = injectEntryAsync(
      () => ({ entrypoint, providers: [entrypoint.withValue(value)] }),
      { injector: parent.get(Injector) },
    );
    try {
      const result = await load();
      expect(result === value).toBe(true);
      expect(reads).toBe(1);
    } finally {
      parent.destroy();
    }
  });

  it("evicts a reentrant promise if adopting the entrypoint fails", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const entrypoint = new NodeToken<object>("entry");
    const { proxy, revoke } = Proxy.revocable({}, {});
    const fresh = {};
    let runs = 0;
    let subscriber: Promise<object> | undefined;
    const load = injectEntryAsync(
      () => {
        if (++runs === 1) subscriber = load();
        return {
          entrypoint,
          providers: [entrypoint.withValue(runs === 1 ? proxy : fresh)],
        };
      },
      { injector: parent.get(Injector) },
    );
    try {
      const pending = load();
      queueMicrotask(revoke);
      expect(subscriber).toBe(pending);
      await expect(pending).rejects.toThrow(TypeError);
      expect(await load()).toBe(fresh);
      expect(runs).toBe(2);
    } finally {
      parent.destroy();
    }
  });

  it("shares a cached load even with a synchronous subscriber inside the loader", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    let runs = 0;
    let observed: Promise<unknown> | undefined;
    const load = injectGroupAsync(
      () => {
        if (++runs === 1) observed = load();
        return [];
      },
      { injector: parent.get(Injector) },
    );
    try {
      const first = load();
      await first;
      expect(observed).toBe(first);
      expect(load()).toBe(first);
      expect(runs).toBe(1);
    } finally {
      parent.destroy();
    }
  });

  it("evicts a failed load before a synchronous subscriber retries", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const failure = new Error("load failed");
    let runs = 0;
    let retry: Promise<unknown> | undefined;
    const load = injectGroupAsync(
      () => {
        if (++runs === 1) {
          retry = load().catch(() => load());
          throw failure;
        }
        return [];
      },
      { injector: parent.get(Injector) },
    );
    try {
      await expect(load()).rejects.toBe(failure);
      const recovered = await retry;
      expect(recovered).toBe(await load());
      expect(runs).toBe(2);
    } finally {
      parent.destroy();
    }
  });

  it("shares one rejection if a reentrant loader destroys its parent synchronously", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    let observed: Promise<unknown> | undefined;
    const load = injectGroupAsync(
      () => {
        observed = load();
        parent.destroy();
        return [];
      },
      { injector: parent.get(Injector) },
    );
    const first = load();
    expect(observed).toBe(first);
    await expect(first).rejects.toThrow(InjectionError);
    expect(load).toThrow(InjectionError);
  });

  it("rejects a reentrant subscriber on synchronous config failure and allows retry", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const failure = new Error("config failed");
    let attempts = 0;
    let observed: Promise<unknown> | undefined;
    const load = injectGroupAsync(() => [], {
      injector: parent.get(Injector),
      get config() {
        if (++attempts === 1) {
          observed = load();
          throw failure;
        }
        return [];
      },
    });
    try {
      expect(load).toThrow(failure);
      await expect(observed).rejects.toBe(failure);
      const retry = await load();
      expect(retry.destroyed).toBe(false);
      expect(attempts).toBe(2);
    } finally {
      parent.destroy();
    }
  });

  it("starts a fresh group after the cached injector is destroyed", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const load = injectGroupAsync(() => [], { injector: parent.get(Injector) });
    try {
      const first = await load();
      first.destroy();
      const retry = load();
      expect(load()).toBe(retry);
      const second = await retry;
      expect(second.destroyed).toBe(false);
      expect(second).not.toBe(first);
      expect(second.get(Injector)).toBe(second);
    } finally {
      parent.destroy();
    }
  });

  it("binds the cache to the child even when middleware replaces LifecycleRef", async () => {
    const parent = new NodeContainer();
    const other = new NodeContainer();
    parent.bootstrap();
    other.bootstrap();
    const load = injectGroupAsync(() => [], { injector: parent.get(Injector) });
    const replacement = other.get(LifecycleRef);
    parent.registerMiddleware((params, next) =>
      params.token === LifecycleRef ? replacement : next(params),
    );
    try {
      const pending = load();
      const child = await pending;
      expect(child.get(LifecycleRef)).toBe(replacement);
      other.destroy();
      expect(child.destroyed).toBe(false);
      expect(load()).toBe(pending);
    } finally {
      parent.destroy();
      if (!other.destroyed) other.destroy();
    }
  });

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

  it.each([true, false])("detaches on config error (cache: %s)", (withCache) => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const token = new NodeToken<number>("duplicate");
    const load = injectGroupAsync(() => [], {
      injector: parent.get(Injector),
      config: [token.withValue(1), token.withValue(2)],
      withCache,
    });
    const destroy = spyOn(NodeContainer.prototype, "destroy");
    try {
      for (let i = 0; i < 3; i++) expect(load).toThrow(InjectionError);
      expect(destroy).toHaveBeenCalledTimes(3);
      parent.destroy();
      expect(destroy).toHaveBeenCalledTimes(4);
    } finally {
      destroy.mockRestore();
    }
  });

  it("preserves the loader error even if cleanup and its logger throw", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const failed = new Error("bootstrap hook");
    const cleanup = mock(() => {
      throw new Error("cleanup");
    });
    const reporter = spyOn(Illuma.logger, "error").mockImplementation(() => {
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
      parent.destroy();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(reporter).toHaveBeenCalledTimes(1);
    } finally {
      reporter.mockRestore();
    }
  });

  it("shares the in-flight promise and resumes after the loader's own await", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const load = injectGroupAsync(() => [], { injector: parent.get(Injector) });
    const pending = load();
    expect(load()).toBe(pending);
    const order: string[] = [];
    const resolved = pending.then(() => order.push("ready"));
    queueMicrotask(() => queueMicrotask(() => order.push("checkpoint")));
    await resolved;
    expect(order).toEqual(["ready", "checkpoint"]);
    expect(load()).toBe(pending);
    parent.destroy();
  });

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
  // A conservative GC can keep the last temporary on the stack. Test a batch
  // of independent loaders so that one such reference can't look like a leak.
  const batchSize = 16;
  async function expectReleased(refs: WeakRef<object>[]) {
    for (let i = 0; i < 3; i++) {
      await Bun.sleep(1);
      Bun.gc(true);
    }
    expect(refs.filter((ref) => ref.deref()).length).toBeLessThan(batchSize / 2);
  }

  it("releases pending loads on parent teardown even if their factories never settle", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const loaders = Array.from({ length: batchSize }, () =>
      injectGroupAsync(() => new Promise<never>(() => {}), {
        injector: parent.get(Injector),
      }),
    );
    const refs = loaders.map((load) => new WeakRef(load()));
    parent.destroy();
    await expectReleased(refs);
    for (const load of loaders) expect(load).toThrow(InjectionError);
  });

  it("does not retain a discarded loader through a live child's teardown", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    async function useOnce() {
      const data = { providers: [] };
      const ref = new WeakRef(data);
      const load = injectGroupAsync(() => data.providers, {
        injector: parent.get(Injector),
      });
      await load();
      return ref;
    }
    try {
      const refs = await Promise.all(Array.from({ length: batchSize }, useOnce));
      await expectReleased(refs);
    } finally {
      parent.destroy();
    }
  });

  it("releases completed promises when the getter is dropped and the child is live", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();
    const injector = parent.get(Injector);
    async function useOnce() {
      const pending = injectGroupAsync(() => [], { injector })();
      await pending;
      return new WeakRef(pending);
    }
    try {
      await expectReleased(await Promise.all(Array.from({ length: batchSize }, useOnce)));
    } finally {
      parent.destroy();
    }
  });

  it.each(["child", "parent"])(
    "releases a cached injector when its %s is destroyed",
    async (owner) => {
      const parent = new NodeContainer();
      parent.bootstrap();
      const loaders = Array.from({ length: batchSize }, () =>
        injectGroupAsync(() => [], { injector: parent.get(Injector) }),
      );
      try {
        const refs = await Promise.all(
          loaders.map(async (load) => {
            const injector = await load();
            const ref = new WeakRef(injector.container);
            if (owner === "child") injector.destroy();
            return ref;
          }),
        );
        if (owner === "parent") parent.destroy();
        await expectReleased(refs);
        // Keep the getters reachable without calling them during collection.
        for (const load of loaders) {
          if (owner === "parent") expect(load).toThrow(InjectionError);
          else expect((await load()).destroyed).toBe(false);
        }
      } finally {
        if (!parent.destroyed) parent.destroy();
      }
    },
  );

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
