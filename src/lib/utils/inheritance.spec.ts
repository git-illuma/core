import { describe, expect, it, mock } from "bun:test";
import { MultiNodeToken, NodeInjectable, NodeToken, nodeInject } from "../api";
import { NodeContainer } from "../container";
import { InjectionError } from "../errors";
import type { Ctor } from "../provider/types";
import { injectAsync, injectEntryAsync, injectGroupAsync } from "./inheritance";

describe("injectAsync", () => {
  it("should throw when called outside injection context", () => {
    expect(() => injectAsync(() => new NodeToken<string>("test"))).toThrow(
      InjectionError,
    );
  });

  it("infers classes and tokens selected by a lazy module's then callback", async () => {
    @NodeInjectable()
    class Service {
      readonly value = 42;
    }

    const single = new NodeToken<string>("single", { factory: () => "ok" });
    const multi = new MultiNodeToken<number>("multi");
    const load = () => Promise.resolve({ Service, single, multi });
    const parent = new NodeContainer();
    parent.bootstrap();

    const getters = parent.produce(() => {
      // A typed getter must not contextually type the factory as a multi token.
      const service: () => Promise<Service> = injectAsync(() =>
        load().then((m) => m.Service),
      );
      const one = injectAsync(() => load().then((m) => m.single));
      const many = injectAsync(() => load().then((m) => m.multi), {
        config: [multi.withValue(1), multi.withValue(2)],
      });
      const explicit: () => Promise<Service> = injectAsync<Service>(() =>
        load().then((m) => m.Service),
      );
      const explicitOne = injectAsync<string>(() => load().then((m) => m.single));
      const explicitMany = injectAsync<number>(() => load().then((m) => m.multi), {
        config: [multi.withValue(3)],
      });
      one satisfies () => Promise<string>;
      many satisfies () => Promise<number[]>;
      explicitOne satisfies typeof one;
      explicitMany satisfies typeof many;
      // @ts-expect-error A selected token must still provide the requested value.
      injectAsync<number>(() => load().then((m) => m.single));
      injectAsync<Service>(() => Service) satisfies typeof service;
      injectAsync<string>(() => single) satisfies typeof one;
      injectAsync<number>(() => multi) satisfies typeof many;
      return { service, one, many, explicit, explicitOne, explicitMany };
    });

    expect(await getters.service()).toBeInstanceOf(Service);
    expect(await getters.one()).toBe("ok");
    expect(await getters.many()).toEqual([1, 2]);
    expect(await getters.explicit()).toBeInstanceOf(Service);
    expect(await getters.explicitOne()).toBe("ok");
    expect(await getters.explicitMany()).toEqual([3]);
    parent.destroy();
  });

  it("infers lazy selections inside async loaders with conditional returns", async () => {
    @NodeInjectable()
    class Local {
      private readonly path = "local";

      save() {
        return this.path;
      }
    }

    @NodeInjectable()
    class Remote {
      private readonly bucket = "remote";

      save() {
        return this.bucket;
      }
    }

    const single = new NodeToken<string>("single", { factory: () => "ok" });
    const multi = new MultiNodeToken<number>("multi");
    const load = () => Promise.resolve({ Local, Remote, single, multi });
    const pick = (remote: boolean) =>
      injectAsync(async () => {
        if (remote) return load().then((m) => m.Remote);
        return load().then((m) => m.Local);
      });
    const pickPromise = (remote: boolean) =>
      injectAsync(() =>
        remote ? load().then((m) => m.Remote) : load().then((m) => m.Local),
      );
    const pickMixed = (remote: boolean) =>
      injectAsync(() => (remote ? Remote : Promise.resolve(Local)));
    const parent = new NodeContainer();
    parent.bootstrap();
    const getters = parent.produce(() => {
      const local = pick(false);
      const remote = pick(true);
      const separate = pickPromise(true);
      const mixed = pickMixed(false);
      separate satisfies () => Promise<Local | Remote>;
      mixed satisfies typeof separate;
      // @ts-expect-error The local branch is possible even for separate promises.
      separate satisfies () => Promise<Remote>;
      const explicit = injectAsync<Local>(async () => load().then((m) => m.Local));
      const one = injectAsync(async () => await load().then((m) => m.single));
      const many = injectAsync(async () => load().then((m) => m.multi), {
        config: [multi.withValue(1)],
      });
      local satisfies () => Promise<Local | Remote>;
      // @ts-expect-error Either implementation can be selected at runtime.
      local satisfies () => Promise<Local>;
      explicit satisfies typeof local;
      one satisfies () => Promise<string>;
      many satisfies () => Promise<number[]>;
      // @ts-expect-error An async loader must still match the requested type.
      injectAsync<number>(async () => load().then((m) => m.single));
      return { local, remote, separate, mixed, explicit, one, many };
    });

    expect(await getters.local()).toBeInstanceOf(Local);
    expect(await getters.remote()).toBeInstanceOf(Remote);
    expect(await getters.separate()).toBeInstanceOf(Remote);
    expect(await getters.mixed()).toBeInstanceOf(Local);
    expect(await getters.explicit()).toBeInstanceOf(Local);
    expect(await getters.one()).toBe("ok");
    expect(await getters.many()).toEqual([1]);
    parent.destroy();
  });

  it("rejects loaders whose promise branch changes the result to an array", () => {
    const single = new NodeToken<string>("one");
    const tags = new MultiNodeToken<string>("tags");
    class Service {}
    const services = new MultiNodeToken<Service>("services");
    const exposed: Omit<MultiNodeToken<string>, "opts"> = tags;
    const parent = new NodeContainer();
    parent.bootstrap();
    parent.produce(() => {
      const pick = Math.random() > 0.5;
      const loadTags = () => new Promise<typeof tags>((r) => r(tags));
      // @ts-expect-error A promise executor may resolve an array-producing token.
      injectAsync<string>(() => (pick ? single : new Promise((r) => r(tags))));
      // @ts-expect-error The async wrapper must preserve both branches.
      injectAsync<string>(async () => (pick ? single : new Promise((r) => r(tags))));
      // @ts-expect-error A constructor and a multi token have different result shapes.
      injectAsync<Service>(() => (pick ? Service : new Promise((r) => r(services))));
      // @ts-expect-error Omitting options does not make a multi token a number.
      injectAsync<number>(async () => exposed);
      // @ts-expect-error A typed promise cannot mix single and multi results either.
      injectAsync<string>(() => (pick ? single : loadTags()));
      // @ts-expect-error A catch handler cannot switch to a multi token.
      injectAsync<string>(() => Promise.resolve(single).catch(loadTags));
    });
    parent.destroy();
  });

  it("preserves constructor loader wrappers and rejecting executors", async () => {
    function wrap<T>(fn: Parameters<typeof injectAsync<T>>[0]): () => Promise<Ctor<T>> {
      return async () => await fn();
    }
    class Service {}
    expect(await wrap<Service>(() => Service)()).toBe(Service);
    const parent = new NodeContainer();
    parent.bootstrap();
    const get = parent.produce(() =>
      injectAsync(() => new Promise((_, reject) => reject(new Error("offline")))),
    );
    await expect(get()).rejects.toThrow("offline");
    parent.destroy();
  });

  it("resolves explicitly typed Promise executors and checks the token type", async () => {
    const multi = new MultiNodeToken<string>("tags");
    const parent = new NodeContainer();
    parent.bootstrap();
    const getters = parent.produce(() => {
      const opts = { config: [multi.withValue("tag")] };
      const explicit = injectAsync<string>(
        () => new Promise<typeof multi>((resolve) => resolve(multi)),
        opts,
      );
      const inferred = injectAsync(
        () => new Promise<typeof multi>((resolve) => resolve(multi)),
        opts,
      );
      const wrapped = injectAsync<string>(
        async () => new Promise<typeof multi>((resolve) => resolve(multi)),
        opts,
      );
      inferred satisfies () => Promise<string[]>;
      explicit satisfies typeof inferred;
      wrapped satisfies typeof inferred;
      // @ts-expect-error The resolved token must provide the requested element type.
      injectAsync<number>(() => new Promise<typeof multi>((r) => r(multi)));
      return { explicit, inferred, wrapped };
    });
    expect(await getters.explicit()).toEqual(["tag"]);
    expect(await getters.inferred()).toEqual(["tag"]);
    expect(await getters.wrapped()).toEqual(["tag"]);
    parent.destroy();
  });

  it("keeps a single array-valued token distinct from a multi token", async () => {
    const items = new NodeToken<string[]>("items", { factory: () => ["one"] });
    const multi = new MultiNodeToken<string>("tags");
    const load = () => Promise.resolve({ items, multi });
    const parent = new NodeContainer();
    parent.bootstrap();
    const getters = parent.produce(() => {
      const get: () => Promise<string[]> = injectAsync(() => load().then((m) => m.items));
      const wrapped: () => Promise<string[]> = injectAsync(async () =>
        load().then((m) => m.items),
      );
      // @ts-expect-error The single token provides an array, not one element.
      injectAsync<string>(() => load().then((m) => m.items));
      // @ts-expect-error The loader must consistently select a single or multi token.
      injectAsync(() => load().then((m) => (Math.random() ? m.items : m.multi)));
      return { get, wrapped };
    });
    expect(await getters.get()).toEqual(["one"]);
    expect(await getters.wrapped()).toEqual(["one"]);
    parent.destroy();
  });

  it("keeps contextual multi results and validates explicitly typed factories", async () => {
    const parent = new NodeContainer();
    parent.bootstrap();

    const getters = parent.produce(() => {
      const sync: () => Promise<string[]> = injectAsync(() => new MultiNodeToken("sync"));
      const asyncGroup: () => Promise<string[]> = injectAsync(
        async () => new MultiNodeToken("async"),
      );
      const explicitGroup = injectAsync<string>(
        async () => new MultiNodeToken("explicit"),
      );
      explicitGroup satisfies typeof asyncGroup;
      const single = new NodeToken<string>("single", { factory: () => "ok" });
      const multi = new MultiNodeToken<number>("multi");
      const one = injectAsync<any>(() => single);
      const many = injectAsync<any>(() => multi, { config: [multi.withValue(1)] });
      // Explicit any erases the element type, but preserves the array shape.
      one satisfies () => Promise<number>;
      many satisfies () => Promise<any[]>;
      const group = <T>(token: MultiNodeToken<T>): (() => Promise<T[]>) =>
        injectAsync(() => token);
      group(multi) satisfies () => Promise<number[]>;
      injectAsync(() => new MultiNodeToken<never>("empty")) satisfies () => Promise<
        never[]
      >;
      // @ts-expect-error Even an explicit any still requires a token or constructor.
      injectAsync<any>(() => 123);
      // @ts-expect-error Explicit any preserves the array shape of a multi result.
      many satisfies () => Promise<number>;
      // @ts-expect-error The expected array type must not override a typed token.
      injectAsync(() => multi) satisfies () => Promise<string[]>;
      return { sync, asyncGroup, one, many };
    });

    expect(await getters.sync()).toEqual([]);
    expect(await getters.asyncGroup()).toEqual([]);
    expect(await getters.one()).toBe("ok");
    expect(await getters.many()).toEqual([1]);
    parent.destroy();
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
